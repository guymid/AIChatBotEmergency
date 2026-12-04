import { getDb } from "@/lib/db";
import { runGraph } from "./run-graph";
import { maybeEvaluateOnline } from "@/lib/evals/online";
import { currentScope, withScope } from "@/lib/guard/scope";
import type { HistoryMessage } from "./state";
import type { Area } from "@/lib/geo/area";
import { takeIngest } from "./research/ingest-queue";
import type { Classification, TraceEvent } from "@/lib/trace/events";

/**
 * Run the responder graph for one question: stream its events through `send`,
 * report research auto-ingestion, then persist the assistant message and the
 * run record (which the reflection agent reloads if the answer is criticised).
 */
export async function runTurn(o: {
  runId: string;
  threadId: string;
  messageId: string;
  question: string;
  history: HistoryMessage[];
  area?: Area | null;
  send: (e: TraceEvent) => void;
  signal?: AbortSignal;
}): Promise<{ answer: string; classification?: Classification; error?: string }> {
  const t0 = performance.now();
  const trace: TraceEvent[] = [];
  let answer = "";
  let error: string | undefined;
  let state: Awaited<ReturnType<typeof runGraph>>["state"] = null;
  const send = (e: TraceEvent) => {
    if (e.type === "token") answer += e.text;
    else trace.push(e);
    o.send(e);
  };

  try {
    const res = await runGraph({
      runId: o.runId,
      messageId: o.messageId,
      question: o.question,
      history: o.history,
      area: o.area,
      signal: o.signal,
      metadata: { threadId: o.threadId },
      onEvent: send,
    });
    state = res.state;

    const ing = await takeIngest(o.messageId);
    if (ing) {
      send(
        "error" in ing
          ? { type: "ingest", documents: 0, unchanged: 0, chunksAdded: 0, embedded: 0, ms: ing.ms, urls: ing.urls, error: ing.error }
          : {
              type: "ingest",
              documents: ing.documents,
              unchanged: ing.unchanged,
              chunksAdded: ing.chunksAdded,
              embedded: ing.embedded,
              embedModel: ing.embedModel,
              ms: ing.ms,
              urls: ing.urls,
            },
      );
    }
  } catch (e) {
    if (o.signal?.aborted) error = "aborted by user";
    else {
      console.error("[turn]", e);
      error = (e as Error).message ?? "Something went wrong";
      send({ type: "error", message: error });
    }
  }

  if (answer) {
    getDb().prepare("INSERT INTO messages (id, thread_id, role, content) VALUES (?, ?, 'assistant', ?)").run(o.messageId, o.threadId, answer);
  }
  const cls = trace.find((e): e is Extract<TraceEvent, { type: "classification" }> => e.type === "classification");
  const totalMs = performance.now() - t0;
  saveRun({ ...o, trace, error, totalMs });
  // Sampled online evaluation (judges groundedness + helpfulness in the background).
  if (answer && !error && state) {
    const job = () => maybeEvaluateOnline({ runId: o.runId, messageId: o.messageId, question: o.question, answer, state, latencyMs: totalMs });
    // Judge calls are the app's cost, not the user's: attributed as web-eval (global cap only).
    const scope = currentScope();
    void (scope ? withScope({ client: scope.client, origin: "web-eval", localOnly: scope.localOnly }, job) : job());
  }
  return { answer, classification: cls?.result, error };
}

function saveRun(r: {
  runId: string;
  threadId: string;
  messageId: string;
  question: string;
  trace: TraceEvent[];
  error?: string;
  totalMs: number;
}) {
  const find = <T extends TraceEvent["type"]>(type: T) =>
    r.trace.find((e): e is Extract<TraceEvent, { type: T }> => e.type === type);
  const cls = find("classification");
  const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
  try {
    getDb()
      .prepare(
        `INSERT INTO runs (id, thread_id, message_id, question, route, classification, retrieval, grade, citations, events, total_ms, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.runId,
        r.threadId,
        r.messageId,
        r.question,
        cls?.route ?? null,
        json(cls?.result),
        json(find("retrieval")),
        json(find("grade")),
        json(find("citations")?.used),
        JSON.stringify(r.trace),
        Math.round(r.totalMs),
        r.error ?? null,
      );
  } catch (e) {
    console.error("[turn] failed to save run", e);
  }
}

/** Messages of a thread in order, optionally only those before a given message. */
export function threadHistory(threadId: string, opts: { before?: string; limit?: number } = {}): (HistoryMessage & { id: string })[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT id, role, content, rowid FROM messages WHERE thread_id = ? ORDER BY created_at, rowid")
    .all(threadId) as (HistoryMessage & { id: string })[];
  const cut = opts.before ? rows.findIndex((m) => m.id === opts.before) : -1;
  const list = cut >= 0 ? rows.slice(0, cut) : rows;
  return list.slice(-(opts.limit ?? 20)).map(({ id, role, content }) => ({ id, role, content }));
}
