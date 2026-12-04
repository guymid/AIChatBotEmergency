"use client";

import { useCallback, useEffect, useState } from "react";

/** Fetch /api/inspect/{kind}?{query}; refetches when the query or reload counter changes. kind null = idle. */
export function useInspect<T>(kind: string | null, query = "", reload = 0) {
  const [tick, setTick] = useState(0);
  const url = kind === null ? null : `/api/inspect/${kind}${query ? `?${query}` : ""}`;
  const key = `${url}#${reload}#${tick}`;
  // The last finished request: which key it was for, and its result (kept while the next one loads).
  const [result, setResult] = useState<{ key: string; data: T | null; error: string | null }>({ key: "", data: null, error: null });

  useEffect(() => {
    if (url === null) return;
    const ac = new AbortController();
    fetch(url, { cache: "no-store", signal: ac.signal })
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
        setResult({ key, data: json as T, error: null });
      })
      .catch((e: Error) => {
        if (!ac.signal.aborted) setResult((r) => ({ key, data: r.data, error: e.message }));
      });
    return () => ac.abort();
  }, [url, key]);

  const refetch = useCallback(() => setTick((n) => n + 1), []);
  return { data: result.data, error: result.error, loading: url !== null && result.key !== key, refetch };
}

export function Pill({ children, className = "", title }: { children: React.ReactNode; className?: string; title?: string }) {
  return (
    <span title={title} className={`inline-block rounded px-1.5 py-0.5 text-[11px] leading-none whitespace-nowrap ${className}`}>
      {children}
    </span>
  );
}

export const ORIGIN_STYLE: Record<string, string> = {
  seed: "bg-zinc-200 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-100",
  "auto-research": "bg-sky-600 text-white",
  "reflection-fix": "bg-violet-600 text-white",
};
export const STATUS_STYLE: Record<string, string> = {
  live: "bg-green-600 text-white",
  expired: "bg-zinc-400 text-white",
  superseded: "bg-red-600 text-white",
};
export const DIAG_STYLE: Record<string, string> = {
  "not-a-failure": "bg-green-600 text-white",
  "tone-format": "bg-sky-600 text-white",
  "misread-intent": "bg-sky-600 text-white",
  "retrieval-miss": "bg-amber-500 text-white",
  "stale-data": "bg-amber-500 text-white",
  hallucination: "bg-red-600 text-white",
  duplicate: "bg-zinc-400 text-white",
};

export function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="rounded-md border border-black/10 px-3 py-2 dark:border-white/10" title={hint}>
      <div className="text-lg font-semibold tabular-nums">{value ?? 0}</div>
      <div className="text-[11px] text-black/55 dark:text-white/55">{label}</div>
    </div>
  );
}

export function Loading({ error, loading }: { error: string | null; loading: boolean }) {
  if (error) return <p className="text-sm text-red-600">Failed to load: {error}</p>;
  if (loading) return <p className="animate-pulse text-sm text-black/50 dark:text-white/50">loading…</p>;
  return null;
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <p className="rounded-md border border-dashed border-black/15 p-4 text-center text-sm text-black/55 dark:border-white/15 dark:text-white/55">{children}</p>;
}

export const fmt = (iso: string | null | undefined) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return isNaN(+d) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

export const ago = (iso: string | null | undefined) => {
  if (!iso) return "never";
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (m < 0) {
    const f = -m;
    return f < 60 ? `in ${f} min` : f < 1440 ? `in ${Math.round(f / 60)} h` : `in ${Math.round(f / 1440)} d`;
  }
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

export const inputCls =
  "rounded border border-black/15 bg-transparent px-2 py-1 text-sm outline-none focus:border-blue-500 dark:border-white/20";
