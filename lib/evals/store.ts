import { getDb, nowIso } from "@/lib/db";
import { METRICS, type Score } from "./evaluators";

/** Persistence + summaries for offline experiments (eval_runs / eval_results). */

export type CaseResult = {
  exampleId: string;
  category: string;
  question: string;
  reference: string;
  answer: string;
  route: string | null;
  latencyMs: number;
  scores: Score[];
  error?: string;
};

export type Summary = {
  metrics: Record<string, { mean: number; n: number }>;
  latency: { p50: number | null; p90: number | null };
  byCategory: Record<string, { n: number; correctness: number | null }>;
  failures: number;
  /** Scores the judge failed to produce (kept with error: true). */
  judgeErrors?: number;
};

const mean = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 1000) / 1000 : null);
const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

export function summarize(results: CaseResult[]): Summary {
  const metrics: Summary["metrics"] = {};
  for (const m of METRICS) {
    const xs = results.flatMap((r) => r.scores.filter((s) => s.key === m.key && s.score !== null).map((s) => s.score!));
    if (xs.length) metrics[m.key] = { mean: mean(xs)!, n: xs.length };
  }
  const byCategory: Summary["byCategory"] = {};
  for (const r of results) {
    const c = (byCategory[r.category] ??= { n: 0, correctness: null });
    c.n++;
  }
  for (const cat of Object.keys(byCategory)) {
    const xs = results
      .filter((r) => r.category === cat)
      .flatMap((r) => r.scores.filter((s) => s.key === "correctness" && s.score !== null).map((s) => s.score!));
    byCategory[cat].correctness = mean(xs);
  }
  const lat = results.map((r) => r.latencyMs / 1000);
  return {
    metrics,
    latency: { p50: pct(lat, 0.5), p90: pct(lat, 0.9) },
    byCategory,
    failures: results.filter((r) => r.error).length,
    judgeErrors: results.reduce((n, r) => n + r.scores.filter((s) => s.error).length, 0),
  };
}

export function startEvalRun(id: string, examples: number, gitSha: string | null) {
  getDb()
    .prepare("INSERT INTO eval_runs (id, started_at, examples, git_sha) VALUES (?, ?, ?, ?)")
    .run(id, nowIso(), examples, gitSha);
}

export function saveCaseResult(runId: string, r: CaseResult) {
  getDb()
    .prepare(
      `INSERT INTO eval_results (run_id, example_id, category, question, reference, answer, route, latency_ms, scores, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      runId,
      r.exampleId,
      r.category,
      r.question,
      r.reference,
      r.answer,
      r.route,
      Math.round(r.latencyMs),
      JSON.stringify(Object.fromEntries(r.scores.map((s) => [s.key, { score: s.score, comment: s.comment ?? null }]))),
      r.error ?? null,
    );
}

export function finishEvalRun(
  id: string,
  f: {
    status: "done" | "failed";
    summary?: Summary;
    gate?: unknown;
    answerModel?: string | null;
    judgeModel?: string | null;
    langsmithExperiment?: string | null;
    langsmithUrl?: string | null;
    error?: string;
  },
) {
  getDb()
    .prepare(
      `UPDATE eval_runs SET finished_at = ?, status = ?, summary = ?, gate = ?, answer_model = ?, judge_model = ?,
              langsmith_experiment = ?, langsmith_url = ?, error = ? WHERE id = ?`,
    )
    .run(
      nowIso(),
      f.status,
      f.summary ? JSON.stringify(f.summary) : null,
      f.gate ? JSON.stringify(f.gate) : null,
      f.answerModel ?? null,
      f.judgeModel ?? null,
      f.langsmithExperiment ?? null,
      f.langsmithUrl ?? null,
      f.error ?? null,
      id,
    );
}
