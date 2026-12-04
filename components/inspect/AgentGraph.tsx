"use client";

import { useEffect, useId, useState } from "react";
import type { NodeName } from "@/lib/trace/events";
import type { TimedEvent } from "@/components/ops-panel/OpsPanel";
import { Loading, Stat, useInspect } from "./ui";

type GraphResponse = {
  mermaid: string;
  runs: number;
  routes: Record<string, number>;
  nodes: { node: NodeName; visits: number; errors: number; avgMs: number | null }[];
  latency: { p50: number | null; p90: number | null };
  errors: number;
};

const sec = (ms: number | null) => (ms == null ? "—" : `${(ms / 1000).toFixed(1)} s`);

/** Highlight the selected/live run: visited nodes green, the running node blue, errors red. */
function decorate(src: string, events: TimedEvent[], dark: boolean) {
  const started = new Set<string>();
  const ended = new Map<string, boolean>(); // node → errored
  for (const e of events) {
    if (e.type === "node_start") started.add(e.node);
    if (e.type === "node_end") ended.set(e.node, !!e.error);
  }
  const reflecting = events.some((e) => e.type === "reflection_start") && !events.some((e) => e.type === "reflection_end");
  const lines = [
    dark
      ? "classDef default fill:#27272a,stroke:#71717a,color:#f4f4f5,line-height:1.2;"
      : "classDef default fill:#f2f0ff,stroke:#a5a1d6,line-height:1.2;",
    "classDef visited fill:#16a34a,stroke:#15803d,color:#fff;",
    "classDef active fill:#2563eb,stroke:#1d4ed8,color:#fff,stroke-width:3px;",
    "classDef failed fill:#dc2626,stroke:#991b1b,color:#fff;",
  ];
  for (const [n, err] of ended) lines.push(`class ${n} ${err ? "failed" : "visited"};`);
  for (const n of started) if (!ended.has(n)) lines.push(`class ${n} active;`);
  if (reflecting) lines.push("class rf_diag,rf_inv,rf_fix,rf_learn active;");
  if (started.size && events.some((e) => e.type === "run_end")) lines.push("class __end__ visited;");
  return (
    src
      .replace(/classDef default [^\n]*\n/, "")
      .replace("([<p>__start__</p>])", "([start])")
      .replace("([<p>__end__</p>])", "([end])") +
    "\n\t" +
    lines.join("\n\t")
  );
}

export function AgentGraph({ events, question }: { events: TimedEvent[]; question?: string }) {
  const { data, error, loading } = useInspect<GraphResponse>("graph");
  const [svg, setSvg] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const nodeKey = events
    .filter((e) => e.type === "node_start" || e.type === "node_end" || e.type === "reflection_start" || e.type === "reflection_end" || e.type === "run_end")
    .map((e) => e.type + ("node" in e ? e.node : ""))
    .join(",");

  useEffect(() => {
    if (!data) return;
    let alive = true;
    const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    import("mermaid")
      .then(async ({ default: mermaid }) => {
        mermaid.initialize({ startOnLoad: false, theme: dark ? "dark" : "default", securityLevel: "strict", fontFamily: "inherit" });
        const { svg } = await mermaid.render(`g${id}${Date.now()}`, decorate(data.mermaid, events, dark));
        if (alive) {
          setSvg(svg);
          setRenderError(null);
        }
      })
      .catch((e: Error) => alive && setRenderError(e.message));
    return () => {
      alive = false;
    };
    // re-render only when the graph or the node progress changes (not on every token event)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, nodeKey, id]);

  const total = data ? Object.values(data.routes).reduce((a, b) => a + b, 0) : 0;

  return (
    <div className="space-y-3">
      <p className="text-xs text-black/60 dark:text-white/60">
        Rendered from the compiled LangGraph (<code>getGraphAsync().drawMermaid()</code>), with the sub-agents drawn in. Highlighting follows
        the run selected in the live trace{question ? <> — “{question}”</> : ""}:{" "}
        <span className="rounded bg-green-600 px-1 text-white">visited</span> <span className="rounded bg-blue-600 px-1 text-white">running</span>{" "}
        <span className="rounded bg-red-600 px-1 text-white">failed</span>.
      </p>
      <Loading error={error ?? renderError} loading={loading} />
      {svg && (
        <div
          className="flex justify-center overflow-x-auto rounded-md border border-black/10 p-3 dark:border-white/10 [&_svg]:h-auto [&_svg]:max-w-full"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      )}
      {data && (
        <>
          <div className="grid grid-cols-4 gap-2">
            <Stat label="recent runs analysed (max 200)" value={data.runs} />
            <Stat label="median latency" value={sec(data.latency.p50)} />
            <Stat label="p90 latency" value={sec(data.latency.p90)} />
            <Stat label="runs with errors" value={data.errors} />
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <table className="w-full text-xs">
              <thead className="text-left text-black/50 dark:text-white/50">
                <tr>
                  <th className="font-normal">node</th>
                  <th className="text-right font-normal">visits</th>
                  <th className="text-right font-normal">avg time</th>
                  <th className="text-right font-normal">errors</th>
                </tr>
              </thead>
              <tbody>
                {data.nodes.map((n) => (
                  <tr key={n.node} className="border-t border-black/5 dark:border-white/5">
                    <td className="py-0.5 font-medium">{n.node}</td>
                    <td className="text-right tabular-nums">{n.visits}</td>
                    <td className="text-right tabular-nums">{sec(n.avgMs)}</td>
                    <td className={`text-right tabular-nums ${n.errors ? "text-red-600" : ""}`}>{n.errors}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="text-xs">
              <p className="mb-1 font-semibold">Routes taken by classify</p>
              {Object.entries(data.routes)
                .sort((a, b) => b[1] - a[1])
                .map(([route, n]) => (
                  <div key={route} className="mb-1 flex items-center gap-2">
                    <span className="w-16">{route}</span>
                    <div className="h-2 flex-1 rounded bg-black/5 dark:bg-white/10">
                      <div className="h-2 rounded bg-blue-600" style={{ width: `${(100 * n) / Math.max(1, total)}%` }} />
                    </div>
                    <span className="w-14 text-right tabular-nums">
                      {n} ({Math.round((100 * n) / Math.max(1, total))}%)
                    </span>
                  </div>
                ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
