import type { ContextHit, NodeCtx, State, Update } from "@/lib/agents/state";
import { lessonsBlock } from "@/lib/memory/lessons";
import { reactSystemPrompt, runReact, toIngestDocs } from "./react";
import { queueIngest } from "./ingest-queue";
import { areaContext } from "@/lib/agents/prompts";

/**
 * Research agent: runs when the graded knowledge base is insufficient.
 * Its selected findings are (1) handed to the answer as citable sources right
 * away and (2) auto-ingested into the knowledge base with expiry.
 */
const MAX_STEPS = Number(process.env.RESEARCH_MAX_STEPS ?? 4);
const MAX_USED = 6;
const FINDING_CHARS = 3000;

const OBJECTIVE = `You are the research agent of a disaster-help assistant. The knowledge base did not have enough to answer the user's question. Find the missing information using ONLY the tools below.`;

export async function research(state: State, ctx: NodeCtx): Promise<Update> {
  const c = state.classification;
  const r = await runReact({
    agent: "research",
    ctx,
    maxSteps: MAX_STEPS,
    system: reactSystemPrompt(OBJECTIVE, MAX_STEPS, MAX_USED) + lessonsBlock(state.lessons),
    task: `User question: ${state.question}
Search query: ${c?.searchQuery ?? state.question}
Hazard: ${c?.hazard ?? "unknown"} | Location: ${c?.location ?? "unknown"} | Needs live data: ${c?.needsLiveData ? "yes" : "no"}
Why the knowledge base was insufficient: ${state.verdict?.reasoning ?? "n/a"}${
      state.area ? `\n${areaContext(state.area)} When the question is about the user's own area, filter live sources to this country.` : ""
    }`,
  });

  const chosen = r.used.slice(0, MAX_USED);
  const hits: ContextHit[] = chosen.map((id, i) => {
    const d = r.findings.get(id)!;
    return {
      chunkId: -(i + 1), // not in the store yet; negative ids mark live research findings
      title: d.title,
      source: d.source,
      url: d.url,
      origin: "auto-research",
      hazardType: d.hazardType ?? null,
      region: d.region ?? null,
      publishedAt: d.publishedAt ?? null,
      fetchedAt: new Date().toISOString(),
      expiresAt: d.expiresAt ?? null,
      snippet: d.text.slice(0, 280).replace(/\s+/g, " "),
      content: d.text.length > FINDING_CHARS ? `${d.text.slice(0, FINDING_CHARS)}…` : d.text,
      rrf: 0,
    };
  });

  // Extend the knowledge base with what was found (not with KB re-reads).
  queueIngest(ctx.messageId, toIngestDocs(r, chosen, "auto-research"));

  // Research findings first (they answer what the KB couldn't), then graded KB context.
  const seen = new Set(hits.map((h) => h.url));
  return {
    researched: true,
    researchSummary: `${r.summary || "Research finished without a summary."} (Live sources checked just now: ${r.toolsTried.join(", ") || "none"}.)`,
    context: [...hits, ...state.context.filter((h) => !seen.has(h.url))],
  };
}
