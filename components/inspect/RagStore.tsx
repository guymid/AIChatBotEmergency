"use client";

import { useState } from "react";
import { Empty, Loading, ORIGIN_STYLE, Pill, STATUS_STYLE, Stat, ago, fmt, inputCls, useInspect } from "./ui";

type Doc = {
  id: number;
  source: string;
  url: string;
  title: string;
  origin: string;
  hazardType: string | null;
  region: string | null;
  publishedAt: string | null;
  fetchedAt: string;
  expiresAt: string | null;
  supersededAt: string | null;
  supersededReason: string | null;
  status: "live" | "expired" | "superseded";
  chunks: number;
  embedded: number;
};
type Facet = { value: string | null; n: number };
type DocsResponse = {
  total: number;
  page: number;
  pageSize: number;
  documents: Doc[];
  totals: { documents: number; chunks: number; live: number; expired: number; superseded: number };
  embedModel: string | null;
  facets: Record<"origin" | "source" | "hazard" | "status", Facet[]>;
};
type DocDetail = {
  document: Record<string, string | null>;
  chunks: { id: number; idx: number; content: string; tokens: number; createdAt: string; models: string | null }[];
  runs: { id: string; question: string; createdAt: string; retrieved: boolean; cited: boolean }[];
};
type TestHit = {
  chunkId: number;
  title: string;
  source: string;
  url: string;
  origin: string;
  expiresAt: string | null;
  publishedAt: string | null;
  vectorScore?: number;
  vectorRank?: number;
  ftsRank?: number;
  rrf: number;
  content: string;
  documentId: number | null;
};
type TestResponse = {
  hits: TestHit[];
  embedModel: string | null;
  vectorCandidates: number;
  ftsCandidates: number;
  ftsQuery: string;
  ms: number;
  note?: string;
  lessons: { minScore: number; lessons: { id: number; rule: string; trigger: string; score: number; wouldApply: boolean }[] } | null;
};

function TestQuery({ onOpenDoc }: { onOpenDoc: (documentId: number) => void }) {
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const { data, error, loading } = useInspect<TestResponse>(query ? "rag" : null, `test=${encodeURIComponent(query)}&k=10`);

  return (
    <div className="rounded-md border border-blue-500/30 bg-blue-500/5 p-3">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(text.trim());
        }}
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Test a query — see exactly what retrieval would return (e.g. “flood in Bangladesh”)"
          className={`${inputCls} flex-1`}
        />
        <button type="submit" disabled={!text.trim()} className="rounded bg-blue-600 px-3 text-sm font-medium text-white disabled:opacity-40">
          Search
        </button>
      </form>
      {query && <Loading error={error} loading={loading} />}
      {query && data && !loading && (
        <div className="mt-2 space-y-2">
          <p className="text-[11px] text-black/55 dark:text-white/55">
            {data.ms} ms · vector: {data.vectorCandidates} candidates ({data.embedModel ?? "off"}) · keyword: {data.ftsCandidates}{" "}
            <code title="FTS5 query">{data.ftsQuery}</code> · fused with RRF (k=60) · expired & superseded excluded
            {data.note && <span className="text-amber-700 dark:text-amber-400"> · {data.note}</span>}
          </p>
          {data.hits.length === 0 ? (
            <Empty>No passages match.</Empty>
          ) : (
            <table className="w-full text-xs">
              <thead className="text-left text-black/50 dark:text-white/50">
                <tr>
                  <th className="w-6 font-normal">#</th>
                  <th className="font-normal">passage</th>
                  <th className="w-20 text-right font-normal" title="cosine similarity (vector rank)">vector</th>
                  <th className="w-12 text-right font-normal" title="BM25 rank">kw</th>
                  <th className="w-14 text-right font-normal" title="reciprocal rank fusion">rrf</th>
                </tr>
              </thead>
              <tbody>
                {data.hits.map((h, i) => (
                  <tr key={h.chunkId} className="border-t border-black/5 align-top dark:border-white/5">
                    <td className="py-1 tabular-nums">{i + 1}</td>
                    <td className="py-1 pr-2">
                      <button onClick={() => setOpen(open === h.chunkId ? null : h.chunkId)} className="text-left font-medium hover:underline">
                        {h.title}
                      </button>{" "}
                      <span className="text-black/45 dark:text-white/45">
                        · {h.source} · chunk #{h.chunkId}
                      </span>{" "}
                      <Pill className={ORIGIN_STYLE[h.origin]}>{h.origin}</Pill>{" "}
                      {h.documentId && (
                        <button onClick={() => onOpenDoc(h.documentId!)} className="text-[11px] text-blue-700 hover:underline dark:text-blue-300">
                          document →
                        </button>
                      )}
                      <p className={`mt-0.5 whitespace-pre-wrap text-black/70 dark:text-white/70 ${open === h.chunkId ? "" : "line-clamp-2"}`}>
                        {h.content}
                      </p>
                    </td>
                    <td className="py-1 text-right tabular-nums">
                      {h.vectorScore !== undefined ? (
                        <>
                          {h.vectorScore.toFixed(3)} <span className="text-black/40 dark:text-white/40">#{h.vectorRank}</span>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="py-1 text-right tabular-nums">{h.ftsRank ? `#${h.ftsRank}` : "—"}</td>
                    <td className="py-1 text-right tabular-nums">{h.rrf.toFixed(4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {data.lessons && data.lessons.lessons.length > 0 && (
            <div className="text-xs">
              <p className="font-semibold">Lessons for this query (candidates if similarity ≥ {data.lessons.minScore}, top 3; the grader confirms which apply)</p>
              <ul className="mt-0.5 space-y-0.5">
                {data.lessons.lessons.slice(0, 5).map((l) => (
                  <li key={l.id} className={l.wouldApply ? "" : "opacity-50"}>
                    <span className="tabular-nums">{l.score.toFixed(3)}</span> {l.wouldApply ? "✓" : "✗"} <b>#{l.id}</b> {l.rule}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function DocumentDetail({ id, onBack }: { id: number; onBack: () => void }) {
  const { data, error, loading } = useInspect<DocDetail>("rag", `doc=${id}`);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const d = data?.document;
  return (
    <div className="space-y-3">
      <button onClick={onBack} className="text-sm text-blue-700 hover:underline dark:text-blue-300">
        ← all documents
      </button>
      <Loading error={error} loading={loading} />
      {d && data && (
        <>
          <div>
            <h3 className="text-base font-semibold">{d.title}</h3>
            <a href={d.url ?? "#"} target="_blank" rel="noopener noreferrer" className="text-xs break-all text-blue-700 hover:underline dark:text-blue-300">
              {d.url}
            </a>
          </div>
          <dl className="grid grid-cols-[auto_1fr_auto_1fr] gap-x-3 gap-y-1 text-xs">
            <dt className="text-black/50 dark:text-white/50">status</dt>
            <dd>
              <Pill className={STATUS_STYLE[d.status ?? ""]}>{d.status}</Pill>
              {d.superseded_reason && <span className="ml-1">{d.superseded_reason}</span>}
            </dd>
            <dt className="text-black/50 dark:text-white/50">origin</dt>
            <dd>
              <Pill className={ORIGIN_STYLE[d.origin ?? ""]}>{d.origin}</Pill>
            </dd>
            <dt className="text-black/50 dark:text-white/50">source</dt>
            <dd>{d.source}</dd>
            <dt className="text-black/50 dark:text-white/50">hazard / region</dt>
            <dd>
              {d.hazard_type ?? "—"} / {d.region ?? "—"}
            </dd>
            <dt className="text-black/50 dark:text-white/50">published</dt>
            <dd>{fmt(d.published_at)}</dd>
            <dt className="text-black/50 dark:text-white/50">fetched</dt>
            <dd>{fmt(d.fetched_at)}</dd>
            <dt className="text-black/50 dark:text-white/50">expires</dt>
            <dd>{d.expires_at ? `${fmt(d.expires_at)} (${ago(d.expires_at)})` : "never (evergreen guide)"}</dd>
            <dt className="text-black/50 dark:text-white/50">content hash</dt>
            <dd className="truncate font-mono" title={d.content_hash ?? ""}>
              {d.content_hash?.slice(0, 16)}…
            </dd>
          </dl>

          <div>
            <h4 className="mb-1 text-xs font-semibold">Used in recent runs ({data.runs.length})</h4>
            {data.runs.length === 0 ? (
              <p className="text-xs text-black/50 dark:text-white/50">Not retrieved by any of the last 300 runs.</p>
            ) : (
              <ul className="space-y-0.5 text-xs">
                {data.runs.map((r) => (
                  <li key={r.id}>
                    {r.cited ? <Pill className="bg-blue-600 text-white">cited</Pill> : <Pill className="bg-zinc-300 text-zinc-800">retrieved</Pill>}{" "}
                    “{r.question}” <span className="text-black/45 dark:text-white/45">· {ago(r.createdAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <h4 className="mb-1 text-xs font-semibold">Chunks ({data.chunks.length})</h4>
            <ol className="space-y-2">
              {data.chunks.map((c) => {
                const isOpen = expanded.has(c.id);
                return (
                  <li key={c.id} className="rounded border border-black/10 p-2 text-xs dark:border-white/10">
                    <div className="mb-1 flex flex-wrap gap-x-2 text-black/50 dark:text-white/50">
                      <b className="text-black/80 dark:text-white/80">#{c.id}</b>
                      <span>part {c.idx + 1}</span>
                      <span>~{c.tokens} tokens</span>
                      <span>vectors: {c.models ?? <span className="text-amber-700 dark:text-amber-400">none yet</span>}</span>
                      <button
                        className="ml-auto text-blue-700 hover:underline dark:text-blue-300"
                        onClick={() =>
                          setExpanded((s) => {
                            const n = new Set(s);
                            if (isOpen) n.delete(c.id);
                            else n.add(c.id);
                            return n;
                          })
                        }
                      >
                        {isOpen ? "collapse" : "expand"}
                      </button>
                    </div>
                    <p className={`whitespace-pre-wrap ${isOpen ? "" : "line-clamp-3"}`}>{c.content}</p>
                  </li>
                );
              })}
            </ol>
          </div>
        </>
      )}
    </div>
  );
}

export function RagStore() {
  const [filters, setFilters] = useState({ q: "", origin: "", source: "", hazard: "", status: "" });
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [docId, setDocId] = useState<number | null>(null);

  const qs = new URLSearchParams(
    Object.entries({ ...filters, page: String(page) }).filter(([, v]) => v !== "" && v !== "0"),
  ).toString();
  const { data, error, loading } = useInspect<DocsResponse>("rag", qs);

  if (docId !== null) return <DocumentDetail id={docId} onBack={() => setDocId(null)} />;

  const set = (k: keyof typeof filters, v: string) => {
    setPage(0);
    setFilters((f) => ({ ...f, [k]: v }));
  };
  const select = (k: "origin" | "source" | "hazard" | "status", label: string) => (
    <select value={filters[k]} onChange={(e) => set(k, e.target.value)} className={inputCls} aria-label={label}>
      <option value="">{label}: all</option>
      {data?.facets[k]
        .filter((f) => f.value)
        .map((f) => (
          <option key={f.value} value={f.value!}>
            {f.value} ({f.n})
          </option>
        ))}
    </select>
  );

  return (
    <div className="space-y-3">
      {data && (
        <div className="grid grid-cols-5 gap-2">
          <Stat label="documents" value={data.totals.documents} />
          <Stat label="chunks" value={data.totals.chunks} />
          <Stat label="live" value={data.totals.live} hint="searchable now" />
          <Stat label="expired" value={data.totals.expired} hint="live items past expiry; purged a week later" />
          <Stat label="superseded" value={data.totals.superseded} hint="replaced by a verified reflection fix" />
        </div>
      )}

      <TestQuery onOpenDoc={setDocId} />

      <div className="flex flex-wrap gap-2">
        <form
          className="flex flex-1 gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            set("q", search.trim());
          }}
        >
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by title, URL or region"
            className={`${inputCls} min-w-40 flex-1`}
          />
        </form>
        {select("origin", "origin")}
        {select("source", "source")}
        {select("hazard", "hazard")}
        {select("status", "status")}
      </div>

      <Loading error={error} loading={loading && !data} />
      {data && (
        <>
          <p className="text-[11px] text-black/55 dark:text-white/55">
            {data.total} document{data.total === 1 ? "" : "s"} · vectors shown for the active model ({data.embedModel ?? "none"})
          </p>
          {data.documents.length === 0 ? (
            <Empty>No documents match these filters.</Empty>
          ) : (
            <table className={`w-full text-xs ${loading ? "opacity-60" : ""}`}>
              <thead className="text-left text-black/50 dark:text-white/50">
                <tr>
                  <th className="font-normal">document</th>
                  <th className="font-normal">origin</th>
                  <th className="font-normal">hazard · region</th>
                  <th className="font-normal">status</th>
                  <th className="text-right font-normal" title="chunks (with vectors for the active model)">chunks</th>
                  <th className="text-right font-normal">fetched</th>
                </tr>
              </thead>
              <tbody>
                {data.documents.map((d) => (
                  <tr
                    key={d.id}
                    onClick={() => setDocId(d.id)}
                    className="cursor-pointer border-t border-black/5 align-top hover:bg-black/5 dark:border-white/5 dark:hover:bg-white/5"
                  >
                    <td className="max-w-0 py-1 pr-2">
                      <div className="truncate font-medium" title={d.title}>
                        {d.title}
                      </div>
                      <div className="truncate text-black/45 dark:text-white/45">{d.source}</div>
                    </td>
                    <td className="py-1 pr-2">
                      <Pill className={ORIGIN_STYLE[d.origin]}>{d.origin}</Pill>
                    </td>
                    <td className="py-1 pr-2">
                      {d.hazardType ?? "—"}
                      {d.region ? ` · ${d.region}` : ""}
                    </td>
                    <td className="py-1 pr-2">
                      <Pill className={STATUS_STYLE[d.status]} title={d.supersededReason ?? (d.expiresAt ? `expires ${fmt(d.expiresAt)}` : "never expires")}>
                        {d.status}
                      </Pill>
                      {d.status === "live" && d.expiresAt && <div className="text-[10px] text-black/45 dark:text-white/45">exp. {ago(d.expiresAt)}</div>}
                    </td>
                    <td className="py-1 text-right tabular-nums">
                      {d.chunks}
                      {d.embedded < d.chunks && <span className="text-amber-700 dark:text-amber-400"> ({d.embedded})</span>}
                    </td>
                    <td className="py-1 text-right whitespace-nowrap text-black/55 dark:text-white/55">{ago(d.fetchedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {data.total > data.pageSize && (
            <div className="flex items-center justify-end gap-2 text-xs">
              <button disabled={page === 0} onClick={() => setPage((p) => p - 1)} className="rounded border px-2 py-0.5 disabled:opacity-40">
                ← prev
              </button>
              <span>
                page {page + 1} / {Math.ceil(data.total / data.pageSize)}
              </span>
              <button
                disabled={(page + 1) * data.pageSize >= data.total}
                onClick={() => setPage((p) => p + 1)}
                className="rounded border px-2 py-0.5 disabled:opacity-40"
              >
                next →
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
