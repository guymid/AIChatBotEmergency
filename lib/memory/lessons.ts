import { getDb, nowIso, tx } from "@/lib/db";
import { activeEmbedModelKey, embed } from "@/lib/llm/router";
import type { AppliedLesson } from "@/lib/trace/events";

/**
 * Reflection memory. A lesson = (trigger pattern, rule) learned from a failed
 * answer. Lessons are retrieved by similarity between the new question and the
 * trigger, and injected into prompts, so the bot improves without fine-tuning.
 */

const MIN_SCORE = Number(process.env.LESSON_MIN_SCORE ?? 0.6);
const DUPLICATE_SCORE = 0.9;
const TOP_K = 3;

type LessonRow = { id: number; trigger_pattern: string; rule: string; diagnosis: string };

const toBlob = (v: Float32Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b: Uint8Array) => new Float32Array(b.slice().buffer);
const dot = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  for (let i = 0; i < a.length && i < b.length; i++) s += a[i] * b[i];
  return s;
};

/** Make sure every lesson has a vector for the active embedding model. */
async function ensureLessonEmbeddings(model: string) {
  const db = getDb();
  const missing = db
    .prepare(
      "SELECT id, trigger_pattern FROM lessons l WHERE NOT EXISTS (SELECT 1 FROM lesson_embeddings e WHERE e.lesson_id = l.id AND e.model = ?)",
    )
    .all(model) as { id: number; trigger_pattern: string }[];
  if (!missing.length) return;
  const res = await embed(
    missing.map((m) => m.trigger_pattern),
    "document",
  );
  tx((db) => {
    const ins = db.prepare("INSERT OR REPLACE INTO lesson_embeddings (lesson_id, model, dim, vector) VALUES (?, ?, ?, ?)");
    missing.forEach((m, i) => ins.run(m.id, res.modelKey, res.vectors[i].length, toBlob(res.vectors[i])));
  });
}

async function scoreLessons(query: string): Promise<{ row: LessonRow; score: number }[]> {
  const db = getDb();
  const count = (db.prepare("SELECT COUNT(*) AS n FROM lessons").get() as { n: number }).n;
  if (!count) return [];
  const model = await activeEmbedModelKey();
  if (!model) return [];
  await ensureLessonEmbeddings(model);
  const q = await embed([query], "query");
  const rows = db
    .prepare(
      `SELECT l.id, l.trigger_pattern, l.rule, l.diagnosis, e.vector FROM lessons l
       JOIN lesson_embeddings e ON e.lesson_id = l.id AND e.model = ?`,
    )
    .all(q.modelKey) as (LessonRow & { vector: Uint8Array })[];
  return rows
    .map((r) => ({ row: r, score: dot(q.vectors[0], fromBlob(r.vector)) }))
    .sort((a, b) => b.score - a.score);
}

/** Read-only: every lesson's similarity to a query (for the Inspect panels). Doesn't count as "applied". */
export async function previewLessons(query: string) {
  const scored = await scoreLessons(query);
  return {
    minScore: MIN_SCORE,
    topK: TOP_K,
    lessons: scored.map((s, i) => ({
      id: s.row.id,
      rule: s.row.rule,
      trigger: s.row.trigger_pattern,
      score: Number(s.score.toFixed(3)),
      wouldApply: i < TOP_K && s.score >= MIN_SCORE,
    })),
  };
}

/**
 * Candidate lessons for this question: the most similar triggers above
 * LESSON_MIN_SCORE. Similarity alone over-matches (a trigger like "preparedness
 * questions about a hazard…" scores high against almost any question), so the
 * grader confirms which candidates really apply. LESSONS_DISABLED=true turns
 * lessons off (e.g. to measure their effect with `npm run eval`).
 */
export async function lessonCandidates(query: string): Promise<AppliedLesson[]> {
  if (process.env.LESSONS_DISABLED === "true") return [];
  try {
    const scored = (await scoreLessons(query)).filter((s) => s.score >= MIN_SCORE).slice(0, TOP_K);
    return scored.map((s) => ({ id: s.row.id, rule: s.row.rule, trigger: s.row.trigger_pattern, score: Number(s.score.toFixed(3)) }));
  } catch (e) {
    console.warn("[lessons] lookup failed", e);
    return [];
  }
}

/** Count the lessons the grader confirmed as applied (not during evals). */
export function recordLessonsApplied(ids: number[]) {
  if (!ids.length || process.env.EVAL_READONLY === "1") return;
  const upd = getDb().prepare("UPDATE lessons SET applied_count = applied_count + 1, last_applied_at = ? WHERE id = ?");
  const now = nowIso();
  for (const id of ids) upd.run(now, id);
}

/** Store a lesson unless a near-identical one exists. */
export async function addLesson(l: {
  trigger: string;
  rule: string;
  diagnosis: string;
  feedbackId: number;
}): Promise<{ id: number; duplicateOf?: number }> {
  const similar = (await scoreLessons(l.trigger))[0];
  if (similar && similar.score >= DUPLICATE_SCORE) return { id: similar.row.id, duplicateOf: similar.row.id };

  const db = getDb();
  const r = db
    .prepare("INSERT INTO lessons (trigger_pattern, diagnosis, rule, feedback_id) VALUES (?, ?, ?, ?)")
    .run(l.trigger, l.diagnosis, l.rule, l.feedbackId);
  const id = Number(r.lastInsertRowid);
  const e = await embed([l.trigger], "document");
  db.prepare("INSERT OR REPLACE INTO lesson_embeddings (lesson_id, model, dim, vector) VALUES (?, ?, ?, ?)").run(
    id,
    e.modelKey,
    e.vectors[0].length,
    toBlob(e.vectors[0]),
  );
  return { id };
}

/** Prompt section listing the applied lessons (empty string if none). */
export function lessonsBlock(lessons: AppliedLesson[] | undefined): string {
  if (!lessons?.length) return "";
  return `\n\nLESSONS FROM PAST MISTAKES (learned from user feedback; follow them when they apply):\n${lessons
    .map((l) => `- ${l.rule}`)
    .join("\n")}`;
}
