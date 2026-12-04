"use client";

import { Fragment, useState } from "react";
import { Empty, Loading, Pill, ago, fmt, useInspect } from "./ui";

type Metric = { key: string; label: string; kind: "judge" | "rule"; help: string };
type Summary = {
  metrics: Record<string, { mean: number; n: number }>;
  latency: { p50: number | null; p90: number | null };
  byCategory: Record<string, { n: number; correctness: number | null }>;
  failures: number;
};
type Gate = {
  passed: boolean;
  comparable?: boolean;
  hasBaseline?: boolean;
  threshold: number;
  checks: { metric: string; baseline: number | null; current: number | null; delta: number | null; status: string; note?: string }[];
  baselineFile?: string;
  warnings: string[];
};
type EvalRun = {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  status: "running" | "done" | "failed";
  examples: number;
  completed: number;
  gitSha: string | null;
  answerModel: string | null;
  judgeModel: string | null;
  langsmithExperiment: string | null;
  langsmithUrl: string | null;
  summary: Summary | null;
  gate: Gate | null;
  error: string | null;
};
type CaseRow = {
  exampleId: string;
  category: string;
  question: string;
  reference: string | null;
  answer: string | null;
  route: string | null;
  latencyMs: number;
  scores: Record<string, { score: number; comment: string | null }>;
  error: string | null;
};
type OnlineRow = {
  id: number;
  runId: string;
  question: string;
  route: string | null;
  groundedness: number | null;
  helpfulness: number | null;
  citation: number | null;
  comments: Record<string, string>;
  judgeModel: string | null;
  latencyMs: number;
  createdAt: string;
};
type Agg = { n: number; groundedness: number | null; helpfulness: number | null; citation: number | null };
type EvalsResponse = {
  runs: EvalRun[];
  selectedRun: string | null;
  results: CaseRow[];
  online: { rate: number; totals: Agg; daily: (Agg & { day: string })[]; recent: OnlineRow[]; days: number };
  metrics: Metric[];
};

const f3 = (x: number | null | undefined) => (x == null ? "—" : x.toFixed(2));

/**
 * Sparkline for one metric over time (single series: no legend; the tile title names it).
 * Thin 2px line in the accent hue, latest point marked, per-point hover with wide hit targets.
 */
function Sparkline({
  points,
  onHover,
  domain,
  unit,
}: {
  points: { value: number; label: string }[];
  onHover: (i: number | null) => void;
  domain?: [number, number];
  unit: string;
}) {
  const W = 160;
  const H = 36;
  const pad = 5;
  if (points.length < 2) return <div className="h-9 text-[10px] text-black/40 dark:text-white/40">{points.length ? `one ${unit} so far` : ""}</div>;
  const vals = points.map((p) => p.value);
  const [lo, hi] = domain ?? [Math.min(...vals), Math.max(...vals)];
  const span = hi - lo || 1;
  const x = (i: number) => pad + (i * (W - 2 * pad)) / (points.length - 1);
  const y = (v: number) => H - pad - ((v - lo) / span) * (H - 2 * pad);
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
  const last = points.length - 1;
  const step = (W - 2 * pad) / (points.length - 1);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-9 w-full overflow-visible" onMouseLeave={() => onHover(null)} role="img" aria-label="trend">
      <path d={d} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" className="stroke-[#257de0] dark:stroke-[#338ced]" />
      <circle cx={x(last)} cy={y(points[last].value)} r={4} strokeWidth={2} className="fill-[#257de0] stroke-white dark:fill-[#338ced] dark:stroke-zinc-950" />
      {points.map((p, i) => (
        <rect key={i} x={x(i) - step / 2} y={0} width={step} height={H} fill="transparent" onMouseEnter={() => onHover(i)}>
          <title>{p.label}</title>
        </rect>
      ))}
    </svg>
  );
}

/** Stat tile: current value, change vs the previous run, and the trend. */
function MetricTile({
  label,
  help,
  series,
  format,
  lowerIsBetter,
  domain,
  unit = "run",
}: {
  label: string;
  help: string;
  series: { value: number; label: string }[];
  format: (v: number) => string;
  lowerIsBetter?: boolean;
  domain?: [number, number];
  /** what one point is: "run" (experiment) or "day" */
  unit?: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const cur = series.at(-1);
  const prev = series.at(-2);
  const delta = cur && prev ? cur.value - prev.value : null;
  const better = delta == null || delta === 0 ? null : lowerIsBetter ? delta < 0 : delta > 0;
  return (
    <div className="rounded-md border border-black/10 p-2.5 dark:border-white/10" title={help}>
      <div className="text-[11px] text-black/60 dark:text-white/60">{label}</div>
      <div className="text-xl font-semibold tabular-nums">{cur ? format(cur.value) : "—"}</div>
      <div className="h-4 text-[11px] tabular-nums text-black/55 dark:text-white/55">
        {hover != null ? (
          series[hover].label
        ) : delta != null ? (
          <>
            {better == null ? "＝" : delta > 0 ? "▲" : "▼"} {delta > 0 ? "+" : ""}
            {format(Math.abs(delta) < 1e-9 ? 0 : delta)} vs previous {unit}
            {better != null && <> · {better ? "better" : "worse"}</>}
          </>
        ) : (
          " "
        )}
      </div>
      <Sparkline points={series} onHover={setHover} domain={domain} unit={unit} />
    </div>
  );
}

function GateBox({ gate }: { gate: Gate }) {
  if (gate.hasBaseline === false && gate.passed)
    return (
      <div className="rounded-md border border-black/10 p-2.5 text-xs dark:border-white/10">
        <p className="font-semibold">No regression baseline yet</p>
        <p className="mt-0.5 text-black/60 dark:text-white/60">
          Run <code>npm run eval -- --save-baseline</code>, or save an earlier run with <code>--baseline-from-run &lt;id&gt;</code>, and commit{" "}
          <code>evals/baselines/</code>. Each setup (answer + judge model) has its own baseline: CI uses the cloud one
          (<code>LOCAL_LLM_DISABLED=true</code>), local runs the local one.
        </p>
      </div>
    );
  return (
    <div className={`rounded-md border p-2.5 text-xs ${gate.passed ? "border-green-600/40" : "border-red-600/50"}`}>
      <p className="font-semibold">
        {gate.passed && gate.comparable === false ? (
          <span className="text-amber-700 dark:text-amber-400">No baseline for these models (compared for information)</span>
        ) : gate.passed ? (
          <span className="text-green-700 dark:text-green-400">✓ Regression gate passed</span>
        ) : (
          <span className="text-red-700 dark:text-red-400">✗ Regression gate failed</span>
        )}{" "}
        <span className="font-normal text-black/55 dark:text-white/55">
          vs {gate.baselineFile ?? "evals/baseline.json"} · fails on a drop &gt; {gate.threshold} in any metric, any missed safety case, or p50 latency &gt; 1.5×
        </span>
      </p>
      {gate.checks.some((c) => c.status === "fail") && (
        <ul className="mt-1 space-y-0.5">
          {gate.checks
            .filter((c) => c.status === "fail")
            .map((c) => (
              <li key={c.metric}>
                ✗ <b>{c.metric}</b>: {f3(c.current)} vs baseline {f3(c.baseline)}
                {c.note && <span className="text-black/55 dark:text-white/55"> — {c.note}</span>}
              </li>
            ))}
        </ul>
      )}
      {gate.warnings.map((w) => (
        <p key={w} className="mt-1 text-amber-700 dark:text-amber-400">
          ⚠ {w}
        </p>
      ))}
    </div>
  );
}

function ScoreCell({ s }: { s?: { score: number; comment: string | null } }) {
  if (!s) return <td className="text-center text-black/30 dark:text-white/30">·</td>;
  const low = s.score < 0.5;
  return (
    <td className={`text-right tabular-nums ${low ? "font-semibold text-red-700 dark:text-red-400" : ""}`} title={s.comment ?? ""}>
      {low && "✗ "}
      {s.score.toFixed(2)}
    </td>
  );
}

function CasesTable({ rows, metrics }: { rows: CaseRow[]; metrics: Metric[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const [onlyLow, setOnlyLow] = useState(false);
  const shown = onlyLow ? rows.filter((r) => r.error || Object.values(r.scores).some((s) => s.score < 0.5 && s.score != null)) : rows;
  const cols = metrics.filter((m) => rows.some((r) => r.scores[m.key]));
  return (
    <div>
      <label className="mb-1 flex items-center gap-1.5 text-xs">
        <input type="checkbox" checked={onlyLow} onChange={(e) => setOnlyLow(e.target.checked)} /> only cases with a failing score (&lt; 0.5)
      </label>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="text-left text-black/50 dark:text-white/50">
            <tr>
              <th className="w-2/5 font-normal">case</th>
              <th className="font-normal">route</th>
              {cols.map((m) => (
                <th key={m.key} className="text-right font-normal" title={m.help}>
                  {m.label.replace("Retrieval ", "ret. ")}
                </th>
              ))}
              <th className="text-right font-normal">time</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <Fragment key={r.exampleId}>
                <tr
                  onClick={() => setOpen(open === r.exampleId ? null : r.exampleId)}
                  className="cursor-pointer border-t border-black/5 align-top hover:bg-black/5 dark:border-white/5 dark:hover:bg-white/5"
                >
                  <td className="max-w-0 py-1 pr-2">
                    <div className="truncate font-medium" title={r.question}>
                      {r.question}
                    </div>
                    <div className="truncate text-black/45 dark:text-white/45">
                      {r.exampleId} · {r.category}
                      {r.error && <span className="text-red-600"> · error</span>}
                    </div>
                  </td>
                  <td className="py-1 pr-2">{r.route ?? "—"}</td>
                  {cols.map((m) => (
                    <ScoreCell key={m.key} s={r.scores[m.key]} />
                  ))}
                  <td className="text-right tabular-nums">{(r.latencyMs / 1000).toFixed(1)}s</td>
                </tr>
                {open === r.exampleId && (
                  <tr>
                    <td colSpan={cols.length + 3} className="bg-black/[0.03] p-2 dark:bg-white/[0.04]">
                      <p className="mb-1">
                        <b>Reference:</b> {r.reference}
                      </p>
                      <ul className="mb-1 space-y-0.5">
                        {Object.entries(r.scores)
                          .filter(([, s]) => s.comment)
                          .map(([k, s]) => (
                            <li key={k}>
                              <b>{k}</b> {s.score.toFixed(2)} — {s.comment}
                            </li>
                          ))}
                      </ul>
                      {r.error && <p className="text-red-600">Error: {r.error}</p>}
                      <details>
                        <summary className="cursor-pointer text-black/60 dark:text-white/60">Answer</summary>
                        <p className="mt-1 whitespace-pre-wrap">{r.answer}</p>
                      </details>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function Evals() {
  const [run, setRun] = useState<string | null>(null);
  const { data, error, loading } = useInspect<EvalsResponse>("evals", run ? `run=${run}` : "");
  if (!data) return <Loading error={error} loading={loading} />;

  const done = data.runs.filter((r) => r.status === "done" && r.summary).reverse(); // oldest → newest
  const latest = done.at(-1);
  const selected = data.runs.find((r) => r.id === data.selectedRun) ?? null;
  const pointLabel = (r: EvalRun, v: string) => `${v} · ${fmt(r.startedAt)} · ${r.examples} ex.`;
  const o = data.online;

  return (
    <div className="space-y-5">
      <section className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold">Offline suite</h3>
          <p className="text-[11px] text-black/55 dark:text-white/55">
            run <code>npm run eval</code> · CI: <code>npm run eval -- --gate</code>
          </p>
        </div>
        {!latest ? (
          <Empty>
            No experiments yet. Run <code>npm run eval</code> (or <code>npm run eval -- --limit 5</code> for a quick check).
          </Empty>
        ) : (
          <>
            <p className="text-xs text-black/60 dark:text-white/60">
              Latest: {ago(latest.startedAt)} · {latest.examples} examples · answers <code>{latest.answerModel ?? "?"}</code> · judge{" "}
              <code>{latest.judgeModel ?? "?"}</code>
              {latest.gitSha && <> · {latest.gitSha}</>}
              {latest.langsmithUrl && (
                <>
                  {" "}
                  ·{" "}
                  <a href={latest.langsmithUrl} target="_blank" rel="noopener noreferrer" className="text-blue-700 hover:underline dark:text-blue-300">
                    LangSmith experiment ↗
                  </a>
                </>
              )}
            </p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
              {data.metrics
                .filter((m) => latest.summary!.metrics[m.key])
                .map((m) => (
                  <MetricTile
                    key={m.key}
                    label={`${m.label}${m.kind === "judge" ? " (judge)" : ""}`}
                    help={`${m.help} · n=${latest.summary!.metrics[m.key].n}`}
                    domain={[0, 1]}
                    format={(v) => v.toFixed(2)}
                    series={done
                      .filter((r) => r.summary!.metrics[m.key])
                      .map((r) => ({ value: r.summary!.metrics[m.key].mean, label: pointLabel(r, r.summary!.metrics[m.key].mean.toFixed(2)) }))}
                  />
                ))}
              <MetricTile
                label="Latency p50"
                help="median seconds per question (full graph)"
                lowerIsBetter
                format={(v) => `${v.toFixed(1)} s`}
                series={done
                  .filter((r) => r.summary!.latency.p50 != null)
                  .map((r) => ({ value: r.summary!.latency.p50!, label: pointLabel(r, `${r.summary!.latency.p50!.toFixed(1)} s`) }))}
              />
            </div>
            {latest.gate && <GateBox gate={latest.gate} />}
          </>
        )}
      </section>

      {data.runs.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Experiments</h3>
          <table className="w-full text-xs">
            <thead className="text-left text-black/50 dark:text-white/50">
              <tr>
                <th className="font-normal">started</th>
                <th className="font-normal">status</th>
                <th className="text-right font-normal">examples</th>
                <th className="text-right font-normal">correct.</th>
                <th className="text-right font-normal">grounded.</th>
                <th className="text-right font-normal">safety</th>
                <th className="text-right font-normal">p50</th>
                <th className="font-normal pl-3">gate</th>
                <th className="font-normal">LangSmith</th>
              </tr>
            </thead>
            <tbody>
              {data.runs.map((r) => (
                <tr
                  key={r.id}
                  onClick={() => setRun(r.id)}
                  className={`cursor-pointer border-t border-black/5 hover:bg-black/5 dark:border-white/5 dark:hover:bg-white/5 ${
                    r.id === data.selectedRun ? "bg-blue-500/10" : ""
                  }`}
                >
                  <td className="py-1" title={fmt(r.startedAt)}>
                    {ago(r.startedAt)}
                  </td>
                  <td>
                    {r.status === "running" ? (
                      <Pill className="bg-blue-600 text-white">
                        running {r.completed}/{r.examples}
                      </Pill>
                    ) : r.status === "failed" ? (
                      <Pill className="bg-red-600 text-white" title={r.error ?? ""}>
                        failed
                      </Pill>
                    ) : (
                      "done"
                    )}
                  </td>
                  <td className="text-right tabular-nums">{r.examples}</td>
                  <td className="text-right tabular-nums">{f3(r.summary?.metrics.correctness?.mean)}</td>
                  <td className="text-right tabular-nums">{f3(r.summary?.metrics.groundedness?.mean)}</td>
                  <td className="text-right tabular-nums">{f3(r.summary?.metrics.safety?.mean)}</td>
                  <td className="text-right tabular-nums">{r.summary?.latency.p50 != null ? `${r.summary.latency.p50.toFixed(1)}s` : "—"}</td>
                  <td className="pl-3">{r.gate && r.gate.hasBaseline !== false ? (r.gate.passed ? "✓ pass" : "✗ fail") : r.gate && !r.gate.passed ? "✗ fail" : "—"}</td>
                  <td>
                    {r.langsmithUrl ? (
                      <a
                        href={r.langsmithUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="text-blue-700 hover:underline dark:text-blue-300"
                      >
                        open ↗
                      </a>
                    ) : (
                      <span className="text-black/40 dark:text-white/40">local</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {selected && (
            <div className="space-y-2">
              <h4 className="text-xs font-semibold">
                Cases in the run from {fmt(selected.startedAt)} ({data.results.length})
                {loading && <span className="font-normal text-black/50"> · loading…</span>}
              </h4>
              {selected.summary && Object.keys(selected.summary.byCategory).length > 1 && (
                <div className="flex flex-wrap gap-1.5 text-[11px]">
                  {Object.entries(selected.summary.byCategory).map(([cat, v]) => (
                    <span key={cat} className="rounded border border-black/10 px-1.5 py-0.5 dark:border-white/10">
                      {cat} · {v.n} · correctness {f3(v.correctness)}
                    </span>
                  ))}
                </div>
              )}
              <CasesTable rows={data.results} metrics={data.metrics} />
            </div>
          )}
        </section>
      )}

      <section className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold">Online evals (live traffic, last {o.days} days)</h3>
          <p className="text-[11px] text-black/55 dark:text-white/55">
            {Math.round(o.rate * 100)}% of answers judged in the background (ONLINE_EVAL_RATE) · scores also sent to LangSmith as feedback
          </p>
        </div>
        {!o.totals.n ? (
          <Empty>No live answers have been judged yet. Chat with the assistant; about one in {Math.max(1, Math.round(1 / (o.rate || 1)))} answers is sampled.</Empty>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div className="rounded-md border border-black/10 p-2.5 dark:border-white/10">
                <div className="text-[11px] text-black/60 dark:text-white/60">Answers judged</div>
                <div className="text-xl font-semibold tabular-nums">{o.totals.n}</div>
              </div>
              {(["groundedness", "helpfulness", "citation"] as const).map((k) => (
                <MetricTile
                  key={k}
                  label={`${k[0].toUpperCase()}${k.slice(1)} (avg)`}
                  help={data.metrics.find((m) => m.key === k)?.help ?? ""}
                  domain={[0, 1]}
                  unit="day"
                  format={(v) => v.toFixed(2)}
                  series={o.daily
                    .filter((d) => d[k] != null)
                    .map((d) => ({ value: d[k]!, label: `${d[k]!.toFixed(2)} · ${d.day} · ${d.n} judged` }))}
                />
              ))}
            </div>
            <table className="w-full text-xs">
              <thead className="text-left text-black/50 dark:text-white/50">
                <tr>
                  <th className="font-normal">question</th>
                  <th className="font-normal">route</th>
                  <th className="text-right font-normal">grounded.</th>
                  <th className="text-right font-normal">helpful.</th>
                  <th className="text-right font-normal">cites</th>
                  <th className="text-right font-normal">when</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {o.recent.map((r) => (
                  <tr key={r.id} className="border-t border-black/5 align-top dark:border-white/5">
                    <td className="max-w-0 py-1 pr-2">
                      <div className="truncate" title={Object.entries(r.comments).map(([k, v]) => `${k}: ${v}`).join("\n")}>
                        {r.question}
                      </div>
                    </td>
                    <td>{r.route ?? "—"}</td>
                    <ScoreCell s={r.groundedness == null ? undefined : { score: r.groundedness, comment: r.comments.groundedness ?? null }} />
                    <ScoreCell s={r.helpfulness == null ? undefined : { score: r.helpfulness, comment: r.comments.helpfulness ?? null }} />
                    <ScoreCell s={r.citation == null ? undefined : { score: r.citation, comment: r.comments.citation ?? null }} />
                    <td className="text-right whitespace-nowrap text-black/55 dark:text-white/55">{ago(r.createdAt)}</td>
                    <td className="pl-2 text-right">
                      <a href={`/api/langsmith/run/${r.runId}`} target="_blank" rel="noopener noreferrer" className="text-blue-700 hover:underline dark:text-blue-300">
                        trace ↗
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </section>
    </div>
  );
}
