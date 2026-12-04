import { StateSchema } from "@langchain/langgraph";
import type { LangGraphRunnableConfig } from "@langchain/langgraph";
import { z } from "zod";
import type { AppliedLesson, Citation, Classification, Grade, NodeName, RetrievalHit, TraceEvent } from "@/lib/trace/events";
import type { Area } from "@/lib/geo/area";

export type HistoryMessage = { role: "user" | "assistant"; content: string };
export type ContextHit = RetrievalHit & { content: string };

export const AgentState = new StateSchema({
  question: z.string(),
  history: z.array(z.custom<HistoryMessage>()).default(() => []),
  messageId: z.string(),
  /** The visitor's general area (from their IP or their choice); null = unknown / not used. */
  area: z.custom<Area>().nullable().default(null),
  classification: z.custom<Classification>().optional(),
  route: z.enum(["rag", "safety", "direct"]).optional(),
  hits: z.array(z.custom<ContextHit>()).default(() => []),
  verdict: z.custom<Grade>().optional(),
  context: z.array(z.custom<ContextHit>()).default(() => []),
  researched: z.boolean().default(false),
  /** Lessons from the reflection memory that match this question. */
  lessons: z.array(z.custom<AppliedLesson>()).default(() => []),
  /** Research agent's one-line conclusion, including negative results ("no alerts found"). */
  researchSummary: z.string().default(""),
  finalAnswer: z.string().default(""),
  citations: z.array(z.custom<Citation>()).default(() => []),
});

export type State = typeof AgentState.State;
export type Update = typeof AgentState.Update;

/** What every node gets besides state: a typed trace emitter and the abort signal. */
export type NodeCtx = {
  emit: (e: TraceEvent) => void;
  signal?: AbortSignal;
  messageId: string;
};

/**
 * Wrap a node so it reports node_start / node_end (with timing) to the trace,
 * and receives a typed emitter backed by LangGraph's custom stream writer.
 */
export function traced(name: NodeName, fn: (state: State, ctx: NodeCtx) => Promise<Update>) {
  return async (state: State, config: LangGraphRunnableConfig): Promise<Update> => {
    const emit = (e: TraceEvent) => config.writer?.(e);
    emit({ type: "node_start", node: name });
    const t0 = performance.now();
    try {
      const out = await fn(state, { emit, signal: config.signal, messageId: state.messageId });
      emit({ type: "node_end", node: name, ms: Math.round(performance.now() - t0) });
      return out;
    } catch (e) {
      emit({ type: "node_end", node: name, ms: Math.round(performance.now() - t0), error: (e as Error).message });
      throw e;
    }
  };
}

/** Forward router events for one LLM call into the trace. */
export function llmEvents(ctx: NodeCtx, purpose: string) {
  return (ev: { type: "provider" | "done"; [k: string]: unknown }) => {
    if (ev.type === "provider") {
      const e = ev as unknown as { provider: "local" | "openrouter"; model: string; fallbackReason?: string };
      ctx.emit({ type: "provider", purpose, provider: e.provider, model: e.model, fallbackReason: e.fallbackReason });
    } else if (ev.type === "done") {
      const e = ev as unknown as {
        provider: "local" | "openrouter";
        model: string;
        latencyMs: number;
        inputTokens?: number;
        outputTokens?: number;
      };
      ctx.emit({
        type: "llm_end",
        purpose,
        provider: e.provider,
        model: e.model,
        latencyMs: Math.round(e.latencyMs),
        inputTokens: e.inputTokens,
        outputTokens: e.outputTokens,
      });
    }
  };
}
