import { refreshFeeds } from "./refresh";

/**
 * In-process feed refresh for `next dev` / `next start` (a long-lived Node
 * server). On serverless hosting use a cron that calls POST /api/sources/refresh
 * instead. FEED_REFRESH_MINUTES=0 disables it.
 */
const g = globalThis as unknown as { __feedTimer?: NodeJS.Timeout; __nextRefreshAt?: number };

export function nextScheduledRefresh(): string | null {
  return g.__nextRefreshAt ? new Date(g.__nextRefreshAt).toISOString() : null;
}

export function startFeedScheduler() {
  const minutes = Number(process.env.FEED_REFRESH_MINUTES ?? 15);
  if (!minutes || g.__feedTimer) return;
  const every = minutes * 60_000;
  const run = async () => {
    try {
      const r = await refreshFeeds();
      console.log(
        `[feeds] refreshed in ${r.ms} ms — GDACS ${r.gdacs.ok ? `${r.gdacs.items} (${r.gdacs.via})` : `error: ${r.gdacs.error}`}, ReliefWeb ${r.reliefweb.ok ? `${r.reliefweb.items} (${r.reliefweb.via})` : `error: ${r.reliefweb.error}`}, purged ${r.purged}`,
      );
    } catch (e) {
      console.warn("[feeds] refresh failed", e);
    } finally {
      g.__nextRefreshAt = Date.now() + every;
    }
  };
  // First run shortly after startup (don't slow boot), then on the interval.
  g.__nextRefreshAt = Date.now() + 30_000;
  setTimeout(run, 30_000).unref();
  g.__feedTimer = setInterval(run, every);
  g.__feedTimer.unref();
  console.log(`[feeds] scheduler on: every ${minutes} min`);
}
