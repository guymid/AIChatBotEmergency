"use client";

import { useEffect } from "react";
import type { TimedEvent } from "@/components/ops-panel/OpsPanel";
import { RagStore } from "./RagStore";
import { Lessons } from "./Lessons";
import { FeedbackLog } from "./FeedbackLog";
import { SourcesView } from "./SourcesView";
import { AgentGraph } from "./AgentGraph";
import { Evals } from "./Evals";

export const INSPECT_TABS = [
  { kind: "rag", label: "RAG Store", icon: "🗂️" },
  { kind: "lessons", label: "Lessons", icon: "📘" },
  { kind: "feedback", label: "Feedback", icon: "👍" },
  { kind: "sources", label: "Sources", icon: "📡" },
  { kind: "evals", label: "Evals", icon: "🧪" },
  { kind: "graph", label: "Agent Graph", icon: "🕸️" },
] as const;
export type InspectKind = (typeof INSPECT_TABS)[number]["kind"];

/**
 * Inspect drawer: opens over the chat, leaving the AI Ops panel (and its live
 * trace) visible, so the agent graph can highlight a run as it happens.
 */
export function InspectDrawer({
  kind,
  onChange,
  onClose,
  events,
  question,
}: {
  kind: InspectKind;
  onChange: (k: InspectKind) => void;
  onClose: () => void;
  events: TimedEvent[];
  question?: string;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-y-0 left-0 right-[420px] z-40 flex">
      <div className="absolute inset-0 bg-black/30" onClick={onClose} aria-hidden />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Inspect"
        className="relative ml-auto flex h-full w-full max-w-5xl flex-col border-l border-black/10 bg-white shadow-2xl dark:border-white/10 dark:bg-zinc-950"
      >
        <div className="flex items-center gap-1 border-b border-black/10 px-3 py-2 dark:border-white/10">
          <nav className="flex flex-1 flex-wrap gap-1" role="tablist">
            {INSPECT_TABS.map((t) => (
              <button
                key={t.kind}
                role="tab"
                aria-selected={kind === t.kind}
                onClick={() => onChange(t.kind)}
                className={`rounded-md px-2.5 py-1 text-sm ${
                  kind === t.kind ? "bg-black/80 font-medium text-white dark:bg-white/85 dark:text-black" : "hover:bg-black/5 dark:hover:bg-white/10"
                }`}
              >
                <span aria-hidden>{t.icon}</span> {t.label}
              </button>
            ))}
          </nav>
          <button onClick={onClose} className="rounded px-2 py-1 text-lg leading-none hover:bg-black/5 dark:hover:bg-white/10" aria-label="Close">
            ×
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-4">
          {kind === "rag" && <RagStore />}
          {kind === "lessons" && <Lessons />}
          {kind === "feedback" && <FeedbackLog />}
          {kind === "sources" && <SourcesView />}
          {kind === "evals" && <Evals />}
          {kind === "graph" && <AgentGraph events={events} question={question} />}
        </div>
      </div>
    </div>
  );
}
