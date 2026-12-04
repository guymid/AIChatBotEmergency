import { getDb } from "@/lib/db";
import { activeEmbedModelKey, embed } from "@/lib/llm/router";
import type { RetrievalHit } from "@/lib/trace/events";
import { backfillEmbeddings } from "./ingest";

/**
 * Hybrid search = vector cosine (active embedding model) + SQLite FTS5 BM25,
 * merged with reciprocal rank fusion. Keyword search catches exact place names
 * and alert IDs that embeddings miss; vectors catch paraphrases.
 * Expired and superseded documents are never returned.
 */

const RRF_K = 60;

const LIVE_FILTER = `(d.expires_at IS NULL OR d.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')) AND d.superseded_at IS NULL`;

// ── In-memory vector matrix per model (brute force is fine for ≤ ~50k chunks) ──
type VecCache = { model: string; signature: string; ids: Int32Array; dim: number; mat: Float32Array };
const g = globalThis as unknown as { __vecCache?: VecCache; __backfill?: Promise<unknown> };

function loadVectors(model: string): VecCache | null {
  const db = getDb();
  const sig = db
    .prepare("SELECT COUNT(*) AS n, MAX(rowid) AS m, MAX(dim) AS dim FROM chunk_embeddings WHERE model = ?")
    .get(model) as { n: number; m: number | null; dim: number | null };
  if (!sig.n || !sig.dim) return null;
  const signature = `${sig.n}:${sig.m}`;
  if (g.__vecCache?.model === model && g.__vecCache.signature === signature) return g.__vecCache;

  const rows = db.prepare("SELECT chunk_id, vector FROM chunk_embeddings WHERE model = ? AND dim = ?").all(model, sig.dim) as {
    chunk_id: number;
    vector: Uint8Array;
  }[];
  const dim = sig.dim;
  const mat = new Float32Array(rows.length * dim);
  const ids = new Int32Array(rows.length);
  rows.forEach((r, i) => {
    ids[i] = r.chunk_id;
    // Copy: the BLOB's buffer may not be 4-byte aligned.
    mat.set(new Float32Array(r.vector.slice().buffer, 0, dim), i * dim);
  });
  g.__vecCache = { model, signature, ids, dim, mat };
  return g.__vecCache;
}

/** Make sure every chunk gets a vector for the active model, without blocking the request. */
function ensureEmbeddingsInBackground(model: string) {
  if (g.__backfill) return;
  const db = getDb();
  const missing = db
    .prepare(
      "SELECT COUNT(*) AS n FROM chunks c WHERE NOT EXISTS (SELECT 1 FROM chunk_embeddings e WHERE e.chunk_id = c.id AND e.model = ?)",
    )
    .get(model) as { n: number };
  if (!missing.n) return;
  console.log(`[search] ${missing.n} chunks lack ${model} vectors; backfilling in background`);
  g.__backfill = backfillEmbeddings()
    .catch((e) => console.warn("[search] backfill failed", e))
    .finally(() => {
      g.__backfill = undefined;
    });
}

// ── Full-text ────────────────────────────────────────────────────────────────
const STOPWORDS = new Set(
  "a an and are as at be but by can do does for from how i if in into is it its me my of on or our should so that the their them then there these they this to was we were what when where which who why will with you your about after before during".split(
    " ",
  ),
);

/** Turn free text into a safe FTS5 query: quoted terms OR'ed together. */
export function toFtsQuery(text: string): string {
  const terms = [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length > 1 && !STOPWORDS.has(t)))];
  return terms
    .slice(0, 16)
    .map((t) => `"${t}"`)
    .join(" OR ");
}

type Row = {
  id: number;
  content: string;
  title: string;
  source: string;
  url: string;
  origin: string;
  hazard_type: string | null;
  region: string | null;
  published_at: string | null;
  fetched_at: string;
  expires_at: string | null;
};

export type SearchResult = {
  hits: (RetrievalHit & { content: string })[];
  embedModel: string | null;
  vectorCandidates: number;
  ftsCandidates: number;
  ftsQuery: string;
  ms: number;
  note?: string;
};

export async function hybridSearch(query: string, opts: { k?: number; candidates?: number } = {}): Promise<SearchResult> {
  const t0 = performance.now();
  const k = opts.k ?? 6;
  const candidates = opts.candidates ?? 30;
  const db = getDb();
  const notes: string[] = [];

  // Valid (non-expired) chunk ids.
  const validIds = new Set(
    (db.prepare(`SELECT c.id FROM chunks c JOIN documents d ON d.id = c.document_id WHERE ${LIVE_FILTER}`).all() as { id: number }[]).map(
      (r) => r.id,
    ),
  );

  // Vector side
  const vectorRank = new Map<number, { rank: number; score: number }>();
  let embedModel: string | null = null;
  try {
    const active = await activeEmbedModelKey();
    if (active) {
      ensureEmbeddingsInBackground(active);
      const cache = loadVectors(active);
      if (!cache) {
        notes.push(`no vectors yet for ${active}; keyword search only`);
      } else {
        const q = await embed([query], "query");
        embedModel = q.modelKey;
        if (q.modelKey !== cache.model) {
          notes.push(`query embedded with ${q.modelKey} but index is ${cache.model}; keyword search only`);
        } else {
          const qv = q.vectors[0];
          const scored: { id: number; score: number }[] = [];
          for (let i = 0; i < cache.ids.length; i++) {
            const id = cache.ids[i];
            if (!validIds.has(id)) continue;
            let s = 0;
            const off = i * cache.dim;
            for (let j = 0; j < cache.dim; j++) s += cache.mat[off + j] * qv[j];
            scored.push({ id, score: s });
          }
          scored.sort((a, b) => b.score - a.score);
          scored.slice(0, candidates).forEach((s, i) => vectorRank.set(s.id, { rank: i + 1, score: s.score }));
        }
      }
    } else {
      notes.push("no embedding provider; keyword search only");
    }
  } catch (e) {
    notes.push(`vector search failed: ${(e as Error).message.slice(0, 160)}`);
  }

  // Keyword side
  const ftsQuery = toFtsQuery(query);
  const ftsRank = new Map<number, number>();
  if (ftsQuery) {
    const rows = db
      .prepare(
        `SELECT f.rowid AS id FROM chunks_fts f
         JOIN chunks c ON c.id = f.rowid JOIN documents d ON d.id = c.document_id
         WHERE chunks_fts MATCH ? AND ${LIVE_FILTER}
         ORDER BY bm25(chunks_fts, 1.0, 2.0) LIMIT ?`,
      )
      .all(ftsQuery, candidates) as { id: number }[];
    rows.forEach((r, i) => ftsRank.set(r.id, i + 1));
  }

  // Reciprocal rank fusion
  const fused = new Map<number, number>();
  for (const [id, v] of vectorRank) fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + v.rank));
  for (const [id, r] of ftsRank) fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + r));
  const top = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, k);

  const get = db.prepare(
    `SELECT c.id, c.content, d.title, d.source, d.url, d.origin, d.hazard_type, d.region, d.published_at, d.fetched_at, d.expires_at
     FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.id = ?`,
  );
  const hits = top.map(([id, rrf]) => {
    const r = get.get(id) as Row;
    const v = vectorRank.get(id);
    return {
      chunkId: r.id,
      title: r.title,
      source: r.source,
      url: r.url,
      origin: r.origin,
      hazardType: r.hazard_type,
      region: r.region,
      publishedAt: r.published_at,
      fetchedAt: r.fetched_at,
      expiresAt: r.expires_at,
      snippet: r.content.slice(0, 280).replace(/\s+/g, " "),
      content: r.content,
      vectorScore: v ? Number(v.score.toFixed(4)) : undefined,
      vectorRank: v?.rank,
      ftsRank: ftsRank.get(id),
      rrf: Number(rrf.toFixed(5)),
    };
  });

  return {
    hits,
    embedModel,
    vectorCandidates: vectorRank.size,
    ftsCandidates: ftsRank.size,
    ftsQuery,
    ms: Math.round(performance.now() - t0),
    note: notes.length ? notes.join("; ") : undefined,
  };
}
