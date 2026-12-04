/**
 * Run the agent graph from the command line and print its trace.
 *   npm run ask -- "How do I prepare for a flood?"
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";

if (fs.existsSync(".env.local")) process.loadEnvFile(".env.local");

async function main() {
  const question = process.argv.slice(2).join(" ").trim();
  if (!question) throw new Error('usage: npm run ask -- "your question"');
  const { getGraph } = await import("@/lib/agents/graph");
  type TraceEvent = import("@/lib/trace/events").TraceEvent;

  const { takeIngest } = await import("@/lib/agents/research/ingest-queue");
  const t0 = performance.now();
  const messageId = randomUUID();
  const stream = await getGraph().stream({ question, history: [], messageId }, { streamMode: "custom" });
  let inAnswer = false;
  for await (const raw of stream) {
    const e = raw as TraceEvent;
    const ms = `${Math.round(performance.now() - t0)}ms`.padStart(7);
    if (e.type === "token") {
      if (!inAnswer) process.stdout.write("\n──── answer ────\n");
      inAnswer = true;
      process.stdout.write(e.text);
      continue;
    }
    if (inAnswer) process.stdout.write("\n────────────────\n");
    inAnswer = false;
    switch (e.type) {
      case "node_start":
        console.log(`${ms} ▶ ${e.node}`);
        break;
      case "node_end":
        console.log(`${ms} ■ ${e.node} (${e.ms} ms)${e.error ? ` ERROR ${e.error}` : ""}`);
        break;
      case "provider":
        console.log(`${ms}   ${e.purpose} → ${e.provider} ${e.model}${e.fallbackReason ? ` [fallback: ${e.fallbackReason}]` : ""}`);
        break;
      case "llm_end":
        console.log(`${ms}   ${e.purpose} done ${e.latencyMs} ms, ${e.inputTokens ?? "?"}/${e.outputTokens ?? "?"} tok`);
        break;
      case "classification":
        console.log(`${ms}   route=${e.route}`, JSON.stringify(e.result));
        break;
      case "retrieval":
        console.log(
          `${ms}   query="${e.query}" vec=${e.vectorCandidates} fts=${e.ftsCandidates} (${e.embedModel})${e.note ? ` note: ${e.note}` : ""}`,
        );
        for (const h of e.hits)
          console.log(
            `           rrf=${h.rrf} vec#${h.vectorRank ?? "-"} (${h.vectorScore ?? "-"}) fts#${h.ftsRank ?? "-"}  ${h.source}: ${h.title}`,
          );
        break;
      case "grade":
        console.log(`${ms}   kept ${e.kept}/${e.total}, sufficient=${e.result.sufficient}: ${e.result.reasoning}`);
        break;
      case "research_step":
        console.log(`${ms}   🧠 step ${e.step}: ${e.thought}\n           → ${e.action} ${JSON.stringify(e.args)}${e.error ? ` ERROR ${e.error}` : ""}`);
        break;
      case "tool_result":
        console.log(
          `${ms}   👁 ${e.tool} ${e.ok ? "ok" : "FAILED"} (${e.ms} ms) ${e.note ?? ""}${e.error ?? ""}\n` +
            e.findings.map((f) => `           ${f.id} ${f.source}: ${f.title}`).join("\n"),
        );
        break;
      case "research_done":
        console.log(`${ms}   research done: used [${e.used.join(", ")}] of ${e.findings} findings in ${e.steps} tool calls — ${e.summary}`);
        break;
      case "citations":
        console.log(`${ms}   cited ${e.used.map((c) => `[${c.n}] ${c.title}`).join(", ") || "nothing"} (of ${e.considered})`);
        break;
      default:
        console.log(ms, JSON.stringify(e));
    }
  }
  const ing = await takeIngest(messageId);
  if (ing) console.log(`auto-ingest: ${JSON.stringify(ing)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
