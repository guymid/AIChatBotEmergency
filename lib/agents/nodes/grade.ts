import { sanitizeUntrusted } from "@/lib/guard/injection";
import { z } from "zod";
import { structuredChat } from "@/lib/llm/router";
import { GRADE_PROMPT, gradeLessonsBlock } from "@/lib/agents/prompts";
import { recordLessonsApplied } from "@/lib/memory/lessons";
import { llmEvents, type NodeCtx, type State, type Update } from "@/lib/agents/state";
import type { Grade } from "@/lib/trace/events";

const Gap = z.enum(["none", "minor", "core", "live"]);
const Schema = z.object({
  relevant: z.array(z.coerce.number()).catch([]),
  gap: Gap.optional().catch(undefined),
  // Older-style answers ("sufficient": true|false) are still understood.
  sufficient: z.boolean().optional().catch(undefined),
  lessons: z.array(z.union([z.number(), z.string()]).transform((v) => Number(String(v).replace(/^L/i, "")))).catch([]),
  reasoning: z.string().catch(""),
});

/**
 * Characters of each passage the grader reads. Chunks are at most ~800 tokens
 * (~3,200 characters), so the default shows them whole: a cut-off passage made
 * the grader report missing content (e.g. "the kit checklist is cut off") and
 * sent evergreen questions to the research agent.
 */
const PASSAGE_CHARS = Number(process.env.GRADE_PASSAGE_CHARS ?? 3600);

/** Research runs only when it can help: live information is needed, or the core of the question is missing. */
function researchDecision(gap: Grade["gap"], kept: number, needsLiveData: boolean): NonNullable<Grade["research"]> {
  if (kept === 0) return { run: true, reason: "no relevant passages in the knowledge base" };
  if (gap === "live") return { run: true, reason: "the question needs current information the knowledge base lacks" };
  if (gap === "core") return { run: true, reason: "the knowledge base doesn't cover the core of the question" };
  if (needsLiveData && gap !== "none") return { run: true, reason: "live-data question; the passages don't fully cover it" };
  return { run: false, reason: gap === "minor" ? "the passages cover the core; the answer notes what's missing" : "the passages answer the question" };
}

/**
 * Relevance grading. Irrelevant passages are dropped from the answer context;
 * the gap rating decides whether the research agent runs; and the grader
 * confirms which candidate lessons (found by similarity) apply.
 */
export async function grade(state: State, ctx: NodeCtx): Promise<Update> {
  const hits = state.hits;
  const candidates = state.lessons;
  const needsLive = !!state.classification?.needsLiveData;
  if (!hits.length) {
    const g: Grade = { relevantChunkIds: [], sufficient: false, gap: "core", research: researchDecision("core", 0, needsLive), reasoning: "No passages were retrieved." };
    ctx.emit({ type: "grade", result: g, kept: 0, total: 0 });
    return { verdict: g, context: [], lessons: [] };
  }

  // Short local ids (1..n) are easier for small models than chunk ids.
  const passages = hits
    .map((h, i) => {
      const date = h.expiresAt ? ` | published ${h.publishedAt ?? "unknown"}` : "";
      const body = h.content.length > PASSAGE_CHARS ? `${h.content.slice(0, PASSAGE_CHARS)}…` : h.content;
      // Injection guard (silent here: the answer node reports what it removed).
      return `[${i + 1}] ${sanitizeUntrusted(h.title).text} (${h.source}${date})\n${sanitizeUntrusted(body).text}`;
    })
    .join("\n\n");

  const res = await structuredChat({
    tier: "small",
    purpose: "grade",
    schema: Schema,
    messageId: ctx.messageId,
    signal: ctx.signal,
    onEvent: llmEvents(ctx, "grade"),
    messages: [
      ["system", GRADE_PROMPT + gradeLessonsBlock(candidates)],
      [
        "human",
        `Question: ${state.classification?.searchQuery ?? state.question}\nOriginal message: ${state.question}\n\nPassages:\n${passages}`,
      ],
    ],
  });

  let g: Grade;
  let context = hits;
  let lessons = candidates;
  if (res.data) {
    const keep = new Set(res.data.relevant.filter((n) => n >= 1 && n <= hits.length));
    context = hits.filter((_, i) => keep.has(i + 1));
    const gap = res.data.gap ?? (res.data.sufficient === false ? (needsLive ? "live" : "core") : "none");
    const confirmed = new Set(res.data.lessons);
    lessons = candidates.filter((l) => confirmed.has(l.id));
    g = {
      relevantChunkIds: context.map((h) => h.chunkId),
      sufficient: (gap === "none" || gap === "minor") && context.length > 0,
      gap,
      research: researchDecision(gap, context.length, needsLive),
      reasoning: res.data.reasoning,
    };
  } else {
    // Grader output unusable: keep every passage rather than answer blind, and
    // apply no lessons (their fit is unconfirmed).
    lessons = [];
    g = {
      relevantChunkIds: hits.map((h) => h.chunkId),
      sufficient: true,
      research: { run: false, reason: "grader output unusable; answering from all retrieved passages" },
      reasoning: "Grader output could not be parsed; using all retrieved passages.",
      parseError: res.error,
    };
  }

  if (candidates.length) {
    const rejected = candidates.filter((c) => !lessons.includes(c));
    ctx.emit({ type: "lessons_applied", lessons, ...(rejected.length ? { rejected } : {}) });
    recordLessonsApplied(lessons.map((l) => l.id));
  }
  ctx.emit({ type: "grade", result: g, kept: context.length, total: hits.length });
  return { verdict: g, context, lessons };
}
