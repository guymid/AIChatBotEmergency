/**
 * Show where calls are routed right now, and run one tiny chat + embedding call.
 *   npm run check:llm
 * Env overrides work too, e.g. LOCAL_LLM_BASE_URL=http://localhost:11434/v1 npm run check:llm
 */
import fs from "node:fs";

if (fs.existsSync(".env.local")) process.loadEnvFile(".env.local");

async function main() {
  const { getLocalStatus } = await import("@/lib/llm/local");
  const { streamChat, embed } = await import("@/lib/llm/router");

  console.log("Local status:", await getLocalStatus(true));

  let text = "";
  for await (const ev of streamChat({
    tier: "small",
    purpose: "check",
    messages: [["human", "Reply with exactly: OK"]],
  })) {
    if (ev.type === "provider") console.log(`→ chat via ${ev.provider} ${ev.model}${ev.fallbackReason ? ` (fallback: ${ev.fallbackReason})` : ""}`);
    if (ev.type === "token") text += ev.text;
    if (ev.type === "done") console.log(`  "${text.trim()}" in ${Math.round(ev.latencyMs)} ms, tokens ${ev.inputTokens}/${ev.outputTokens}`);
  }

  const e = await embed(["flood evacuation"], "query");
  console.log(`→ embeddings via ${e.modelKey}, dim ${e.vectors[0].length}`);

  // A prompt longer than the local context window must go to the cloud, with the reason.
  // (Only the routing decision is shown; the call is aborted before any model reads it.)
  const ctx = (await getLocalStatus()).chatContextTokens;
  if (ctx) {
    const sentence = "Floodwater can hide hazards such as debris and open drains. ";
    const long = sentence.repeat(Math.ceil((ctx * 3.5 * 1.1) / sentence.length));
    const ac = new AbortController();
    try {
      for await (const ev of streamChat({ tier: "small", purpose: "check", messages: [["human", long]], signal: ac.signal })) {
        if (ev.type === "provider") {
          console.log(`→ prompt of ≈${Math.round(long.length / 3.5)} tokens (local context ${ctx}) routes to ${ev.provider} ${ev.model}${ev.fallbackReason ? `: ${ev.fallbackReason}` : ""}`);
          ac.abort();
        }
      }
    } catch {
      /* aborted on purpose */
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
