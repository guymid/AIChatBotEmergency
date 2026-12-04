/**
 * Per-client rate limits (sliding window) and a cap on concurrent streams.
 * In memory, so it holds for one server process; with several instances put a
 * shared store (Redis, Upstash…) behind the same functions.
 */
export type Limit = { max: number; windowMs: number };
export type Bucket = "chat" | "feedback" | "inspect";

const num = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 && process.env[name]?.trim() ? v : fallback;
};

/** Read on each call so .env changes apply after a restart without code edits. */
export function limitsFor(bucket: Bucket): Limit[] {
  switch (bucket) {
    case "chat": // one graph run each (several model calls)
      return [
        { max: num("RATE_LIMIT_CHAT_PER_MIN", 6), windowMs: 60_000 },
        { max: num("RATE_LIMIT_CHAT_PER_HOUR", 60), windowMs: 3_600_000 },
      ];
    case "feedback": // a 👎 starts the reflection agent and a regenerated answer
      return [
        { max: num("RATE_LIMIT_FEEDBACK_PER_10MIN", 5), windowMs: 600_000 },
        { max: num("RATE_LIMIT_FEEDBACK_PER_HOUR", 15), windowMs: 3_600_000 },
      ];
    case "inspect": // DB reads; the RAG test query embeds the query
      return [{ max: num("RATE_LIMIT_INSPECT_PER_MIN", 60), windowMs: 60_000 }];
  }
}
export const maxConcurrentStreams = () => num("MAX_CONCURRENT_STREAMS", 2);

type Store = { hits: Map<string, number[]>; open: Map<string, number> };
const g = globalThis as unknown as { __rate?: Store };
const store: Store = (g.__rate ??= { hits: new Map<string, number[]>(), open: new Map<string, number>() });

export type RateResult = { ok: true } | { ok: false; retryAfterS: number; reason: string };

/** Record a hit if every window allows it; otherwise say when to retry. */
export function hit(bucket: Bucket, client: string, now = Date.now()): RateResult {
  const key = `${bucket}:${client}`;
  const limits = limitsFor(bucket).filter((l) => l.max > 0);
  const longest = Math.max(0, ...limits.map((l) => l.windowMs));
  const times = (store.hits.get(key) ?? []).filter((t) => now - t < longest);
  for (const l of limits) {
    const inWindow = times.filter((t) => now - t < l.windowMs);
    if (inWindow.length >= l.max) {
      const retryAfterS = Math.max(1, Math.ceil((inWindow[0] + l.windowMs - now) / 1000));
      store.hits.set(key, times);
      return { ok: false, retryAfterS, reason: `${l.max} per ${describeWindow(l.windowMs)}` };
    }
  }
  times.push(now);
  store.hits.set(key, times);
  if (store.hits.size > 10_000) sweep(now);
  return { ok: true };
}

function sweep(now: number) {
  for (const [k, ts] of store.hits) if (!ts.some((t) => now - t < 3_600_000)) store.hits.delete(k);
}

const describeWindow = (ms: number) =>
  ms % 3_600_000 === 0 ? (ms === 3_600_000 ? "hour" : `${ms / 3_600_000} hours`) : ms === 60_000 ? "minute" : `${Math.round(ms / 60_000)} minutes`;

/** Reserve a stream slot; call the returned release when the stream ends. */
export function openStream(client: string): (() => void) | null {
  const n = store.open.get(client) ?? 0;
  if (n >= maxConcurrentStreams()) return null;
  store.open.set(client, n + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (store.open.get(client) ?? 1) - 1;
    if (left > 0) store.open.set(client, left);
    else store.open.delete(client);
  };
}

/** For tests. */
export function resetRateLimits() {
  store.hits.clear();
  store.open.clear();
}
