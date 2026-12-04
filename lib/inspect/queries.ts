import { getDb } from "@/lib/db";
import { graphMermaid } from "@/lib/agents/graph";
import { activeEmbedModelKey } from "@/lib/llm/router";
import { hybridSearch } from "@/lib/rag/search";
import { previewLessons } from "@/lib/memory/lessons";
import { ALLOWED_HOSTS } from "@/lib/sources/http";
import { lastRefresh } from "@/lib/sources/refresh";
import { nextScheduledRefresh } from "@/lib/sources/scheduler";
import type { NodeName, TraceEvent } from "@/lib/trace/events";
import { METRICS } from "@/lib/evals/evaluators";

/**
 * Read-only queries behind the AI Ops "Inspect" drawers
 * (GET /api/inspect/rag | lessons | feedback | sources | graph).
 */

const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
const STATUS_SQL = `CASE WHEN d.superseded_at IS NOT NULL THEN 'superseded'
  WHEN d.expires_at IS NOT NULL AND d.expires_at <= ${NOW} THEN 'expired' ELSE 'live' END`;

const json = <T>(s: unknown, fallback: T): T => {
  if (typeof s !== "string") return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};
const clampInt = (v: string | null, def: number, min: number, max: number) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

// ── RAG store ─────────────────────────────────────────────────────────────────

export async function ragDocuments(p: URLSearchParams) {
  const db = getDb();
  const embedModel = await activeEmbedModelKey();
  const where: string[] = [];
  const args: (string | number)[] = [];
  const q = p.get("q")?.trim();
  if (q) {
    where.push("(d.title LIKE ? OR d.url LIKE ? OR d.region LIKE ?)");
    args.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  for (const [param, col] of [
    ["origin", "d.origin"],
    ["source", "d.source"],
    ["hazard", "d.hazard_type"],
  ] as const) {
    const v = p.get(param);
    if (v) {
      where.push(`${col} = ?`);
      args.push(v);
    }
  }
  const status = p.get("status");
  if (status && ["live", "expired", "superseded"].includes(status)) {
    where.push(`${STATUS_SQL} = ?`);
    args.push(status);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const limit = 50;
  const page = clampInt(p.get("page"), 0, 0, 10_000);

  const total = (db.prepare(`SELECT COUNT(*) AS n FROM documents d ${whereSql}`).get(...args) as { n: number }).n;
  const documents = db
    .prepare(
      `SELECT d.id, d.source, d.url, d.title, d.origin, d.hazard_type AS hazardType, d.region,
              d.published_at AS publishedAt, d.fetched_at AS fetchedAt, d.expires_at AS expiresAt,
              d.superseded_at AS supersededAt, d.superseded_reason AS supersededReason, ${STATUS_SQL} AS status,
              (SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id) AS chunks,
              (SELECT COUNT(*) FROM chunks c JOIN chunk_embeddings e ON e.chunk_id = c.id AND e.model = ?
                 WHERE c.document_id = d.id) AS embedded
       FROM documents d ${whereSql}
       ORDER BY d.fetched_at DESC, d.id DESC LIMIT ? OFFSET ?`,
    )
    .all(embedModel ?? "", ...args, limit, page * limit);

  const facet = (col: string) =>
    db.prepare(`SELECT ${col} AS value, COUNT(*) AS n FROM documents d GROUP BY ${col} ORDER BY n DESC`).all() as {
      value: string | null;
      n: number;
    }[];
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS documents,
              (SELECT COUNT(*) FROM chunks) AS chunks,
              SUM(${STATUS_SQL} = 'live') AS live,
              SUM(${STATUS_SQL} = 'expired') AS expired,
              SUM(${STATUS_SQL} = 'superseded') AS superseded
       FROM documents d`,
    )
    .get();
  return {
    total,
    page,
    pageSize: limit,
    documents,
    totals,
    embedModel,
    facets: { origin: facet("d.origin"), source: facet("d.source"), hazard: facet("d.hazard_type"), status: facet(STATUS_SQL) },
  };
}

export function ragDocument(id: number) {
  const db = getDb();
  const doc = db
    .prepare(`SELECT d.*, ${STATUS_SQL} AS status FROM documents d WHERE d.id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  if (!doc) return null;
  const chunks = db
    .prepare(
      `SELECT c.id, c.chunk_index AS idx, c.content, c.token_estimate AS tokens, c.created_at AS createdAt,
              (SELECT group_concat(e.model, ', ') FROM chunk_embeddings e WHERE e.chunk_id = c.id) AS models
       FROM chunks c WHERE c.document_id = ? ORDER BY c.chunk_index`,
    )
    .all(id);
  // Runs that retrieved (or cited) any of this document's chunks.
  const ids = new Set((chunks as { id: number }[]).map((c) => c.id));
  const runs = (
    db.prepare("SELECT id, question, retrieval, citations, created_at FROM runs ORDER BY created_at DESC LIMIT 300").all() as {
      id: string;
      question: string;
      retrieval: string | null;
      citations: string | null;
      created_at: string;
    }[]
  )
    .map((r) => {
      const hits = json<{ hits?: { chunkId: number }[] }>(r.retrieval, {}).hits ?? [];
      const cites = json<{ chunkId: number }[]>(r.citations, []);
      return {
        id: r.id,
        question: r.question,
        createdAt: r.created_at,
        retrieved: hits.some((h) => ids.has(h.chunkId)),
        cited: cites.some((c) => ids.has(c.chunkId)),
      };
    })
    .filter((r) => r.retrieved || r.cited)
    .slice(0, 20);
  return { document: doc, chunks, runs };
}

/** "Test a query": the ranked hits retrieval would return now, plus lesson similarity. */
export async function ragTestQuery(query: string, k: number) {
  const [search, lessons] = await Promise.all([hybridSearch(query, { k, candidates: 40 }), previewLessons(query).catch(() => null)]);
  const docOf = getDb().prepare("SELECT document_id AS d FROM chunks WHERE id = ?");
  return {
    ...search,
    hits: search.hits.map((h) => ({
      ...h,
      documentId: (docOf.get(h.chunkId) as { d: number } | undefined)?.d ?? null,
      content: h.content.slice(0, 1200),
    })),
    lessons,
  };
}

// ── Lessons ───────────────────────────────────────────────────────────────────

export function lessonsList() {
  const db = getDb();
  const lessons = db
    .prepare(
      `SELECT l.id, l.trigger_pattern AS trigger, l.rule, l.diagnosis, l.applied_count AS appliedCount,
              l.last_applied_at AS lastAppliedAt, l.created_at AS createdAt, l.feedback_id AS feedbackId,
              f.kind AS feedbackKind, COALESCE(f.comment, f.complaint) AS complaint, r.question,
              (SELECT group_concat(e.model, ', ') FROM lesson_embeddings e WHERE e.lesson_id = l.id) AS models
       FROM lessons l
       LEFT JOIN feedback f ON f.id = l.feedback_id
       LEFT JOIN runs r ON r.message_id = f.message_id
       ORDER BY l.created_at DESC`,
    )
    .all();
  return { lessons, minScore: Number(process.env.LESSON_MIN_SCORE ?? 0.6), topK: 3 };
}

// ── Feedback log ──────────────────────────────────────────────────────────────

export function feedbackLog(p: URLSearchParams) {
  const db = getDb();
  const limit = clampInt(p.get("limit"), 100, 1, 500);
  const rows = db
    .prepare(
      `SELECT f.id, f.kind, f.rating, f.comment, f.complaint, f.diagnosis, f.status, f.created_at AS createdAt,
              f.message_id AS messageId, f.revised_message_id AS revisedMessageId, f.reflection,
              r.question, m.content AS answer, rm.content AS revisedAnswer,
              l.id AS lessonId, l.rule AS lessonRule,
              ec.id AS evalCaseId, ec.expected AS evalExpected
       FROM feedback f
       LEFT JOIN messages m ON m.id = f.message_id
       LEFT JOIN runs r ON r.message_id = f.message_id
       LEFT JOIN messages rm ON rm.id = f.revised_message_id
       LEFT JOIN lessons l ON l.id = f.lesson_id
       LEFT JOIN eval_cases ec ON ec.id = f.eval_case_id
       ORDER BY f.created_at DESC, f.id DESC LIMIT ?`,
    )
    .all(limit) as (Record<string, unknown> & { reflection: string | null })[];
  const stats = db
    .prepare(
      `SELECT COUNT(*) AS total, SUM(rating = 1) AS up, SUM(rating = -1) AS down,
              SUM(kind = 'implicit') AS implicit, SUM(lesson_id IS NOT NULL) AS lessons,
              SUM(revised_message_id IS NOT NULL) AS revised
       FROM feedback`,
    )
    .get();
  const diagnoses = db
    .prepare("SELECT diagnosis, COUNT(*) AS n FROM feedback WHERE diagnosis IS NOT NULL GROUP BY diagnosis ORDER BY n DESC")
    .all();
  return {
    stats,
    diagnoses,
    feedback: rows.map(({ reflection, ...r }) => ({ ...r, reflection: json<TraceEvent[]>(reflection, []) })),
  };
}

// ── Sources ───────────────────────────────────────────────────────────────────

export function sourcesOverview() {
  const db = getDb();
  const sources = db.prepare("SELECT * FROM sources ORDER BY kind, id").all();
  const bySource = db
    .prepare(
      `SELECT d.source, d.origin, ${STATUS_SQL} AS status, COUNT(*) AS documents, MAX(d.fetched_at) AS lastFetched
       FROM documents d GROUP BY d.source, d.origin, status ORDER BY d.source`,
    )
    .all();
  const recent = db
    .prepare(
      `SELECT d.id, d.source, d.title, d.url, d.origin, d.hazard_type AS hazardType, d.region,
              d.published_at AS publishedAt, d.fetched_at AS fetchedAt, d.expires_at AS expiresAt, ${STATUS_SQL} AS status
       FROM documents d WHERE d.expires_at IS NOT NULL ORDER BY COALESCE(d.published_at, d.fetched_at) DESC LIMIT 25`,
    )
    .all();
  return {
    sources,
    bySource,
    recent,
    allowList: ALLOWED_HOSTS,
    refresh: {
      last: lastRefresh(),
      nextAt: nextScheduledRefresh(),
      intervalMinutes: Number(process.env.FEED_REFRESH_MINUTES ?? 15),
    },
    reliefwebApi: Boolean(process.env.RELIEFWEB_APPNAME),
  };
}

// ── Agent graph ───────────────────────────────────────────────────────────────

const EDGE_LABELS: [from: string, to: string, label: string][] = [
  ["classify", "safety", "life-threatening"],
  ["classify", "answer", "small talk"],
  ["classify", "retrieve", "needs sources"],
  ["grade", "research", "insufficient"],
  ["grade", "answer", "sufficient"],
];

/** LangGraph's own Mermaid, with branch labels and the sub-agents drawn in. */
async function mermaidSource() {
  let src = await graphMermaid();
  for (const [a, b, label] of EDGE_LABELS) src = src.replace(`${a} -.-> ${b};`, `${a} -. ${label} .-> ${b};`);
  const extra = `
	subgraph RA[" research agent · ReAct "]
		direction LR
		t_kb[[search_knowledge_base]]
		t_gdacs[[gdacs_events]]
		t_rw[[reliefweb_reports]]
		t_page[[fetch_page]]
	end
	research -.- RA
	subgraph RF[" reflection agent · on 👎 or complaint "]
		direction LR
		rf_diag(diagnose) --> rf_inv(investigate · same tools) --> rf_fix(guarded fixes) --> rf_learn[(lesson + eval case)]
	end
	classify -. complaint .- RF
	classDef tool fill:#fff7ed,stroke:#fb923c,font-size:11px;
	classDef refl fill:#f5f3ff,stroke:#8b5cf6,font-size:11px;
	class t_kb,t_gdacs,t_rw,t_page tool;
	class rf_diag,rf_inv,rf_fix,rf_learn refl;
`;
  return src.trimEnd() + "\n" + extra;
}

const NODES: NodeName[] = ["classify", "safety", "retrieve", "grade", "research", "answer"];

export async function graphOverview() {
  const db = getDb();
  const runs = db.prepare("SELECT route, events, total_ms, error FROM runs ORDER BY created_at DESC LIMIT 200").all() as {
    route: string | null;
    events: string | null;
    total_ms: number | null;
    error: string | null;
  }[];
  const stats = Object.fromEntries(NODES.map((n) => [n, { visits: 0, errors: 0, totalMs: 0 }]));
  const routes: Record<string, number> = {};
  for (const r of runs) {
    routes[r.route ?? "unknown"] = (routes[r.route ?? "unknown"] ?? 0) + 1;
    for (const e of json<TraceEvent[]>(r.events, [])) {
      if (e.type !== "node_end" || !stats[e.node]) continue;
      const s = stats[e.node];
      s.visits++;
      s.totalMs += e.ms;
      if (e.error) s.errors++;
    }
  }
  const nodes = NODES.map((n) => ({
    node: n,
    visits: stats[n].visits,
    errors: stats[n].errors,
    avgMs: stats[n].visits ? Math.round(stats[n].totalMs / stats[n].visits) : null,
  }));
  const ms = runs.map((r) => r.total_ms).filter((v): v is number => v != null).sort((a, b) => a - b);
  const pct = (p: number) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor(p * ms.length))] : null);
  return {
    mermaid: await mermaidSource(),
    runs: runs.length,
    routes,
    nodes,
    latency: { p50: pct(0.5), p90: pct(0.9) },
    errors: runs.filter((r) => r.error).length,
  };
}

// ── Evals ─────────────────────────────────────────────────────────────────────

export function evalsOverview(p: URLSearchParams) {
  const db = getDb();
  const runs = (
    db
      .prepare(
        `SELECT id, started_at AS startedAt, finished_at AS finishedAt, status, examples, git_sha AS gitSha,
                answer_model AS answerModel, judge_model AS judgeModel, langsmith_experiment AS langsmithExperiment,
                langsmith_url AS langsmithUrl, summary, gate, error,
                (SELECT COUNT(*) FROM eval_results r WHERE r.run_id = e.id) AS completed
         FROM eval_runs e ORDER BY started_at DESC LIMIT 30`,
      )
      .all() as (Record<string, unknown> & { id: string; status: string; summary: string | null; gate: string | null })[]
  ).map((r) => ({ ...r, summary: json<unknown>(r.summary, null), gate: json<unknown>(r.gate, null) }));

  const runId = p.get("run") ?? runs.find((r) => r.status === "done")?.id ?? null;
  const results = runId
    ? (
        db
          .prepare(
            `SELECT example_id AS exampleId, category, question, reference, answer, route, latency_ms AS latencyMs, scores, error
             FROM eval_results WHERE run_id = ? ORDER BY id`,
          )
          .all(runId) as (Record<string, unknown> & { scores: string })[]
      ).map((r) => ({ ...r, scores: json<Record<string, { score: number; comment: string | null }>>(r.scores, {}) }))
    : [];

  const days = clampInt(p.get("days"), 14, 1, 90);
  const online = {
    rate: Number(process.env.ONLINE_EVAL_RATE ?? 0.2),
    totals: db
      .prepare(
        `SELECT COUNT(*) AS n, AVG(groundedness) AS groundedness, AVG(helpfulness) AS helpfulness, AVG(citation) AS citation
         FROM online_evals WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now', ?)`,
      )
      .get(`-${days} days`),
    daily: db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n, AVG(groundedness) AS groundedness,
                AVG(helpfulness) AS helpfulness, AVG(citation) AS citation
         FROM online_evals WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now', ?)
         GROUP BY day ORDER BY day`,
      )
      .all(`-${days} days`),
    recent: (
      db
        .prepare(
          `SELECT id, run_id AS runId, question, route, groundedness, helpfulness, citation, comments, judge_model AS judgeModel,
                  latency_ms AS latencyMs, created_at AS createdAt
           FROM online_evals ORDER BY created_at DESC LIMIT 25`,
        )
        .all() as (Record<string, unknown> & { comments: string | null })[]
    ).map((r) => ({ ...r, comments: json<Record<string, string>>(r.comments, {}) })),
    days,
  };
  return { runs, selectedRun: runId, results, online, metrics: METRICS };
}
