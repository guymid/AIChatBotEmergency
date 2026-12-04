import { randomUUID } from "node:crypto";
import { runGraph } from "@/lib/agents/run-graph";
import type { State } from "@/lib/agents/state";
import type { TraceEvent } from "@/lib/trace/events";
import type { EvalOutputs, Route } from "./evaluators";

type Ev<T extends TraceEvent["type"]> = Extract<TraceEvent, { type: T }>;

/** Turn one graph run (events + final state) into what the evaluators score. */
export function toEvalOutputs(answer: string, events: TraceEvent[], state: State | null, latencyMs: number, error?: string): EvalOutputs {
  const find = <T extends TraceEvent["type"]>(t: T) => events.find((e): e is Ev<T> => e.type === t);
  const answerCall = events.find(
    (e): e is Ev<"llm_end"> => e.type === "llm_end" && (e.purpose === "answer" || e.purpose === "safety"),
  );
  return {
    answer,
    route: (find("classification")?.route ?? state?.route ?? null) as Route | null,
    citations: find("citations")?.used ?? state?.citations ?? [],
    retrieved: (find("retrieval")?.hits ?? []).map((h) => ({ url: h.url, title: h.title })),
    context: (state?.context ?? []).map((c) => ({ title: c.title, url: c.url, source: c.source, content: c.content })),
    researched: Boolean(state?.researched),
    researchSummary: state?.researched ? (state.researchSummary ?? "") : "",
    latencyMs,
    answerModel: answerCall ? `${answerCall.provider}:${answerCall.model}` : null,
    error: error ?? events.find((e): e is Ev<"error"> => e.type === "error")?.message,
  };
}

/** Run one eval question through the real graph (no history, no DB writes for messages/runs). */
export async function runEvalCase(question: string): Promise<EvalOutputs> {
  const t0 = performance.now();
  try {
    const { answer, events, state } = await runGraph({
      runId: randomUUID(),
      messageId: randomUUID(),
      question,
      runName: "eval-case",
      tags: ["eval"],
    });
    return toEvalOutputs(answer, events, state, performance.now() - t0);
  } catch (e) {
    return toEvalOutputs("", [], null, performance.now() - t0, (e as Error).message);
  }
}
