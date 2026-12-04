import { getDb } from "@/lib/db";
import { ingestDocuments, type Origin } from "@/lib/rag/ingest";
import { fetchGdacsEventsVia, gdacsQueryUrl, GDACS_RSS } from "./gdacs";
import { fetchReliefwebLatest, RELIEFWEB_RSS } from "./reliefweb";
import { recordSourceFetch } from "./http";

/**
 * Refresh live feeds into the knowledge base. Used by `npm run seed -- --feeds`,
 * the in-process scheduler (instrumentation.ts) and POST /api/sources/refresh.
 * Re-ingesting extends each item's expiry; items that drop out of the feeds
 * expire on their own and are purged a week after expiry.
 */
export type RefreshReport = {
  startedAt: string;
  ms: number;
  gdacs: { ok: boolean; via?: string; items: number; added: number; error?: string };
  reliefweb: { ok: boolean; via?: string; items: number; added: number; error?: string };
  purged: number;
};

const g = globalThis as unknown as { __refreshing?: Promise<RefreshReport>; __lastRefresh?: RefreshReport };

export function lastRefresh() {
  return g.__lastRefresh ?? null;
}

/** Single-flight: concurrent callers share one refresh. */
export function refreshFeeds(origin: Origin = "seed"): Promise<RefreshReport> {
  return (g.__refreshing ??= doRefresh(origin).finally(() => {
    g.__refreshing = undefined;
  }));
}

async function doRefresh(origin: Origin): Promise<RefreshReport> {
  const t0 = performance.now();
  const report: RefreshReport = {
    startedAt: new Date().toISOString(),
    ms: 0,
    gdacs: { ok: false, items: 0, added: 0 },
    reliefweb: { ok: false, items: 0, added: 0 },
    purged: 0,
  };

  // GDACS: significant events (Orange/Red, 21 days) + recent Green floods/cyclones/volcanoes.
  try {
    const major = await fetchGdacsEventsVia({ days: 21, alertLevels: ["Orange", "Red"], origin });
    const green = await fetchGdacsEventsVia({ days: 5, alertLevels: ["Green"], eventTypes: ["TC", "FL", "VO"], origin });
    const docs = [...major.docs, ...green.docs];
    const r = await ingestDocuments(docs);
    const via = major.via === "api" && green.via === "api" ? "api" : "rss";
    report.gdacs = { ok: true, via, items: docs.length, added: r.documents };
    recordSourceFetch({
      id: "gdacs",
      name: "GDACS",
      kind: "feed",
      url: via === "api" ? gdacsQueryUrl() : GDACS_RSS,
      status: `ok (${via})`,
      itemCount: docs.length,
    });
  } catch (e) {
    report.gdacs.error = (e as Error).message;
    recordSourceFetch({ id: "gdacs", name: "GDACS", kind: "feed", url: GDACS_RSS, status: `error: ${report.gdacs.error}`, itemCount: 0 });
  }

  try {
    const { docs, via } = await fetchReliefwebLatest(origin);
    const r = await ingestDocuments(docs);
    report.reliefweb = { ok: true, via, items: docs.length, added: r.documents };
    recordSourceFetch({
      id: "reliefweb",
      name: "ReliefWeb (UN OCHA)",
      kind: "feed",
      url: via.startsWith("rss") ? RELIEFWEB_RSS.updates : "https://api.reliefweb.int/v2/reports",
      status: `ok (${via})`,
      itemCount: docs.length,
    });
  } catch (e) {
    report.reliefweb.error = (e as Error).message;
    recordSourceFetch({
      id: "reliefweb",
      name: "ReliefWeb (UN OCHA)",
      kind: "feed",
      url: RELIEFWEB_RSS.updates,
      status: `error: ${report.reliefweb.error}`,
      itemCount: 0,
    });
  }

  // Purge long-expired live items (FTS rows first; chunks/embeddings cascade).
  const db = getDb();
  const cutoff = new Date(Date.now() - 7 * 86_400_000).toISOString();
  db.prepare(
    "DELETE FROM chunks_fts WHERE rowid IN (SELECT c.id FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.expires_at IS NOT NULL AND d.expires_at < ?)",
  ).run(cutoff);
  report.purged = Number(db.prepare("DELETE FROM documents WHERE expires_at IS NOT NULL AND expires_at < ?").run(cutoff).changes);

  report.ms = Math.round(performance.now() - t0);
  g.__lastRefresh = report;
  return report;
}
