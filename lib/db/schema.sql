-- SQLite schema (node:sqlite). Idempotent: safe to run on every start.
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ── Knowledge base ─────────────────────────────────────────────────────────
-- A fetched/ingested document (guide page, GDACS event, ReliefWeb report…)
CREATE TABLE IF NOT EXISTS documents (
  id            INTEGER PRIMARY KEY,
  source        TEXT NOT NULL,              -- e.g. ready.gov, who.int, gdacs, reliefweb
  url           TEXT NOT NULL UNIQUE,
  title         TEXT NOT NULL,
  origin        TEXT NOT NULL CHECK (origin IN ('seed','auto-research','reflection-fix')),
  hazard_type   TEXT,                       -- flood, earthquake, cyclone, … or NULL
  region        TEXT,                       -- country / area, NULL for general guides
  published_at  TEXT,
  fetched_at    TEXT NOT NULL,
  expires_at    TEXT,                       -- NULL = never expires (guides)
  content_hash  TEXT NOT NULL,
  superseded_at TEXT                        -- set when a newer/corrected doc replaces it
);
CREATE INDEX IF NOT EXISTS idx_documents_source  ON documents(source);
CREATE INDEX IF NOT EXISTS idx_documents_expires ON documents(expires_at);

CREATE TABLE IF NOT EXISTS chunks (
  id            INTEGER PRIMARY KEY,
  document_id   INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  chunk_index   INTEGER NOT NULL,
  content       TEXT NOT NULL,
  content_hash  TEXT NOT NULL UNIQUE,       -- dedup across all documents
  token_estimate INTEGER NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_chunks_document ON chunks(document_id);

-- Full-text index (keyword half of hybrid search). rowid = chunks.id
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  content, title, tokenize = 'porter unicode61'
);

-- One row per (chunk, embedding model): local and cloud embeddings have different
-- dimensions, so both can coexist and search uses whichever model is active.
CREATE TABLE IF NOT EXISTS chunk_embeddings (
  chunk_id   INTEGER NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  model      TEXT NOT NULL,
  dim        INTEGER NOT NULL,
  vector     BLOB NOT NULL,                 -- Float32Array bytes, L2-normalised
  PRIMARY KEY (chunk_id, model)
);

-- ── Live sources registry ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS sources (
  id              TEXT PRIMARY KEY,         -- gdacs, reliefweb, ready.gov, who.int
  name            TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('feed','guide')),
  url             TEXT NOT NULL,
  last_fetched_at TEXT,
  last_status     TEXT,                     -- ok | error: …
  item_count      INTEGER NOT NULL DEFAULT 0
);

-- ── Conversations ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS threads (
  id          TEXT PRIMARY KEY,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id          TEXT PRIMARY KEY,
  thread_id   TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content     TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);

-- One agent-graph run per assistant answer: what was classified, retrieved,
-- graded and cited. The reflection agent (phase 4) reloads failed exchanges from here.
CREATE TABLE IF NOT EXISTS runs (
  id              TEXT PRIMARY KEY,
  thread_id       TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id      TEXT NOT NULL,            -- assistant message id
  question        TEXT NOT NULL,
  route           TEXT,                     -- rag | safety | direct
  classification  TEXT,                     -- JSON
  retrieval       TEXT,                     -- JSON: hits with scores
  grade           TEXT,                     -- JSON
  citations       TEXT,                     -- JSON
  events          TEXT,                     -- JSON: full trace (minus tokens)
  total_ms        INTEGER,
  error           TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_runs_message ON runs(message_id);

-- Every model call, for the AI Ops panel and cost tracking.
CREATE TABLE IF NOT EXISTS llm_calls (
  id            INTEGER PRIMARY KEY,
  message_id    TEXT,                       -- assistant message it produced, if any
  purpose       TEXT NOT NULL,              -- answer | classify | grade | embed | …
  provider      TEXT NOT NULL,              -- local | openrouter
  model         TEXT NOT NULL,
  input_tokens  INTEGER,
  output_tokens INTEGER,
  latency_ms    INTEGER NOT NULL,
  error         TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_llm_calls_message ON llm_calls(message_id);
-- Phase 7 adds (see lib/db/index.ts migrations): thread_id, client (salted IP hash),
-- origin (web | web-eval | NULL for CLI work) and cost_usd, used by the cost cap.

-- ── Small key/value settings (e.g. the IP-hash salt) ─────────────────────
CREATE TABLE IF NOT EXISTS app_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ── Feedback & reflection memory (used from phase 4) ──────────────────────
CREATE TABLE IF NOT EXISTS feedback (
  id          INTEGER PRIMARY KEY,
  message_id  TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('explicit','implicit')),
  rating      INTEGER,                      -- 1 = 👍, -1 = 👎
  comment     TEXT,
  diagnosis   TEXT,                         -- retrieval-miss | stale-data | hallucination | misread-intent | tone-format
  status      TEXT NOT NULL DEFAULT 'new',  -- new | reflecting | resolved
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS lessons (
  id              INTEGER PRIMARY KEY,
  trigger_pattern TEXT NOT NULL,
  diagnosis       TEXT NOT NULL,
  rule            TEXT NOT NULL,
  feedback_id     INTEGER REFERENCES feedback(id) ON DELETE SET NULL,
  applied_count   INTEGER NOT NULL DEFAULT 0,
  last_applied_at TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Regression cases written by the reflection agent; phase 6 syncs them to a LangSmith dataset.
CREATE TABLE IF NOT EXISTS eval_cases (
  id            INTEGER PRIMARY KEY,
  question      TEXT NOT NULL,
  expected      TEXT NOT NULL,              -- what a correct answer must do / include / avoid
  reference_urls TEXT,                      -- JSON array of verifying sources
  diagnosis     TEXT,
  feedback_id   INTEGER REFERENCES feedback(id) ON DELETE SET NULL,
  origin        TEXT NOT NULL DEFAULT 'reflection',
  synced_at     TEXT,                       -- set when pushed to LangSmith
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS lesson_embeddings (
  lesson_id  INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  model      TEXT NOT NULL,
  dim        INTEGER NOT NULL,
  vector     BLOB NOT NULL,
  PRIMARY KEY (lesson_id, model)
);

-- ── Evals (phase 6) ─────────────────────────────────────────────────────────
-- One offline experiment (`npm run eval`); summary = JSON { metric: { mean, n } } plus latency percentiles.
CREATE TABLE IF NOT EXISTS eval_runs (
  id                   TEXT PRIMARY KEY,
  started_at           TEXT NOT NULL,
  finished_at          TEXT,
  status               TEXT NOT NULL DEFAULT 'running',   -- running | done | failed
  examples             INTEGER NOT NULL DEFAULT 0,
  git_sha              TEXT,
  answer_model         TEXT,                               -- provider/model that wrote most answers
  judge_model          TEXT,
  langsmith_experiment TEXT,
  langsmith_url        TEXT,
  summary              TEXT,                               -- JSON
  gate                 TEXT,                               -- JSON: comparison with the baseline
  error                TEXT
);

CREATE TABLE IF NOT EXISTS eval_results (
  id          INTEGER PRIMARY KEY,
  run_id      TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
  example_id  TEXT NOT NULL,
  category    TEXT,
  question    TEXT NOT NULL,
  reference   TEXT,
  answer      TEXT,
  route       TEXT,
  latency_ms  INTEGER,
  scores      TEXT NOT NULL,                               -- JSON: { key: { score, comment } }
  error       TEXT
);
CREATE INDEX IF NOT EXISTS idx_eval_results_run ON eval_results(run_id);

-- Sampled live traffic, judged in the background after the answer is sent.
CREATE TABLE IF NOT EXISTS online_evals (
  id            INTEGER PRIMARY KEY,
  run_id        TEXT NOT NULL,
  message_id    TEXT NOT NULL,
  question      TEXT NOT NULL,
  route         TEXT,
  groundedness  REAL,
  helpfulness   REAL,
  citation      REAL,
  comments      TEXT,                                      -- JSON
  judge_model   TEXT,
  latency_ms    INTEGER,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_online_evals_created ON online_evals(created_at);
