/**
 * Seed the knowledge base.
 *   npm run seed                 # guides + GDACS + ReliefWeb
 *   npm run seed -- --guides     # only evergreen guides
 *   npm run seed -- --feeds      # only live feeds (GDACS, ReliefWeb)
 *   npm run seed -- --embed      # only embed chunks missing vectors for the active model
 */
import fs from "node:fs";

if (fs.existsSync(".env.local")) process.loadEnvFile(".env.local");

const args = new Set(process.argv.slice(2));
const only = (f: string) => args.has(f);
const all = !only("--guides") && !only("--feeds") && !only("--embed");

async function main() {
  // Import after env is loaded.
  const { getDb } = await import("@/lib/db");
  const { getLocalStatus } = await import("@/lib/llm/local");
  const { activeEmbedModelKey } = await import("@/lib/llm/router");
  const { ingestDocuments, backfillEmbeddings } = await import("@/lib/rag/ingest");
  const { GUIDES, fetchGuide } = await import("@/lib/sources/guides");
  const { refreshFeeds } = await import("@/lib/sources/refresh");
  const { recordSourceFetch } = await import("@/lib/sources/http");

  getDb();
  const local = await getLocalStatus(true);
  console.log(
    `Local LLM: ${local.reachable ? `up at ${local.baseUrl} (chat: ${local.chatModel ?? "none"}, embed: ${local.embedModel ?? "none"})` : `down (${local.error})`}`,
  );
  console.log(`Embedding model: ${await activeEmbedModelKey()}\n`);

  if (only("--embed")) {
    const r = await backfillEmbeddings();
    console.log(`Embedded ${r.embedded} chunks with ${r.modelKey}`);
    return;
  }

  if (all || only("--guides")) {
    console.log(`Guides: fetching ${GUIDES.length} pages…`);
    const docs = [];
    const perHost = new Map<string, { ok: number; failed: number }>();
    for (const g of GUIDES) {
      const host = new URL(g.url).hostname.replace(/^www\./, "");
      const stat = perHost.get(host) ?? { ok: 0, failed: 0 };
      try {
        const d = await fetchGuide(g);
        if (d.text.length < 300) throw new Error(`too little text extracted (${d.text.length} chars)`);
        docs.push(d);
        stat.ok++;
        console.log(`  ✓ ${g.url} — "${d.title}" (${d.text.length} chars)`);
      } catch (e) {
        stat.failed++;
        console.warn(`  ✗ ${g.url}: ${(e as Error).message}`);
      }
      perHost.set(host, stat);
    }
    for (const [host, s] of perHost) {
      recordSourceFetch({
        id: host,
        name: host === "ready.gov" ? "Ready.gov (FEMA)" : host === "who.int" ? "World Health Organization" : host,
        kind: "guide",
        url: `https://www.${host}`,
        status: s.failed ? `partial: ${s.failed} failed` : "ok",
        itemCount: s.ok,
      });
    }
    const r = await ingestDocuments(docs);
    console.log(`  → ${JSON.stringify(r)}\n`);
  }

  if (all || only("--feeds")) {
    const r = await refreshFeeds();
    console.log(`GDACS: ${r.gdacs.ok ? `${r.gdacs.items} events via ${r.gdacs.via}, ${r.gdacs.added} new/changed` : `failed: ${r.gdacs.error}`}`);
    console.log(
      `ReliefWeb: ${r.reliefweb.ok ? `${r.reliefweb.items} items via ${r.reliefweb.via}, ${r.reliefweb.added} new/changed` : `failed: ${r.reliefweb.error}`}`,
    );
    console.log(`Purged ${r.purged} long-expired documents (${r.ms} ms)`);
  }

  const db = getDb();
  const counts = db
    .prepare(
      `SELECT d.source, COUNT(DISTINCT d.id) docs, COUNT(c.id) chunks
       FROM documents d LEFT JOIN chunks c ON c.document_id = d.id GROUP BY d.source ORDER BY d.source`,
    )
    .all();
  const emb = db.prepare("SELECT model, COUNT(*) n, MAX(dim) dim FROM chunk_embeddings GROUP BY model").all();
  console.log("\nKnowledge base:");
  console.table(counts);
  console.table(emb);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
