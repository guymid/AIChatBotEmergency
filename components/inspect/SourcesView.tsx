"use client";

import { useState } from "react";
import { Empty, Loading, ORIGIN_STYLE, Pill, STATUS_STYLE, ago, fmt, useInspect } from "./ui";

type FeedReport = { ok: boolean; via?: string; items: number; added: number; error?: string };
type SourcesResponse = {
  sources: { id: string; name: string; kind: string; url: string; last_fetched_at: string | null; last_status: string | null; item_count: number }[];
  bySource: { source: string; origin: string; status: string; documents: number; lastFetched: string | null }[];
  recent: {
    id: number;
    source: string;
    title: string;
    url: string;
    origin: string;
    hazardType: string | null;
    region: string | null;
    publishedAt: string | null;
    fetchedAt: string;
    expiresAt: string | null;
    status: string;
  }[];
  allowList: string[];
  refresh: {
    last: { startedAt: string; ms: number; gdacs: FeedReport; reliefweb: FeedReport; purged: number } | null;
    nextAt: string | null;
    intervalMinutes: number;
  };
  reliefwebApi: boolean;
};

function FeedLine({ name, r }: { name: string; r: FeedReport }) {
  return (
    <li className="flex flex-wrap gap-x-2">
      <span className={r.ok ? "text-green-700 dark:text-green-400" : "text-red-600"}>{r.ok ? "✓" : "✗"}</span>
      <b className="w-20">{name}</b>
      <span>via {r.via ?? "—"}</span>
      <span>
        {r.items} items, {r.added} new/updated
      </span>
      {r.error && <span className="basis-full pl-6 text-red-600">{r.error}</span>}
    </li>
  );
}

export function SourcesView() {
  const [reload, setReload] = useState(0);
  const [refreshState, setRefreshState] = useState<string | null>(null);
  const { data, error, loading } = useInspect<SourcesResponse>("sources", "", reload);

  const refresh = async () => {
    setRefreshState("refreshing…");
    try {
      const res = await fetch("/api/sources/refresh", { method: "POST" });
      const json = await res.json().catch(() => ({}));
      setRefreshState(res.status === 429 ? "throttled — try again in 2 min" : res.ok ? "done" : (json.error ?? `HTTP ${res.status}`));
    } catch (e) {
      setRefreshState((e as Error).message);
    }
    setReload((n) => n + 1);
  };

  // origin×status matrix per source
  const matrix = new Map<string, Map<string, number>>();
  for (const r of data?.bySource ?? []) {
    const m = matrix.get(r.source) ?? new Map<string, number>();
    m.set(`${r.origin}|${r.status}`, (m.get(`${r.origin}|${r.status}`) ?? 0) + r.documents);
    matrix.set(r.source, m);
  }
  const cols = [...new Set((data?.bySource ?? []).map((r) => `${r.origin}|${r.status}`))].sort();

  return (
    <div className="space-y-4">
      <Loading error={error} loading={loading && !data} />
      {data && (
        <>
          <section>
            <div className="mb-1 flex items-center justify-between">
              <h3 className="text-sm font-semibold">Feeds &amp; guides</h3>
              <div className="flex items-center gap-2 text-xs">
                {refreshState && <span className="text-black/55 dark:text-white/55">{refreshState}</span>}
                <button onClick={refresh} disabled={refreshState === "refreshing…"} className="rounded border px-2 py-0.5 disabled:opacity-40">
                  ↻ refresh feeds now
                </button>
              </div>
            </div>
            <table className="w-full text-xs">
              <thead className="text-left text-black/50 dark:text-white/50">
                <tr>
                  <th className="font-normal">source</th>
                  <th className="font-normal">kind</th>
                  <th className="text-right font-normal">items</th>
                  <th className="text-right font-normal">last fetched</th>
                  <th className="font-normal pl-3">last status</th>
                </tr>
              </thead>
              <tbody>
                {data.sources.map((s) => (
                  <tr key={s.id} className="border-t border-black/5 dark:border-white/5">
                    <td className="py-1">
                      <a href={s.url} target="_blank" rel="noopener noreferrer" className="hover:underline">
                        {s.name}
                      </a>
                    </td>
                    <td>{s.kind}</td>
                    <td className="text-right tabular-nums">{s.item_count}</td>
                    <td className="text-right" title={fmt(s.last_fetched_at)}>
                      {ago(s.last_fetched_at)}
                    </td>
                    <td className={`max-w-0 truncate pl-3 ${s.last_status?.startsWith("ok") ? "" : "text-red-600"}`} title={s.last_status ?? ""}>
                      {s.last_status ?? "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-1 text-[11px] text-black/55 dark:text-white/55">
              ReliefWeb mode: {data.reliefwebApi ? "API v2 (appname set)" : "public RSS (set RELIEFWEB_APPNAME for the API; RSS is throttled and cached 10 min)"}
            </p>
          </section>

          <section className="rounded-md border border-black/10 p-3 text-xs dark:border-white/10">
            <h3 className="mb-1 text-sm font-semibold">Scheduled refresh</h3>
            <p>
              Every {data.refresh.intervalMinutes} min ·{" "}
              {data.refresh.nextAt ? `next ${new Date(data.refresh.nextAt).toLocaleTimeString()} (${ago(data.refresh.nextAt)})` : "scheduler off"}
            </p>
            {data.refresh.last ? (
              <>
                <p className="mt-1 text-black/55 dark:text-white/55">
                  Last run {ago(data.refresh.last.startedAt)} · {(data.refresh.last.ms / 1000).toFixed(1)} s · purged {data.refresh.last.purged}{" "}
                  long-expired item{data.refresh.last.purged === 1 ? "" : "s"}
                </p>
                <ul className="mt-1 space-y-0.5">
                  <FeedLine name="GDACS" r={data.refresh.last.gdacs} />
                  <FeedLine name="ReliefWeb" r={data.refresh.last.reliefweb} />
                </ul>
              </>
            ) : (
              <p className="mt-1 text-black/55 dark:text-white/55">No refresh since the server started.</p>
            )}
          </section>

          <section>
            <h3 className="mb-1 text-sm font-semibold">Documents by source</h3>
            <table className="w-full text-xs">
              <thead className="text-left text-black/50 dark:text-white/50">
                <tr>
                  <th className="font-normal">source</th>
                  {cols.map((c) => {
                    const [origin, status] = c.split("|");
                    return (
                      <th key={c} className="text-right font-normal">
                        <Pill className={ORIGIN_STYLE[origin]}>{origin}</Pill> <Pill className={STATUS_STYLE[status]}>{status}</Pill>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {[...matrix.entries()].map(([source, m]) => (
                  <tr key={source} className="border-t border-black/5 dark:border-white/5">
                    <td className="py-1">{source}</td>
                    {cols.map((c) => (
                      <td key={c} className="text-right tabular-nums">
                        {m.get(c) ?? ""}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section>
            <h3 className="mb-1 text-sm font-semibold">Latest live items</h3>
            {data.recent.length === 0 ? (
              <Empty>No live items yet — refresh the feeds.</Empty>
            ) : (
              <ul className="space-y-1 text-xs">
                {data.recent.map((d) => (
                  <li key={d.id} className="flex items-baseline gap-2">
                    <Pill className={STATUS_STYLE[d.status]}>{d.status}</Pill>
                    <a href={d.url} target="_blank" rel="noopener noreferrer" className="min-w-0 flex-1 truncate hover:underline" title={d.title}>
                      {d.title}
                    </a>
                    <span className="shrink-0 text-black/50 dark:text-white/50">
                      {d.source}
                      {d.hazardType ? ` · ${d.hazardType}` : ""} ·{" "}
                      {d.publishedAt && Date.parse(d.publishedAt) > Date.parse(d.fetchedAt)
                        ? `forecast, starts ${ago(d.publishedAt)}`
                        : `published ${ago(d.publishedAt ?? d.fetchedAt)}`}{" "}
                      · expires {ago(d.expiresAt)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="text-xs">
            <h3 className="mb-1 text-sm font-semibold">Ingestion allow-list</h3>
            <p className="mb-1 text-black/55 dark:text-white/55">
              The research and reflection agents can only fetch from and ingest these hosts (poisoning guard):
            </p>
            <div className="flex flex-wrap gap-1">
              {data.allowList.map((h) => (
                <code key={h} className="rounded bg-black/5 px-1.5 py-0.5 dark:bg-white/10">
                  {h}
                </code>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
