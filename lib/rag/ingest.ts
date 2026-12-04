import { createHash } from "node:crypto";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { getDb, nowIso, tx } from "@/lib/db";
import { activeEmbedModelKey, embed } from "@/lib/llm/router";
import { sanitizeFields } from "@/lib/guard/injection";

export type Origin = "seed" | "auto-research" | "reflection-fix";

export type IngestDoc = {
  source: string;
  url: string;
  title: string;
  text: string;
  origin: Origin;
  hazardType?: string | null;
  region?: string | null;
  publishedAt?: string | null;
  /** null/undefined = never expires (guides). */
  expiresAt?: string | null;
};

export type IngestResult = {
  documents: number;
  unchanged: number;
  chunksAdded: number;
  chunksDeduped: number;
  embedded: number;
  embedModel?: string;
  /** Documents the injection guard cleaned before storing. */
  guarded?: { url: string; removed: number }[];
};

// ~800 tokens with ~100 overlap (≈4 chars/token).
const splitter = new RecursiveCharacterTextSplitter({ chunkSize: 3200, chunkOverlap: 400 });

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const normalise = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Upsert documents into the knowledge base: chunk, dedup by content hash,
 * index for full-text search, then embed any chunk lacking a vector for the
 * active embedding model.
 */
export async function ingestDocuments(docs: IngestDoc[]): Promise<IngestResult> {
  const result: IngestResult = { documents: 0, unchanged: 0, chunksAdded: 0, chunksDeduped: 0, embedded: 0 };
  const db = getDb();
  const findDoc = db.prepare("SELECT id, content_hash FROM documents WHERE url = ?");
  const chunkExists = db.prepare("SELECT 1 FROM chunks WHERE content_hash = ?");

  for (const raw of docs) {
    // Prompt-injection guard: the knowledge base never stores instruction-like text.
    const { value: doc, removed } = sanitizeFields(raw, ["title", "text"]);
    if (removed.length) {
      (result.guarded ??= []).push({ url: doc.url, removed: removed.length });
      console.warn(`[guard] ${doc.url}: removed ${removed.length} instruction-like passage(s) before ingesting`);
    }
    const text = doc.text.trim();
    if (text.length < 40) continue;
    const docHash = sha256(normalise(text));
    const existing = findDoc.get(doc.url) as { id: number; content_hash: string } | undefined;
    const fetchedAt = nowIso();

    if (existing && existing.content_hash === docHash) {
      db.prepare("UPDATE documents SET fetched_at = ?, expires_at = ?, title = ? WHERE id = ?").run(
        fetchedAt,
        doc.expiresAt ?? null,
        doc.title,
        existing.id,
      );
      result.unchanged++;
      continue;
    }

    const pieces = await splitter.splitText(text);

    tx((db) => {
      let docId: number;
      const meta = [
        doc.source,
        doc.title,
        doc.origin,
        doc.hazardType ?? null,
        doc.region ?? null,
        doc.publishedAt ?? null,
        fetchedAt,
        doc.expiresAt ?? null,
        docHash,
      ] as const;
      if (existing) {
        // Content changed: replace the old chunks.
        db.prepare("DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE document_id = ?)").run(existing.id);
        db.prepare("DELETE FROM chunks WHERE document_id = ?").run(existing.id);
        db.prepare(
          `UPDATE documents SET source=?, title=?, origin=?, hazard_type=?, region=?, published_at=?,
             fetched_at=?, expires_at=?, content_hash=?, superseded_at=NULL WHERE id=?`,
        ).run(...meta, existing.id);
        docId = existing.id;
      } else {
        const r = db
          .prepare(
            `INSERT INTO documents (source, title, origin, hazard_type, region, published_at, fetched_at, expires_at, content_hash, url)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(...meta, doc.url);
        docId = Number(r.lastInsertRowid);
      }

      const insertChunk = db.prepare(
        "INSERT INTO chunks (document_id, chunk_index, content, content_hash, token_estimate) VALUES (?, ?, ?, ?, ?)",
      );
      const insertFts = db.prepare("INSERT INTO chunks_fts (rowid, content, title) VALUES (?, ?, ?)");
      pieces.forEach((content, i) => {
        const h = sha256(normalise(content));
        if (chunkExists.get(h)) {
          result.chunksDeduped++;
          return;
        }
        const r = insertChunk.run(docId, i, content, h, Math.ceil(content.length / 4));
        insertFts.run(Number(r.lastInsertRowid), content, doc.title);
        result.chunksAdded++;
      });
    });
    result.documents++;
  }

  const emb = await backfillEmbeddings();
  result.embedded = emb.embedded;
  result.embedModel = emb.modelKey;
  return result;
}

/**
 * Embed every chunk that has no vector for the currently active embedding model.
 * Also used after switching between local and cloud embeddings.
 */
export async function backfillEmbeddings(batchSize = 64): Promise<{ embedded: number; modelKey?: string }> {
  const db = getDb();
  let embedded = 0;
  const modelKey = (await activeEmbedModelKey()) ?? undefined;
  if (!modelKey) return { embedded };
  let lastId = 0;

  for (;;) {
    const rows = db
      .prepare(
        `SELECT c.id, c.content, d.title FROM chunks c JOIN documents d ON d.id = c.document_id
         WHERE c.id > ? AND NOT EXISTS (
           SELECT 1 FROM chunk_embeddings e WHERE e.chunk_id = c.id AND e.model = ?)
         ORDER BY c.id LIMIT ?`,
      )
      .all(lastId, modelKey, batchSize) as { id: number; content: string; title: string }[];
    if (!rows.length) break;

    const res = await embed(
      rows.map((r) => `${r.title}\n\n${r.content}`),
      "document",
    );
    if (res.modelKey !== modelKey) {
      // Provider fell back mid-run; store what we got and let the next run finish the job.
      console.warn(`[ingest] embedding model changed mid-run (${modelKey} → ${res.modelKey}); stopping backfill`);
    }

    tx((db) => {
      const ins = db.prepare(
        "INSERT OR REPLACE INTO chunk_embeddings (chunk_id, model, dim, vector) VALUES (?, ?, ?, ?)",
      );
      rows.forEach((r, i) => {
        const v = res.vectors[i];
        ins.run(r.id, res.modelKey, v.length, new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      });
    });
    embedded += rows.length;
    lastId = rows[rows.length - 1].id;
    if (res.modelKey !== modelKey) break;
  }
  return { embedded, modelKey };
}
