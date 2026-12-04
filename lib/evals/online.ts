import { getDb } from "@/lib/db";
import { sendRunFeedback } from "@/lib/langsmith";
import { cloudBlocked } from "@/lib/guard/budget";
import type { State } from "@/lib/agents/state";
import { citationScore, judgeAnswer, judgeGroundedness, type EvalOutputs, type Route } from "./evaluators";

/**
 * Online evaluation: a sample of live answers (ONLINE_EVAL_RATE, default 0.2) is
 * judged in the background after the user already has the answer. Scores are
 * stored for the Evals tab and attached to the LangSmith trace as feedback.
 */
const rate = () => {
  const r = Number(process.env.ONLINE_EVAL_RATE ?? 0.2);
  return Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.2;
};

const g = globalThis as unknown as { __onlineEvals?: number };

export async function maybeEvaluateOnline(o: {
  runId: string;
  messageId: string;
  question: string;
  answer: string;
  state: State;
  latencyMs: number;
}) {
  if (process.env.EVAL_READONLY === "1" || Math.random() >= rate()) return;
  if ((g.__onlineEvals ?? 0) >= 3) return; // don't pile up judge calls under load
  if (cloudBlocked()) return; // cost cap reached: judging is optional, skip it
  g.__onlineEvals = (g.__onlineEvals ?? 0) + 1;
  try {
    const route = (o.state.route ?? null) as Route | null;
    const out: EvalOutputs = {
      answer: o.answer,
      route,
      citations: o.state.citations ?? [],
      retrieved: [],
      context: (o.state.context ?? []).map((c) => ({ title: c.title, url: c.url, source: c.source, content: c.content })),
      researched: o.state.researched,
      researchSummary: o.state.researched ? (o.state.researchSummary ?? "") : "",
      latencyMs: o.latencyMs,
      answerModel: null,
    };
    let judge: string | null = null;
    const onModel = (m: string) => (judge = m);
    const [answerScores, grounded] = await Promise.all([
      judgeAnswer({ question: o.question, answer: o.answer, onModel }),
      route === "rag" ? judgeGroundedness({ question: o.question, answer: o.answer, context: out.context, researchSummary: out.researchSummary, onModel }) : Promise.resolve(null),
    ]);
    const scores = [...answerScores, ...(grounded ? [grounded] : []), citationScore(out)].filter((s) => s.score !== null);
    const get = (k: string) => scores.find((s) => s.key === k)?.score ?? null;

    getDb()
      .prepare(
        `INSERT INTO online_evals (run_id, message_id, question, route, groundedness, helpfulness, citation, comments, judge_model, latency_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        o.runId,
        o.messageId,
        o.question,
        route,
        get("groundedness"),
        get("helpfulness"),
        get("citation"),
        JSON.stringify(Object.fromEntries(scores.map((s) => [s.key, s.comment ?? ""]))),
        judge,
        Math.round(o.latencyMs),
      );
    await Promise.all(scores.map((s) => sendRunFeedback(o.runId, `online_${s.key}`, s.score!, s.comment)));
  } catch (e) {
    console.warn("[online-eval] failed", (e as Error).message);
  } finally {
    g.__onlineEvals = (g.__onlineEvals ?? 1) - 1;
  }
}
