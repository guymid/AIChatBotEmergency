import { ingestDocuments, type IngestDoc, type IngestResult } from "@/lib/rag/ingest";

/**
 * Auto-ingestion of research findings runs in parallel with the answer, so
 * the user never waits for it. The chat route awaits it (keyed by message id)
 * before closing the stream, so the AI Ops panel can show what was learned.
 */
type Pending = Promise<(IngestResult & { ms: number; urls: string[] }) | { error: string; ms: number; urls: string[] }>;
const g = globalThis as unknown as { __ingestQueue?: Map<string, Pending> };
const queue = (g.__ingestQueue ??= new Map());

export function queueIngest(key: string, docs: IngestDoc[]) {
  // Offline evals measure the knowledge base as it is; they must not extend it.
  if (!docs.length || process.env.EVAL_READONLY === "1") return;
  const t0 = performance.now();
  const urls = docs.map((d) => d.url);
  const p: Pending = ingestDocuments(docs)
    .then((r) => ({ ...r, ms: Math.round(performance.now() - t0), urls }))
    .catch((e) => {
      console.warn("[research] auto-ingest failed", e);
      return { error: (e as Error).message, ms: Math.round(performance.now() - t0), urls };
    });
  queue.set(key, p);
}

/** Wait for (and remove) the ingestion started for this key, if any. */
export async function takeIngest(key: string) {
  const p = queue.get(key);
  if (!p) return null;
  queue.delete(key);
  return p;
}
