"use client";

import { useState } from "react";
import type { Diagnosis } from "@/lib/trace/events";

export type FeedbackState =
  | { kind: "none" }
  | { kind: "up" }
  | { kind: "sending" }
  | { kind: "reflecting"; trigger: "explicit" | "implicit" }
  | { kind: "reflected"; diagnosis: Diagnosis; summary: string; lesson?: string; revised: boolean }
  | { kind: "note"; text: string }
  | { kind: "failed"; error: string };

const DIAGNOSIS_LABEL: Record<Diagnosis, string> = {
  "retrieval-miss": "missed the right information",
  "stale-data": "used outdated information",
  hallucination: "said something its sources don't support",
  "misread-intent": "misunderstood what you needed",
  "tone-format": "had the right content in an unhelpful form",
  "not-a-failure": "the answer was judged correct",
};

/** 👍 / 👎 + "what was wrong?" box, and the reflection outcome for one answer. */
export function FeedbackBar({
  state,
  onSubmit,
}: {
  state: FeedbackState;
  onSubmit: (rating: 1 | -1, comment?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [comment, setComment] = useState("");

  if (state.kind === "reflecting")
    return (
      <p className="mt-2 animate-pulse text-xs text-black/55 dark:text-white/55">
        🔍 {state.trigger === "implicit" ? "You flagged a problem — the" : "The"} reflection agent is reviewing this answer… (see AI
        Operations)
      </p>
    );
  if (state.kind === "reflected")
    return (
      <div className="mt-2 rounded-md border border-violet-500/30 bg-violet-500/5 p-2 text-xs">
        <p>
          <b>Reviewed by the reflection agent:</b> {DIAGNOSIS_LABEL[state.diagnosis]}.
        </p>
        {state.summary && <p className="mt-0.5 text-black/70 dark:text-white/70">{state.summary}</p>}
        {state.lesson && (
          <p className="mt-0.5">
            📘 <b>Lesson learned:</b> {state.lesson}
          </p>
        )}
        {state.revised && <p className="mt-0.5">↓ A revised answer follows.</p>}
      </div>
    );
  if (state.kind === "up") return <p className="mt-2 text-xs text-black/45 dark:text-white/45">👍 Thanks for the feedback.</p>;
  if (state.kind === "note") return <p className="mt-2 text-xs text-black/55 dark:text-white/55">{state.text}</p>;
  if (state.kind === "failed") return <p className="mt-2 text-xs text-red-600">Feedback failed: {state.error}</p>;

  const busy = state.kind === "sending";
  return (
    <div className="mt-2">
      {!open ? (
        <div className="flex items-center gap-1 text-xs text-black/45 dark:text-white/45">
          <span>Was this helpful?</span>
          <button disabled={busy} onClick={() => onSubmit(1)} className="rounded px-1 hover:bg-black/10 dark:hover:bg-white/10" title="Helpful">
            👍
          </button>
          <button disabled={busy} onClick={() => setOpen(true)} className="rounded px-1 hover:bg-black/10 dark:hover:bg-white/10" title="Not helpful / wrong">
            👎
          </button>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setOpen(false);
            onSubmit(-1, comment.trim() || undefined);
          }}
          className="space-y-1"
        >
          <textarea
            autoFocus
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            rows={2}
            maxLength={2000}
            placeholder="What was wrong or missing? (optional — e.g. “that alert is outdated”, “I needed info for my country”)"
            className="w-full resize-none rounded border border-black/15 bg-transparent px-2 py-1 text-xs outline-none focus:border-violet-500 dark:border-white/20"
          />
          <div className="flex gap-2 text-xs">
            <button type="submit" disabled={busy} className="rounded bg-violet-600 px-2 py-1 font-medium text-white">
              Report & let the AI reflect
            </button>
            <button type="button" onClick={() => setOpen(false)} className="rounded px-2 py-1 hover:bg-black/5 dark:hover:bg-white/10">
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
