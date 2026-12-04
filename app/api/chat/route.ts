import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getDb, nowIso } from "@/lib/db";
import { runTurn, threadHistory } from "@/lib/agents/run-turn";
import { alreadyReflected, reflect } from "@/lib/agents/reflection/agent";
import { sseResponse } from "@/lib/trace/sse";
import { sendRunFeedback } from "@/lib/langsmith";
import { admitAgentRun, refusalResponse } from "@/lib/guard/http";
import { withScope } from "@/lib/guard/scope";
import { AreaInput, areaEvent, resolveArea } from "@/lib/geo/request";

const Body = z.object({
  threadId: z.string().uuid(),
  message: z.string().trim().min(1).max(4000),
  /** The visitor's general area (from /api/session or their choice); null = don't use one. */
  area: AreaInput,
});

/**
 * Runs the agent graph for a user message and streams typed trace events (SSE).
 * If the message criticises the previous answer (implicit negative feedback),
 * the reflection agent runs after the answer, in the same stream.
 *
 * Guarded (phase 7): per-client rate limit, a cap on open streams per client,
 * and the cost cap. Refusals are 429 JSON that still carry the emergency advice.
 */
export async function POST(req: Request) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Invalid request", issues: parsed.error.issues }, { status: 400 });
  }
  const { threadId, message } = parsed.data;
  const admitted = await admitAgentRun(req, "chat", threadId);
  if ("status" in admitted) return refusalResponse(admitted);
  const { scope, release } = admitted;
  const area = await resolveArea(req, parsed.data.area);
  const db = getDb();

  db.prepare("INSERT OR IGNORE INTO threads (id) VALUES (?)").run(threadId);
  const history = threadHistory(threadId);
  const prevAssistant = [...history].reverse().find((m) => m.role === "assistant");
  db.prepare("INSERT INTO messages (id, thread_id, role, content) VALUES (?, ?, 'user', ?)").run(randomUUID(), threadId, message);

  const messageId = randomUUID();
  const runId = randomUUID();
  const started = performance.now();

  // Every model call below runs in this scope: attributed to the client and thread for the cost cap.
  return sseResponse((send) =>
    withScope(scope, async () => {
      try {
        send({ type: "run_start", runId, threadId, messageId, at: nowIso() });
        send(areaEvent(area));
        if (scope.localOnly) send({ type: "notice", message: "Usage limit for cloud models reached: answering with the local model only." });
        const turn = await runTurn({
          runId,
          threadId,
          messageId,
          question: message,
          history: history.map(({ role, content }) => ({ role, content })),
          area,
          send,
          signal: req.signal,
        });

        // Implicit feedback: the user says the previous answer was wrong → reflect on it.
        const complaint = turn.classification?.complaint;
        if (complaint && prevAssistant && !alreadyReflected(prevAssistant.id) && !req.signal.aborted) {
          const fb = db
            .prepare("INSERT INTO feedback (message_id, kind, rating, complaint) VALUES (?, 'implicit', -1, ?)")
            .run(prevAssistant.id, complaint);
          const prevRun = db.prepare("SELECT id FROM runs WHERE message_id = ?").get(prevAssistant.id) as { id: string } | undefined;
          if (prevRun) void sendRunFeedback(prevRun.id, "user_rating", 0, `implicit: ${complaint}`);
          await reflect({ feedbackId: Number(fb.lastInsertRowid), trigger: "implicit", emit: send, signal: req.signal });
        }
        send({ type: "run_end", messageId, totalMs: Math.round(performance.now() - started) });
      } finally {
        release();
      }
    }),
  );
}
