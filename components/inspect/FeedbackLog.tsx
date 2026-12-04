"use client";

import { useState } from "react";
import type { TraceEvent } from "@/lib/trace/events";
import { ReflectionCard } from "@/components/ops-panel/RunTrace";
import { Markdown } from "@/components/chat/Markdown";
import { DIAG_STYLE, Empty, Loading, Pill, Stat, ago, fmt, useInspect } from "./ui";

type Feedback = {
  id: number;
  kind: "explicit" | "implicit";
  rating: 1 | -1 | null;
  comment: string | null;
  complaint: string | null;
  diagnosis: string | null;
  status: string;
  createdAt: string;
  messageId: string;
  revisedMessageId: string | null;
  question: string | null;
  answer: string | null;
  revisedAnswer: string | null;
  lessonId: number | null;
  lessonRule: string | null;
  evalCaseId: number | null;
  evalExpected: string | null;
  reflection: TraceEvent[];
};
type FeedbackResponse = {
  stats: { total: number; up: number; down: number; implicit: number; lessons: number; revised: number };
  diagnoses: { diagnosis: string; n: number }[];
  feedback: Feedback[];
};

const STATUS: Record<string, string> = {
  new: "bg-zinc-300 text-zinc-800",
  reflecting: "bg-blue-600 text-white",
  resolved: "bg-green-600 text-white",
  failed: "bg-red-600 text-white",
};

function Row({ f }: { f: Feedback }) {
  const [open, setOpen] = useState(false);
  const signal = f.kind === "implicit" ? "💬 complaint" : f.rating === 1 ? "👍" : "👎";
  return (
    <li className="rounded-md border border-black/10 text-sm dark:border-white/10">
      <button onClick={() => setOpen((v) => !v)} className="flex w-full flex-wrap items-center gap-2 p-2 text-left hover:bg-black/5 dark:hover:bg-white/5">
        <span className="w-24 shrink-0 text-xs">{signal}</span>
        <span className="min-w-0 flex-1 truncate">
          {f.question ? `“${f.question}”` : <span className="text-black/45">(question unavailable)</span>}
          {(f.comment || f.complaint) && <span className="text-black/55 dark:text-white/55"> — {f.comment ?? f.complaint}</span>}
        </span>
        {f.diagnosis && <Pill className={DIAG_STYLE[f.diagnosis] ?? "bg-zinc-300"}>{f.diagnosis}</Pill>}
        {f.rating !== 1 && <Pill className={STATUS[f.status] ?? ""}>{f.status}</Pill>}
        {f.lessonId && <span title={f.lessonRule ?? ""}>📘</span>}
        {f.evalCaseId && <span title="eval case added">🧪</span>}
        {f.revisedMessageId && <span title="revised answer generated">↻</span>}
        <span className="w-20 shrink-0 text-right text-xs text-black/45 dark:text-white/45" title={fmt(f.createdAt)}>
          {ago(f.createdAt)}
        </span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-black/10 p-3 dark:border-white/10">
          <div className={`grid gap-3 ${f.revisedAnswer ? "md:grid-cols-2" : ""}`}>
            <div>
              <p className="mb-1 text-xs font-semibold">Original answer</p>
              <div className="max-h-72 overflow-y-auto rounded bg-black/5 p-2 text-xs dark:bg-white/10">
                {f.answer ? <Markdown text={f.answer} citations={[]} /> : "—"}
              </div>
            </div>
            {f.revisedAnswer && (
              <div>
                <p className="mb-1 text-xs font-semibold text-violet-700 dark:text-violet-300">↻ Revised answer</p>
                <div className="max-h-72 overflow-y-auto rounded border border-violet-500/30 bg-violet-500/5 p-2 text-xs">
                  <Markdown text={f.revisedAnswer} citations={[]} />
                </div>
              </div>
            )}
          </div>
          {f.reflection.length > 0 ? (
            <ReflectionCard events={f.reflection.map((e) => ({ ...e, t: 0 }))} live={false} />
          ) : (
            f.rating !== 1 && <p className="text-xs text-black/50 dark:text-white/50">No reflection trace stored{f.diagnosis === "duplicate" ? " (already reviewed earlier)" : ""}.</p>
          )}
          {f.evalExpected && (
            <p className="text-xs">
              🧪 <b>Eval case #{f.evalCaseId}:</b> {f.evalExpected}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

export function FeedbackLog() {
  const { data, error, loading } = useInspect<FeedbackResponse>("feedback");
  const [filter, setFilter] = useState<"all" | "negative" | "positive">("all");
  const rows = (data?.feedback ?? []).filter((f) => (filter === "all" ? true : filter === "positive" ? f.rating === 1 : f.rating !== 1));

  return (
    <div className="space-y-3">
      <Loading error={error} loading={loading} />
      {data && (
        <>
          <div className="grid grid-cols-6 gap-2">
            <Stat label="feedback" value={data.stats.total} />
            <Stat label="👍" value={data.stats.up} />
            <Stat label="👎 / complaints" value={data.stats.down} />
            <Stat label="implicit" value={data.stats.implicit} hint="complaints detected in chat" />
            <Stat label="lessons learned" value={data.stats.lessons} />
            <Stat label="revised answers" value={data.stats.revised} />
          </div>
          {data.diagnoses.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-black/55 dark:text-white/55">Diagnoses:</span>
              {data.diagnoses.map((d) => (
                <Pill key={d.diagnosis} className={DIAG_STYLE[d.diagnosis] ?? "bg-zinc-300"}>
                  {d.diagnosis} × {d.n}
                </Pill>
              ))}
            </div>
          )}
          <div className="flex gap-1 text-xs">
            {(["all", "negative", "positive"] as const).map((k) => (
              <button
                key={k}
                onClick={() => setFilter(k)}
                className={`rounded px-2 py-0.5 ${filter === k ? "bg-black/80 text-white dark:bg-white/80 dark:text-black" : "border border-black/15 dark:border-white/20"}`}
              >
                {k}
              </button>
            ))}
          </div>
          {rows.length === 0 ? (
            <Empty>No feedback yet. Use 👍 / 👎 under an answer.</Empty>
          ) : (
            <ul className="space-y-1.5">
              {rows.map((f) => (
                <Row key={f.id} f={f} />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
