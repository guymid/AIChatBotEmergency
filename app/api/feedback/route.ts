import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getDb, nowIso } from "@/lib/db";
import { runTurn, threadHistory } from "@/lib/agents/run-turn";
import { alreadyReflected, reflect } from "@/lib/agents/reflection/agent";
import { sseResponse } from "@/lib/trace/sse";
import { sendRunFeedback } from "@/lib/langsmith";
import { admitAgentRun, limitRequest, refusalResponse } from "@/lib/guard/http";
import { withScope } from "@/lib/guard/scope";
import { AreaInput, areaEvent, resolveArea } from "@/lib/geo/request";

const Body = z.object({
  messageId: z.string().uuid(),
  rating: z.union([z.literal(1), z.literal(-1)]),
  comment: z.string().trim().max(2000).optional(),
  area: AreaInput,
});

/**
 * Explicit feedback on an assistant message.
 * 👍 → recorded (JSON response).
 * 👎 / "this was wrong" → recorded, then the reflection agent runs and, unless
 * the answer is judged fine, a revised answer is generated — all streamed (SSE).
 * A 👎 is admitted like a chat turn (rate limit, stream slot, cost cap).
 */
export async function POST(req: Request) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Invalid request", issues: parsed.error.issues }, { status: 400 });
  const { messageId, rating, comment } = parsed.data;
  const db = getDb();
  if (rating === 1) {
    const limited = limitRequest(req, "inspect"); // a DB write: light limit
    if ("status" in limited) return refusalResponse(limited);
  }

  const msg = db.prepare("SELECT thread_id, role FROM messages WHERE id = ?").get(messageId) as
    | { thread_id: string; role: string }
    | undefined;
  if (!msg || msg.role !== "assistant") return Response.json({ error: "assistant message not found" }, { status: 404 });

  const reflectedBefore = alreadyReflected(messageId);
  const admitted = rating === -1 && !reflectedBefore ? await admitAgentRun(req, "feedback", msg.thread_id) : null;
  if (admitted && "status" in admitted) return refusalResponse(admitted);

  const fb = db
    .prepare("INSERT INTO feedback (message_id, kind, rating, comment) VALUES (?, 'explicit', ?, ?)")
    .run(messageId, rating, comment ?? null);
  const feedbackId = Number(fb.lastInsertRowid);
  // Mirror the rating onto the LangSmith trace of the run that produced this answer.
  const run = db.prepare("SELECT id FROM runs WHERE message_id = ?").get(messageId) as { id: string } | undefined;
  if (run) void sendRunFeedback(run.id, "user_rating", rating === 1 ? 1 : 0, comment);

  if (rating === 1) return Response.json({ ok: true, feedbackId });
  if (reflectedBefore || !admitted) {
    db.prepare("UPDATE feedback SET status = 'resolved', diagnosis = 'duplicate' WHERE id = ?").run(feedbackId);
    return Response.json({ ok: true, feedbackId, note: "This answer was already reviewed by the reflection agent." });
  }
  const { scope, release } = admitted;
  const area = await resolveArea(req, parsed.data.area);

  const threadId = msg.thread_id;
  const runId = randomUUID();
  const revisedId = randomUUID();
  const started = performance.now();

  return sseResponse((send) =>
    withScope(scope, async () => {
      try {
        send({ type: "run_start", runId, threadId, messageId: revisedId, at: nowIso() });
        const r = await reflect({ feedbackId, trigger: "explicit", emit: send, signal: req.signal });

        // Regenerate an improved answer with the fixes and the new lesson in place.
        if (r.diagnosis !== "not-a-failure" && r.fix && !req.signal.aborted) {
          const before = threadHistory(threadId, { before: messageId });
          // History up to (not including) the question that produced the failed answer.
          const lastUser = before.map((m) => m.role).lastIndexOf("user");
          const history = (lastUser >= 0 ? before.slice(0, lastUser) : before).map(({ role, content }) => ({ role, content }));
          send({ type: "regen_start", messageId: revisedId, replaces: messageId });
          send(areaEvent(area));
          const turn = await runTurn({ runId, threadId, messageId: revisedId, question: r.question, history, area, send, signal: req.signal });
          if (turn.answer) db.prepare("UPDATE feedback SET revised_message_id = ? WHERE id = ?").run(revisedId, feedbackId);
        }
        send({ type: "run_end", messageId: revisedId, totalMs: Math.round(performance.now() - started) });
      } finally {
        release();
      }
    }),
  );
}
