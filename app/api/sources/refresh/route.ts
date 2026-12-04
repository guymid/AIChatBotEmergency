import { lastRefresh, refreshFeeds } from "@/lib/sources/refresh";

/** Minimum gap between manual refreshes (protects GDACS/ReliefWeb from hammering). */
const MIN_GAP_MS = 2 * 60_000;

/**
 * Refresh live feeds now. Optional protection: set REFRESH_TOKEN and send it
 * as `Authorization: Bearer <token>` (e.g. from a cron job).
 */
export async function POST(req: Request) {
  const token = process.env.REFRESH_TOKEN;
  if (token && req.headers.get("authorization") !== `Bearer ${token}`) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const last = lastRefresh();
  if (last && Date.now() - Date.parse(last.startedAt) < MIN_GAP_MS) {
    return Response.json({ skipped: true, reason: "refreshed less than 2 minutes ago", last }, { status: 429 });
  }
  return Response.json(await refreshFeeds());
}
