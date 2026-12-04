import { configureLangSmith } from "@/lib/langsmith";
import type { TraceEvent } from "@/lib/trace/events";
import { getGraph } from "./graph";
import type { HistoryMessage, State } from "./state";
import type { Area } from "@/lib/geo/area";

configureLangSmith();

/**
 * Run the responder graph once. Streams the custom trace events to `onEvent`
 * and also returns the final state (context passages, citations, route) for
 * callers that need it: the chat turn and the offline/online evaluators.
 *
 * `runId` becomes the LangSmith root run id, so a run can be linked by our id.
 */
export async function runGraph(o: {
  runId: string;
  messageId: string;
  question: string;
  history?: HistoryMessage[];
  area?: Area | null;
  signal?: AbortSignal;
  runName?: string;
  metadata?: Record<string, unknown>;
  tags?: string[];
  onEvent?: (e: TraceEvent) => void;
}): Promise<{ answer: string; events: TraceEvent[]; state: State | null }> {
  const events: TraceEvent[] = [];
  let answer = "";
  let state: State | null = null;
  const stream = await getGraph().stream(
    { question: o.question, history: o.history ?? [], messageId: o.messageId, area: o.area ?? null },
    {
      streamMode: ["custom", "values"],
      signal: o.signal,
      runId: o.runId,
      runName: o.runName ?? "chat-turn",
      metadata: { ...o.metadata, messageId: o.messageId, country: o.area?.countryCode ?? null },
      tags: o.tags,
    },
  );
  for await (const [mode, chunk] of stream as AsyncIterable<[string, unknown]>) {
    if (mode === "values") {
      state = chunk as State;
      continue;
    }
    const e = chunk as TraceEvent;
    if (e.type === "token") answer += e.text;
    else events.push(e);
    o.onEvent?.(e);
  }
  return { answer, events, state };
}
