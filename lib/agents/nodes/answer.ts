import type { BaseMessageLike } from "@langchain/core/messages";
import { streamChat } from "@/lib/llm/router";
import { answerSystemPrompt, type ContextBlock } from "@/lib/agents/prompts";
import { lessonsBlock } from "@/lib/memory/lessons";
import { llmEvents, type NodeCtx, type State, type Update } from "@/lib/agents/state";
import type { Citation } from "@/lib/trace/events";
import { sanitizeUntrusted } from "@/lib/guard/injection";
import { areaAlertsSummary } from "@/lib/geo/alerts";

/** Total characters of source text given to the answer model (keeps small local contexts safe). */
const CONTEXT_MAX_CHARS = Number(process.env.CONTEXT_MAX_CHARS ?? 14_000);
const HISTORY_TURNS = 8;

export function historyMessages(state: State): BaseMessageLike[] {
  return state.history
    .slice(-HISTORY_TURNS)
    .map((m) => [m.role === "user" ? "human" : "ai", m.content] as [string, string]);
}

/**
 * Share the context budget across passages: short passages take only what they
 * need and leave the rest to longer ones, so a long passage (e.g. a full kit
 * checklist) is cut only when the total really exceeds the budget.
 */
export function allocateBudget(lengths: number[], budget: number): number[] {
  const out = new Array<number>(lengths.length).fill(0);
  const order = lengths.map((len, i) => ({ len, i })).sort((a, b) => a.len - b.len);
  let left = budget;
  order.forEach(({ len, i }, k) => {
    const share = Math.floor(left / (order.length - k));
    out[i] = Math.min(len, share);
    left -= out[i];
  });
  return out;
}

const sameArea =(location: string | null | undefined, country: string) =>
  !location || location.toLowerCase().includes(country.toLowerCase()) || country.toLowerCase().includes(location.toLowerCase());

export async function answer(state: State, ctx: NodeCtx): Promise<Update> {
  const mode = state.route === "direct" ? "direct" : "rag";
  const ctxHits = mode === "rag" ? state.context : [];
  // Stored chunks were cleaned at ingest; re-check here for older rows and live research results.
  const cleaned = ctxHits.map((h) => ({ body: sanitizeUntrusted(h.content), title: sanitizeUntrusted(h.title) }));
  const budget = allocateBudget(
    cleaned.map((c) => c.body.text.length),
    CONTEXT_MAX_CHARS,
  );
  const blocks: ContextBlock[] = ctxHits.map((h, i) => {
    const { body, title } = cleaned[i];
    const perBlock = budget[i];
    const removed = [...title.removed, ...body.removed];
    if (removed.length) ctx.emit({ type: "guard", where: "answer", title: title.text, url: h.url, removed });
    return {
    n: i + 1,
    title: title.text,
    source: h.source,
    url: h.url,
    publishedAt: h.publishedAt,
    fetchedAt: h.fetchedAt,
    expiresAt: h.expiresAt,
    content: body.text.length > perBlock ? `${body.text.slice(0, perBlock)}…` : body.text,
    };
  });

  const system = answerSystemPrompt({
    blocks,
    classification: state.classification,
    // Research that found something covers what the knowledge base lacked.
    sufficient: state.verdict?.sufficient || (state.researched && ctxHits.some((h) => h.chunkId < 0)),
    minorGap: state.verdict?.gap === "minor" && !state.researched ? state.verdict.reasoning : undefined,
    mode,
    researchSummary: state.researched ? state.researchSummary : undefined,
    area: state.area,
    // Live items for the user's area, when the question is about current conditions there.
    areaAlerts:
      state.area && state.classification?.needsLiveData && sameArea(state.classification.location, state.area.country)
        ? areaAlertsSummary(state.area)
        : undefined,
  });
  const messages: BaseMessageLike[] = [["system", system + lessonsBlock(state.lessons)], ...historyMessages(state), ["human", state.question]];

  let text = "";
  const onEvent = llmEvents(ctx, "answer");
  for await (const ev of streamChat({ tier: "large", purpose: "answer", messages, messageId: ctx.messageId, signal: ctx.signal })) {
    if (ev.type === "token") {
      text += ev.text;
      ctx.emit({ type: "token", text: ev.text });
    } else {
      onEvent(ev);
    }
  }

  // Which sources did the answer actually cite?
  const usedNums = new Set([...text.matchAll(/\[(\d{1,2})\]/g)].map((m) => Number(m[1])));
  const citations: Citation[] = blocks
    .filter((b) => usedNums.has(b.n))
    .map((b) => {
      const h = ctxHits[b.n - 1];
      return { n: b.n, chunkId: h.chunkId, title: h.title, url: h.url, source: h.source, fetchedAt: h.fetchedAt, live: !!h.expiresAt };
    });
  if (mode === "rag") ctx.emit({ type: "citations", used: citations, considered: blocks.length });

  return { finalAnswer: text, citations };
}
