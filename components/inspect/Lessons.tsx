"use client";

import { useState } from "react";
import { DIAG_STYLE, Empty, Loading, Pill, Stat, ago, fmt, inputCls, useInspect } from "./ui";

type Lesson = {
  id: number;
  trigger: string;
  rule: string;
  diagnosis: string;
  appliedCount: number;
  lastAppliedAt: string | null;
  createdAt: string;
  feedbackId: number | null;
  feedbackKind: "explicit" | "implicit" | null;
  complaint: string | null;
  question: string | null;
  models: string | null;
};
type LessonsResponse = { lessons: Lesson[]; minScore: number; topK: number };
type Match = { lessons: { minScore: number; lessons: { id: number; score: number; wouldApply: boolean }[] } | null };

export function Lessons() {
  const { data, error, loading } = useInspect<LessonsResponse>("lessons");
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const match = useInspect<Match>(query ? "rag" : null, `test=${encodeURIComponent(query)}&k=1`);
  const scores = new Map((query && !match.loading ? (match.data?.lessons?.lessons ?? []) : []).map((l) => [l.id, l]));

  const lessons = [...(data?.lessons ?? [])];
  if (query && scores.size) lessons.sort((a, b) => (scores.get(b.id)?.score ?? -1) - (scores.get(a.id)?.score ?? -1));
  const applied = lessons.reduce((s, l) => s + l.appliedCount, 0);

  return (
    <div className="space-y-3">
      <p className="text-xs text-black/60 dark:text-white/60">
        What the reflection agent has learned from feedback. Each question is embedded and compared with every lesson’s trigger; up to{" "}
        {data?.topK ?? 3} lessons with similarity ≥ {data?.minScore ?? 0.6} become candidates. The grader, which sees the question and the
        passages, confirms which really apply, and only those reach the answer — the bot improves without fine-tuning.
      </p>
      {data && (
        <div className="grid grid-cols-3 gap-2">
          <Stat label="lessons" value={data.lessons.length} />
          <Stat label="times applied" value={applied} />
          <Stat label="never applied" value={data.lessons.filter((l) => !l.appliedCount).length} />
        </div>
      )}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(text.trim());
        }}
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Which lessons would apply to a question? (e.g. “what goes in a go-bag for my dog”)"
          className={`${inputCls} flex-1`}
        />
        <button type="submit" disabled={!text.trim()} className="rounded bg-violet-600 px-3 text-sm font-medium text-white disabled:opacity-40">
          Match
        </button>
        {query && (
          <button
            type="button"
            onClick={() => {
              setQuery("");
              setText("");
            }}
            className="rounded border px-2 text-sm"
          >
            clear
          </button>
        )}
      </form>
      {query && <Loading error={match.error} loading={match.loading} />}

      <Loading error={error} loading={loading} />
      {data && lessons.length === 0 && <Empty>No lessons yet. Give an answer a 👎 (or tell the bot it was wrong) to start one.</Empty>}
      <ul className="space-y-2">
        {lessons.map((l) => {
          const m = scores.get(l.id);
          return (
            <li
              key={l.id}
              className={`rounded-md border p-3 text-sm ${
                m?.wouldApply ? "border-violet-500 bg-violet-500/5" : "border-black/10 dark:border-white/10"
              } ${query && m && !m.wouldApply ? "opacity-60" : ""}`}
            >
              <div className="mb-1 flex flex-wrap items-center gap-2 text-xs">
                <b>#{l.id}</b>
                <Pill className={DIAG_STYLE[l.diagnosis] ?? "bg-zinc-300"}>{l.diagnosis}</Pill>
                {m && (
                  <Pill className={m.wouldApply ? "bg-violet-600 text-white" : "bg-zinc-300 text-zinc-800"}>
                    similarity {m.score.toFixed(3)} {m.wouldApply ? "· candidate" : ""}
                  </Pill>
                )}
                <span className="ml-auto text-black/50 dark:text-white/50" title={l.lastAppliedAt ? `last applied ${fmt(l.lastAppliedAt)}` : ""}>
                  applied {l.appliedCount}× {l.lastAppliedAt && `· last ${ago(l.lastAppliedAt)}`} · learned {ago(l.createdAt)}
                </span>
              </div>
              <p>{l.rule}</p>
              <p className="mt-1 text-xs text-black/55 dark:text-white/55">
                <b>When:</b> {l.trigger}
              </p>
              {(l.question || l.complaint) && (
                <p className="mt-1 text-xs text-black/55 dark:text-white/55">
                  <b>Learned from</b> {l.feedbackKind === "implicit" ? "a complaint in chat" : "👎 feedback"} #{l.feedbackId}
                  {l.question && <> on “{l.question}”</>}
                  {l.complaint && <> — “{l.complaint}”</>}
                </p>
              )}
              {!l.models && <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">no embedding yet — added on next lookup</p>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
