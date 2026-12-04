"use client";

import { useState } from "react";
import type { NodeName, TraceEvent } from "@/lib/trace/events";
import type { TimedEvent, TurnTrace } from "./OpsPanel";

type Ev<T extends TraceEvent["type"]> = Extract<TimedEvent, { type: T }>;
const pick = <T extends TraceEvent["type"]>(events: TimedEvent[], type: T) =>
  events.filter((e): e is Ev<T> => e.type === type);

type NodeState = "pending" | "active" | "done" | "error" | "skipped";

const URGENCY_STYLE: Record<string, string> = {
  life_threatening: "bg-red-600 text-white",
  urgent: "bg-amber-500 text-white",
  normal: "bg-zinc-200 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-100",
};

function Pill({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <span className={`inline-block rounded px-1.5 py-0.5 text-[11px] leading-none ${className}`}>{children}</span>;
}

function Card({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="rounded-md border border-black/10 p-2 dark:border-white/10">
      <div className="mb-1 flex items-center justify-between text-xs font-semibold">
        <span>{title}</span>
        {right}
      </div>
      {children}
    </div>
  );
}

/** The agent graph as a pipeline, with each node's state and timing. */
function GraphView({ events, live }: { events: TimedEvent[]; live: boolean }) {
  const route = pick(events, "classification")[0]?.route;
  const starts = new Set(pick(events, "node_start").map((e) => e.node));
  const ends = new Map(pick(events, "node_end").map((e) => [e.node, e]));
  const finished = events.some((e) => e.type === "run_end" || e.type === "error") || !live;

  const stateOf = (n: NodeName): NodeState => {
    const end = ends.get(n);
    if (end) return end.error ? "error" : "done";
    if (starts.has(n)) return finished ? "error" : "active";
    if (route) {
      if (route === "safety" && n !== "classify" && n !== "safety") return "skipped";
      if (route !== "safety" && n === "safety") return "skipped";
      if (route === "direct" && (n === "retrieve" || n === "grade" || n === "research")) return "skipped";
    }
    const g = pick(events, "grade")[0]?.result;
    if (n === "research" && g && !(g.research ? g.research.run : !g.sufficient)) return "skipped";
    return finished ? "skipped" : "pending";
  };

  const box = (n: NodeName) => {
    const s = stateOf(n);
    const style = {
      pending: "border-dashed border-black/20 text-black/40 dark:border-white/20 dark:text-white/40",
      active: "border-blue-500 bg-blue-500/10 text-blue-700 animate-pulse dark:text-blue-300",
      done: "border-green-600/60 bg-green-600/10",
      error: "border-red-500 bg-red-500/10 text-red-700 dark:text-red-300",
      skipped: "border-black/10 text-black/25 line-through dark:border-white/10 dark:text-white/25",
    }[s];
    const ms = ends.get(n)?.ms;
    return (
      <div className={`rounded border px-1.5 py-1 text-center text-[11px] ${style}`}>
        <div className="font-medium">{n}</div>
        <div className="tabular-nums opacity-70">{ms !== undefined ? `${(ms / 1000).toFixed(1)}s` : s === "active" ? "…" : " "}</div>
      </div>
    );
  };
  const arrow = <span className="text-black/30 dark:text-white/30">→</span>;

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        {box("classify")}
        {arrow}
        <div className="flex flex-1 flex-col gap-1">
          <div className="flex items-center gap-1">
            {box("retrieve")}
            {arrow}
            {box("grade")}
            {arrow}
            {box("research")}
            {arrow}
            {box("answer")}
          </div>
          <div className="flex items-center gap-1">
            {box("safety")}
            <span className="text-[10px] text-black/40 dark:text-white/40">life-threatening fast path</span>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Thought → Action → Observation steps of a ReAct loop. */
function ReactSteps({ steps, results, used }: { steps: Ev<"research_step">[]; results: Ev<"tool_result">[]; used?: string[] }) {
  return (
    <ol className="space-y-1.5 text-[11px]">
      {steps.map((s) => {
        const result = results.find((r) => r.step === s.step);
        return (
          <li key={s.step} className="border-l-2 border-black/10 pl-2 dark:border-white/15">
            {s.thought && (
              <p>
                <span className="text-black/45 dark:text-white/45">Thought:</span> {s.thought}
              </p>
            )}
            <p>
              <span className="text-black/45 dark:text-white/45">Action:</span>{" "}
              <code className="font-semibold">{s.action}</code>{" "}
              {s.action !== "finish" && Object.keys(s.args).length > 0 && (
                <code className="text-black/60 dark:text-white/60">{JSON.stringify(s.args)}</code>
              )}
              {s.error && <span className="text-amber-700 dark:text-amber-400"> invalid reply: {s.error}</span>}
            </p>
            {result && (
              <div>
                <span className="text-black/45 dark:text-white/45">Observation:</span>{" "}
                {result.ok ? (
                  <span>
                    {result.findings.length} new result{result.findings.length === 1 ? "" : "s"} ({result.ms} ms)
                    {result.note && <span className="text-black/50 dark:text-white/50"> — {result.note}</span>}
                  </span>
                ) : (
                  <span className="text-red-600 dark:text-red-400">
                    failed: {result.error} ({result.ms} ms)
                  </span>
                )}
                {result.findings.length > 0 && (
                  <ul className="mt-0.5 space-y-0.5">
                    {result.findings.map((f) => (
                      <li key={f.id} className={`flex gap-1 ${used && !used.includes(f.id) ? "opacity-45" : ""}`}>
                        <b className="shrink-0">{f.id}</b>
                        <a href={f.url} target="_blank" rel="noopener noreferrer" className="min-w-0 truncate hover:underline">
                          {f.title}
                        </a>
                        {used?.includes(f.id) && <span className="text-green-700 dark:text-green-400">✓ used</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

const DIAG_STYLE: Record<string, string> = {
  "not-a-failure": "bg-green-600 text-white",
  "tone-format": "bg-sky-600 text-white",
  "misread-intent": "bg-sky-600 text-white",
  "retrieval-miss": "bg-amber-500 text-white",
  "stale-data": "bg-amber-500 text-white",
  hallucination: "bg-red-600 text-white",
};

/** The reflection agent: complaint → diagnosis → ReAct investigation → guarded fixes. */
export function ReflectionCard({ events, live }: { events: TimedEvent[]; live: boolean }) {
  const start = pick(events, "reflection_start")[0];
  if (!start) return null;
  const diag = pick(events, "reflection_diagnosis")[0];
  const fix = pick(events, "reflection_fix")[0]?.fix;
  const end = pick(events, "reflection_end")[0];
  const steps = pick(events, "research_step").filter((e) => e.agent === "reflection");
  const results = pick(events, "tool_result").filter((e) => e.agent === "reflection");
  const done = pick(events, "research_done").find((e) => e.agent === "reflection");
  const running = !end && live;

  return (
    <div className="rounded-md border border-violet-500/40 bg-violet-500/5 p-2">
      <div className="mb-1 flex items-center justify-between text-xs font-semibold">
        <span>🔍 Reflection agent {running && <span className="animate-pulse font-normal">· working…</span>}</span>
        <span className="text-[11px] font-normal text-black/50 dark:text-white/50">
          {start.trigger === "implicit" ? "implicit feedback (detected in chat)" : "👎 feedback"}
          {end && ` · ${(end.ms / 1000).toFixed(1)} s`}
        </span>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-xs">
        <dt className="text-black/50 dark:text-white/50">question</dt>
        <dd className="italic">{start.question}</dd>
        <dt className="text-black/50 dark:text-white/50">complaint</dt>
        <dd>{start.complaint || "— (no comment given)"}</dd>
        {diag && (
          <>
            <dt className="text-black/50 dark:text-white/50">diagnosis</dt>
            <dd>
              <Pill className={DIAG_STYLE[diag.diagnosis] ?? ""}>{diag.diagnosis}</Pill>{" "}
              <span className="text-black/70 dark:text-white/70">{diag.explanation}</span>
            </dd>
            {diag.researchGoal && (
              <>
                <dt className="text-black/50 dark:text-white/50">investigate</dt>
                <dd>{diag.researchGoal}</dd>
              </>
            )}
          </>
        )}
      </dl>
      {diag?.parseError && <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">diagnosis unparseable: {diag.parseError}</p>}
      {(steps.length > 0 || done) && (
        <div className="mt-1.5">
          <p className="mb-0.5 text-[11px] font-semibold">Investigation (ReAct)</p>
          <ReactSteps steps={steps} results={results} used={done?.used} />
        </div>
      )}
      {fix && (
        <div className="mt-1.5 space-y-0.5 border-t border-violet-500/20 pt-1.5 text-[11px]">
          <p className="font-semibold">
            Fix {fix.verified ? <span className="text-green-700 dark:text-green-400">✓ verified against trusted sources</span> : <span className="text-black/50 dark:text-white/50">· not verified</span>}
          </p>
          {fix.correctedSummary && <p>{fix.correctedSummary}</p>}
          {fix.ingested && (
            <p>
              ➕ ingested {fix.ingested.documents} doc{fix.ingested.documents === 1 ? "" : "s"} (+{fix.ingested.chunksAdded} chunks, origin “reflection-fix”)
            </p>
          )}
          {fix.superseded.map((x) => (
            <p key={x.chunkId}>⊘ superseded chunk #{x.chunkId} “{x.title}”</p>
          ))}
          {fix.supersedeRejected.map((x) => (
            <p key={x.chunkId} className="text-black/50 dark:text-white/50">
              🛡 kept chunk #{x.chunkId}: {x.reason}
            </p>
          ))}
          {fix.lesson ? (
            <p>
              📘 lesson #{fix.lesson.id}: {fix.lesson.rule} <span className="text-black/45 dark:text-white/45">(when: {fix.lesson.trigger})</span>
            </p>
          ) : (
            fix.lessonNote && <p className="text-black/50 dark:text-white/50">📘 {fix.lessonNote}</p>
          )}
          {fix.evalCase && <p>🧪 regression eval case #{fix.evalCase.id} added</p>}
        </div>
      )}
      {end?.status === "failed" && <p className="mt-1 text-xs text-red-600">reflection failed: {end.error}</p>}
    </div>
  );
}

function fmtDate(iso: string | null) {
  if (!iso) return "";
  const d = new Date(iso);
  return isNaN(+d) ? iso : d.toISOString().slice(0, 16).replace("T", " ");
}

export function RunTrace({ turn, live, langsmith = false }: { turn: TurnTrace; live: boolean; langsmith?: boolean }) {
  const [showRaw, setShowRaw] = useState(false);
  const ev = turn.events;
  const runId = pick(ev, "run_start")[0]?.runId;
  const cls = pick(ev, "classification")[0];
  const retr = pick(ev, "retrieval")[0];
  const grade = pick(ev, "grade")[0];
  const cites = pick(ev, "citations")[0];
  const providers = pick(ev, "provider");
  const llmEnds = pick(ev, "llm_end");
  const end = pick(ev, "run_end")[0];
  const errors = pick(ev, "error");
  const rSteps = pick(ev, "research_step").filter((e) => e.agent === "research");
  const rResults = pick(ev, "tool_result").filter((e) => e.agent === "research");
  const rDone = pick(ev, "research_done").find((e) => e.agent === "research");
  const lessons = pick(ev, "lessons_applied")[0];
  const hasGraph = ev.some((e) => e.type === "node_start");
  const ingest = pick(ev, "ingest")[0];
  const guards = pick(ev, "guard");
  const notices = pick(ev, "notice");
  const area = pick(ev, "area")[0];

  const kept = new Set(grade?.result.relevantChunkIds ?? []);
  const citedBy = new Map((cites?.used ?? []).map((c) => [c.chunkId, c.n]));
  const totalIn = llmEnds.reduce((s, e) => s + (e.inputTokens ?? 0), 0);
  const totalOut = llmEnds.reduce((s, e) => s + (e.outputTokens ?? 0), 0);

  return (
    <div className="space-y-2">
      <div className="flex items-baseline gap-2">
        <p className="min-w-0 flex-1 truncate text-black/60 dark:text-white/60" title={turn.question}>
          “{turn.question}”
        </p>
        {turn.demo && (
          <span
            className="shrink-0 rounded bg-violet-500/15 px-1.5 py-0.5 text-[11px] font-medium text-violet-800 dark:text-violet-200"
            title={`Recorded ${new Date(turn.demo.recordedAt).toLocaleString()}; replayed in the browser, no models are called`}
          >
            ▶ demo replay
          </span>
        )}
        {langsmith && runId && hasGraph && !live && !turn.demo && (
          <a
            href={`/api/langsmith/run/${runId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="shrink-0 text-[11px] text-blue-700 hover:underline dark:text-blue-300"
            title="Open this run's full trace (every node, prompt and model call) in LangSmith"
          >
            View in LangSmith ↗
          </a>
        )}
      </div>

      <ReflectionCard events={ev} live={live} />

      {hasGraph && (
        <>
          {pick(ev, "regen_start").length > 0 && (
            <p className="pt-1 text-xs font-semibold">↻ Revised answer (graph re-run with the fix and lesson in place)</p>
          )}
          <GraphView events={ev} live={live} />
        </>
      )}

      {area && (
        <p className="text-xs text-black/60 dark:text-white/60" title="The visitor's general area, used for location-less questions, live alerts and the emergency number">
          📍 {area.label ? (
            <>
              {area.label} <span className="text-black/45 dark:text-white/45">({area.source === "user" ? "chosen" : area.source === "proxy" ? "from proxy" : "from IP"})</span>
              {area.emergency && <> · emergency {area.emergency}</>}
            </>
          ) : (
            <span className="text-black/45 dark:text-white/45">no area used</span>
          )}
        </p>
      )}
      {end && (
        <p className="text-xs text-black/50 dark:text-white/50">
          {(end.totalMs / 1000).toFixed(1)} s total · {llmEnds.length} model call{llmEnds.length === 1 ? "" : "s"} · {totalIn} in /{" "}
          {totalOut} out tokens
        </p>
      )}
      {errors.map((e, i) => (
        <p key={i} className="rounded bg-red-500/10 p-1.5 text-xs text-red-700 dark:text-red-300">
          {e.message}
        </p>
      ))}
      {notices.map((e, i) => (
        <p key={`n${i}`} className="rounded bg-amber-500/10 p-1.5 text-xs text-amber-800 dark:text-amber-200">
          {e.message}
        </p>
      ))}

      {guards.length > 0 && (
        <Card
          title="🛡 Injection guard"
          right={
            <span className="text-[11px] font-normal text-black/50 dark:text-white/50">
              {guards.reduce((n, g) => n + g.removed.length, 0)} removed
            </span>
          }
        >
          <p className="mb-1 text-[11px] text-black/50 dark:text-white/50">
            Instruction-like text in fetched content was stripped before any model saw it.
          </p>
          <ul className="space-y-1 text-[11px]">
            {guards.map((g, i) => (
              <li key={i}>
                <a href={g.url} target="_blank" rel="noopener noreferrer" className="font-medium hover:underline">
                  {g.title}
                </a>{" "}
                <span className="text-black/45 dark:text-white/45">({g.where})</span>
                {g.removed.map((r, j) => (
                  <p key={j} className="ml-2 truncate text-black/60 dark:text-white/60" title={r.excerpt}>
                    ✂ <span className="font-mono">{r.pattern}</span>: “{r.excerpt}”
                  </p>
                ))}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {cls && (
        <Card
          title="① Classify"
          right={
            <Pill className={URGENCY_STYLE[cls.result.urgency]}>
              {cls.result.urgency.replace("_", "-")}
            </Pill>
          }
        >
          <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-xs">
            <dt className="text-black/50 dark:text-white/50">intent</dt>
            <dd>{cls.result.intent}</dd>
            <dt className="text-black/50 dark:text-white/50">hazard</dt>
            <dd>{cls.result.hazard ?? "—"}</dd>
            <dt className="text-black/50 dark:text-white/50">location</dt>
            <dd>{cls.result.location ?? "—"}</dd>
            <dt className="text-black/50 dark:text-white/50">live data</dt>
            <dd>{cls.result.needsLiveData ? "needed" : "not needed"}</dd>
            <dt className="text-black/50 dark:text-white/50">route</dt>
            <dd>
              <b>{cls.route}</b>
              {cls.route === "safety" && " → fixed emergency message first"}
              {cls.route === "direct" && " → no retrieval needed"}
            </dd>
            {cls.route === "rag" && (
              <>
                <dt className="text-black/50 dark:text-white/50">query</dt>
                <dd className="italic">{cls.result.searchQuery}</dd>
              </>
            )}
          </dl>
          {cls.result.safetyOverride && (
            <p className="mt-1 text-xs text-red-700 dark:text-red-300">⚠ {cls.result.safetyOverride}</p>
          )}
          {cls.result.parseError && (
            <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">model output unparseable, defaults used: {cls.result.parseError}</p>
          )}
        </Card>
      )}

      {retr && (
        <Card
          title="② Retrieve (hybrid)"
          right={<span className="text-[11px] font-normal text-black/50 dark:text-white/50">{retr.ms} ms</span>}
        >
          <p className="mb-1 text-[11px] text-black/50 dark:text-white/50">
            vector: {retr.vectorCandidates} candidates ({retr.embedModel ?? "off"}) · keyword: {retr.ftsCandidates} · fused with RRF
          </p>
          {retr.note && <p className="mb-1 text-[11px] text-amber-700 dark:text-amber-400">{retr.note}</p>}
          <table className="w-full text-[11px]">
            <thead className="text-left text-black/50 dark:text-white/50">
              <tr>
                <th className="font-normal">#</th>
                <th className="font-normal">source</th>
                <th className="text-right font-normal" title="cosine similarity (vector rank)">vec</th>
                <th className="text-right font-normal" title="BM25 rank">kw</th>
                <th className="text-right font-normal" title="reciprocal rank fusion score">rrf</th>
                <th className="text-center font-normal" title="kept by grader / cited">use</th>
              </tr>
            </thead>
            <tbody>
              {retr.hits.map((h, i) => {
                const isKept = !grade || kept.has(h.chunkId);
                return (
                  <tr key={h.chunkId} className={`align-top ${isKept ? "" : "opacity-45"}`}>
                    <td className="pr-1 tabular-nums">{i + 1}</td>
                    <td className="max-w-0 pr-1">
                      <a href={h.url} target="_blank" rel="noopener noreferrer" className="block truncate hover:underline" title={h.snippet}>
                        {h.title}
                      </a>
                      <span className="text-black/45 dark:text-white/45">
                        {h.source}
                        {h.expiresAt ? ` · live ${fmtDate(h.publishedAt)}` : " · guide"}
                      </span>
                    </td>
                    <td className="text-right tabular-nums">
                      {h.vectorScore !== undefined ? (
                        <>
                          {h.vectorScore.toFixed(2)}
                          <span className="text-black/40 dark:text-white/40"> #{h.vectorRank}</span>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="text-right tabular-nums">{h.ftsRank ? `#${h.ftsRank}` : "—"}</td>
                    <td className="text-right tabular-nums">{h.rrf.toFixed(3)}</td>
                    <td className="text-center">
                      {citedBy.has(h.chunkId) ? (
                        <span className="font-semibold text-blue-700 dark:text-blue-300">[{citedBy.get(h.chunkId)}]</span>
                      ) : grade ? (
                        isKept ? (
                          "✓"
                        ) : (
                          "✗"
                        )
                      ) : (
                        ""
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!retr.hits.length && <p className="text-xs text-black/50">no matching passages</p>}
        </Card>
      )}

      {lessons && (lessons.lessons.length > 0 || (lessons.rejected?.length ?? 0) > 0) && (
        <Card title="📘 Lessons applied" right={<span className="text-[11px] font-normal text-black/50 dark:text-white/50">from past reflections</span>}>
          <ul className="space-y-1 text-[11px]">
            {lessons.lessons.map((l) => (
              <li key={l.id}>
                <b>#{l.id}</b> <span className="text-black/45 dark:text-white/45">(similarity {l.score.toFixed(2)})</span> {l.rule}
                <div className="text-black/45 dark:text-white/45">when: {l.trigger}</div>
              </li>
            ))}
            {lessons.lessons.length === 0 && <li className="text-black/50 dark:text-white/50">None applied.</li>}
          </ul>
          {lessons.rejected && lessons.rejected.length > 0 && (
            <p className="mt-1 text-[11px] text-black/45 dark:text-white/45" title={lessons.rejected.map((l) => `#${l.id}: ${l.trigger}`).join("\n")}>
              Similar by text but judged not to apply by the grader: {lessons.rejected.map((l) => `#${l.id} (${l.score.toFixed(2)})`).join(", ")}
            </p>
          )}
        </Card>
      )}

      {grade && (
        <Card
          title="③ Grade"
          right={
            <Pill className={grade.result.sufficient ? "bg-green-600 text-white" : "bg-amber-500 text-white"}>
              {grade.result.gap === "minor" ? "sufficient · minor gap" : grade.result.gap === "live" ? "needs live data" : grade.result.sufficient ? "sufficient" : "insufficient"}
            </Pill>
          }
        >
          <p className="text-xs">
            kept <b>{grade.kept}</b> of {grade.total} passages. <span className="text-black/70 dark:text-white/70">{grade.result.reasoning}</span>
          </p>
          {grade.result.research ? (
            <p className="mt-1 text-[11px] text-black/50 dark:text-white/50">
              {grade.result.research.run ? "→ research agent checks live sources: " : "→ no research: "}
              {grade.result.research.reason}
            </p>
          ) : (
            !grade.result.sufficient && (
              <p className="mt-1 text-[11px] text-black/50 dark:text-white/50">Not enough in the knowledge base → the research agent checks live sources.</p>
            )
          )}
          {grade.result.parseError && (
            <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">grader output unparseable: {grade.result.parseError}</p>
          )}
        </Card>
      )}

      {(rSteps.length > 0 || rDone) && (
        <Card
          title="④ Research agent (ReAct)"
          right={
            rDone && (
              <span className="text-[11px] font-normal text-black/50 dark:text-white/50">
                {rDone.steps} tool call{rDone.steps === 1 ? "" : "s"} · {rDone.findings} findings · used {rDone.used.length}
              </span>
            )
          }
        >
          <ReactSteps steps={rSteps} results={rResults} used={rDone?.used} />
          {rDone?.summary && <p className="mt-1.5 text-xs italic">{rDone.summary}</p>}
        </Card>
      )}

      {ingest && (
        <Card
          title="Knowledge base extended"
          right={
            <Pill className={ingest.error ? "bg-red-600 text-white" : "bg-green-600 text-white"}>
              {ingest.error ? "failed" : `+${ingest.chunksAdded} chunks`}
            </Pill>
          }
        >
          {ingest.error ? (
            <p className="text-xs text-red-600">{ingest.error}</p>
          ) : (
            <p className="text-xs">
              Auto-ingested {ingest.documents} new/updated document{ingest.documents === 1 ? "" : "s"}
              {ingest.unchanged > 0 && ` (${ingest.unchanged} already current)`}, embedded {ingest.embedded} chunk
              {ingest.embedded === 1 ? "" : "s"} with {ingest.embedModel ?? "—"} in {ingest.ms} ms.{" "}
              <span className="text-black/55 dark:text-white/55">
                Origin “auto-research”, with expiry, so the next similar question is answered from the knowledge base.
              </span>
            </p>
          )}
        </Card>
      )}

      {cites && (
        <Card title={`${rSteps.length || rDone ? "⑤" : "④"} Answer · citations`}>
          <p className="text-xs">
            cited {cites.used.length} of {cites.considered} sources given to the model
            {cites.used.length === 0 && cites.considered > 0 && <span className="text-amber-700 dark:text-amber-400"> — answer has no citations</span>}
          </p>
        </Card>
      )}

      {providers.length > 0 && (
        <Card title="Model calls">
          <ul className="space-y-1 text-[11px]">
            {providers.map((p, i) => {
              const done = llmEnds.find((e) => e.purpose === p.purpose && e.provider === p.provider && e.t >= p.t);
              return (
                <li key={i} className="flex flex-wrap gap-x-1.5">
                  <b className="w-24 shrink-0">{p.purpose}</b>
                  <span>{p.provider === "local" ? "🖥️" : "☁️"}</span>
                  <code className="min-w-0 truncate">{p.model}</code>
                  {done ? (
                    <span className="ml-auto tabular-nums text-black/55 dark:text-white/55">
                      {(done.latencyMs / 1000).toFixed(1)}s · {done.inputTokens ?? "?"}→{done.outputTokens ?? "?"}
                    </span>
                  ) : (
                    <span className="ml-auto text-black/40">{live ? "…" : "failed"}</span>
                  )}
                  {p.fallbackReason && (
                    <span className="basis-full pl-24 text-amber-700 dark:text-amber-400">fallback: {p.fallbackReason}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      <button onClick={() => setShowRaw((v) => !v)} className="text-[11px] text-black/50 hover:underline dark:text-white/50">
        {showRaw ? "hide" : "show"} raw event timeline ({ev.length})
      </button>
      {showRaw && (
        <ol className="max-h-64 space-y-0.5 overflow-y-auto font-mono text-[10px]">
          {ev.map((e, i) => {
            const { t, ...rest } = e;
            return (
              <li key={i} className="flex gap-2">
                <span className="w-12 shrink-0 text-right tabular-nums text-black/40 dark:text-white/40">{t}ms</span>
                <span className="min-w-0 truncate" title={JSON.stringify(rest)}>
                  <b>{e.type}</b> {JSON.stringify(rest).slice(0, 140)}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
