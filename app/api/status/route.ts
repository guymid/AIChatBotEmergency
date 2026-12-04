import { connection } from "next/server";
import { config } from "@/lib/config";
import { getDb } from "@/lib/db";
import { getLocalStatus } from "@/lib/llm/local";
import { activeEmbedModelKey, chatTargets } from "@/lib/llm/router";
import { lastRefresh } from "@/lib/sources/refresh";
import { nextScheduledRefresh } from "@/lib/sources/scheduler";
import { langsmithStatus } from "@/lib/langsmith";
import { budgetStatus } from "@/lib/guard/budget";
import { limitsFor, maxConcurrentStreams } from "@/lib/guard/rate-limit";
import { geoDbAvailable } from "@/lib/geo/area";

/** Provider routing + knowledge-base status for the AI Ops panel. */
export async function GET() {
  await connection(); // synchronous SQLite reads must happen at request time
  const db = getDb();
  const [local, targets, embedModel] = await Promise.all([
    getLocalStatus(),
    chatTargets("large"),
    activeEmbedModelKey(),
  ]);

  const kb = db
    .prepare(
      `SELECT d.source,
              COUNT(DISTINCT d.id) AS documents,
              COUNT(c.id) AS chunks,
              SUM(CASE WHEN d.expires_at IS NOT NULL AND d.expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now') THEN 1 ELSE 0 END) AS expired_chunks
       FROM documents d LEFT JOIN chunks c ON c.document_id = d.id
       GROUP BY d.source ORDER BY d.source`,
    )
    .all();
  const embeddings = db.prepare("SELECT model, COUNT(*) AS chunks, MAX(dim) AS dim FROM chunk_embeddings GROUP BY model").all();
  const sources = db.prepare("SELECT * FROM sources ORDER BY kind, id").all();

  return Response.json({
    routing: {
      chat: targets[0] ? { provider: targets[0].provider, model: targets[0].model } : null,
      fallback: targets[1] ? { provider: targets[1].provider, model: targets[1].model } : null,
      embeddings: embedModel,
      openrouterConfigured: Boolean(config.openrouter.apiKey()),
    },
    local,
    kb,
    embeddings,
    sources,
    feeds: { lastRefresh: lastRefresh(), nextRefreshAt: nextScheduledRefresh() },
    langsmith: langsmithStatus(),
    guard: {
      budget: budgetStatus(),
      limits: { chat: limitsFor("chat"), feedback: limitsFor("feedback"), concurrentStreams: maxConcurrentStreams() },
    },
    geo: { database: geoDbAvailable(), disabled: process.env.GEO_DISABLED === "true" },
    autoResearched: db.prepare("SELECT COUNT(*) AS n FROM documents WHERE origin = 'auto-research'").get(),
  });
}
