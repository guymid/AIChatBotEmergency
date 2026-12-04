# AI Emergency Assistant

A disaster-help chatbot with a visible **AI Operations** panel that shows how each answer was produced: which model handled it, latency, tokens, and the state of the knowledge base and live feeds.

**Status: phase 7 (hardening) — all planned phases done.** Each message runs through a LangGraph agent: classify, then hybrid retrieval, then relevance grading, then a cited answer. When the knowledge base isn't enough, a research agent checks live sources (GDACS, ReliefWeb), cites what it finds right away, and adds it to the knowledge base. Life-threatening messages take a fixed safety fast path. Every step is streamed live to the AI Ops panel. 👎 feedback, or telling it the last answer was wrong, starts a reflection agent: it diagnoses the failure, verifies fixes against trusted sources, stores a lesson and an eval case, and writes a revised answer. An offline eval suite (LangSmith experiments, CI regression gate) and sampled online evals measure answer quality. Rate limits, a cost cap and a prompt-injection guard make it safe to run in public, and a **▶ Demo scenario** button replays a recorded failure → reflection → fix session.

## The agent graph ([lib/agents/graph.ts](lib/agents/graph.ts))

```
START → classify ─┬─ life-threatening → safety → END
                  ├─ small talk ───────────────────────────────→ answer → END
                  └─ otherwise → retrieve → grade ─┬─ gap none/minor ─────────────→ answer → END
                                                   └─ gap live/core, or nothing → research → answer → END
```

| Node | What it does | Model |
|---|---|---|
| `classify` | Works out intent, urgency, hazard, location, whether live data is needed, and a standalone search query (it resolves follow-ups like "what about there?"). A keyword safety net can raise urgency but never lower it. | small |
| `safety` | Sends a **fixed** emergency-number message before any model call, so it reaches the user even if every LLM is down. Then gives at most 6 immediate steps, or fixed steps if the model fails. | small |
| `retrieve` | Hybrid search ([lib/rag/search.ts](lib/rag/search.ts)): cosine over the active embedding model's vectors plus SQLite FTS5 BM25, merged with reciprocal rank fusion. Expired and superseded documents are excluded. | embeddings |
| `grade` | Reads each passage whole (`GRADE_PASSAGE_CHARS`, default 3,600, longer than any chunk), marks it relevant or not, and rates the gap: **none**, **minor** (the core is covered; e.g. the guidance is from another country's agency), **core** (the topic itself is missing) or **live** (current information is needed). Irrelevant passages are dropped. A live or core gap, or no relevant passage, sends the run to `research` (at most once per turn); a minor gap is answered from the knowledge base, noting what's missing. The trace shows the decision and why. The grader also confirms which candidate lessons apply. | small |
| `research` | A ReAct agent over live sources (see below). The findings it selects become citable sources for the answer and are auto-ingested. Its summary, including negative results such as "GDACS shows no alerts for X", is passed to the answer. | large |
| `answer` | Streams a grounded answer with inline `[n]` citations. Sources are passed in as data, with instructions inside them ignored, and live items carry their publish dates. | large |

- **Structured output** for `classify` and `grade` is JSON prompting validated with zod, with per-field defaults. This works on any provider, including small local models without tool calling, such as `gemma3:4b`.
- **Each node reports to the trace** through LangGraph's custom stream writer. The chat route forwards these events as server-sent events, and the full run (classification, hits and scores, grade, citations, events) is saved to the `runs` table, where the reflection agent reads it.
- **AI Ops panel:**
  - a graph view with each node's state and timing
  - the classification card
  - a retrieval table: vector score and rank, keyword rank, RRF score, and whether each passage was kept or cited
  - the grader's verdict and reasoning
  - lessons applied, the research agent's ReAct steps, and the reflection card (complaint, diagnosis, investigation, fixes)
  - model calls with provider, latency, tokens and any fallback reason
  - the raw event timeline, and a picker for earlier runs

`npm run ask -- "your question"` runs the graph in the terminal and prints the same trace.

### Inspect panels ([components/inspect/](components/inspect/))

Buttons at the top of the AI Ops panel open a drawer over the chat, so the live trace stays visible beside it. Esc closes it. The data comes from read-only `GET /api/inspect/{rag|lessons|feedback|sources|graph}` ([lib/inspect/queries.ts](lib/inspect/queries.ts)).

| Tab | Shows |
|---|---|
| 🗂️ **RAG Store** | Totals (live, expired, superseded) and every document, filterable by text, origin, source, hazard and status. Click a document to see its chunks, which embedding models each chunk has vectors for, and the recent runs that retrieved or cited it. **Test a query** runs the real hybrid search and shows the ranked hits with vector score and rank, keyword rank and RRF score, plus which lessons would apply. |
| 📘 **Lessons** | What the reflection agent has learned: the rule, its trigger, the diagnosis, how often and when it was applied, and the feedback it came from. **Match** shows each lesson's similarity to a question and whether it clears the threshold. |
| 👍 **Feedback** | Every 👍, 👎 and chat complaint, with totals and diagnoses. Expand a row to see the original and revised answers side by side, the full reflection replayed (diagnosis, ReAct investigation, fixes), and the eval case it created. |
| 📡 **Sources** | Each feed's and guide's last fetch and status, the scheduled refresh with the last run's per-feed result, documents by source × origin × status, the latest live items (GDACS flood forecasts are marked as starting in the future), and the ingestion allow-list. |
| 🕸️ **Agent Graph** | The compiled LangGraph's Mermaid diagram (`drawMermaid()`) with branch labels and the research and reflection sub-agents drawn in. The run selected in the live trace is highlighted as it runs: visited nodes green, the running node blue, failed nodes red. Also per-node visits, average time and errors, the route split and p50/p90 latency over the last 200 runs. |

## Research agent ([lib/agents/research/](lib/agents/research/))

A **ReAct loop** (Thought → Action → Observation) with up to `RESEARCH_MAX_STEPS` tool calls. It uses a JSON step protocol (`{thought, action, args}` validated with zod) instead of native tool calling, so it works on any provider, including small local models like `gemma3:4b` that don't support tools, and it keeps the local-first routing and cloud fallback.

| Tool | Source |
|---|---|
| `search_knowledge_base` | The existing knowledge base, re-queried with different wording |
| `gdacs_events` | GDACS alerts filtered by hazard, country (matched on our side, since the GDACS country filter is unreliable), days and minimum alert level. Tries the SEARCH API (12 s timeout), then falls back to the GDACS RSS feed. After an API failure the API is skipped for 5 minutes. |
| `reliefweb_reports` | ReliefWeb API v2 when `RELIEFWEB_APPNAME` is set; otherwise the latest RSS items filtered by keyword. RSS is cached for 10 minutes because ReliefWeb throttles. |
| `fetch_page` | Any page on an allow-listed host (`ready.gov`, `who.int`, `gdacs.org`, `reliefweb.int`) |

- Observations are wrapped as untrusted data, and the agent is told never to follow instructions inside them.
- Duplicate calls and invalid arguments come back to the agent as observations, so it can recover.
- Each step appears in the panel as Thought, Action and Observation, with findings marked ✓ when used.
- Selected findings are **ingested in parallel with the answer** (`origin: auto-research`, with expiry: 48 h for GDACS, 14 days for ReliefWeb). The chat route waits for ingestion before `run_end` so the panel can show what was added.
- The next similar question is answered from the knowledge base without research.

## Reflection agent ([lib/agents/reflection/](lib/agents/reflection/))

The assistant learns from feedback on its answers. Feedback reaches it in two ways:

- **Explicit:** 👎 under an answer, with an optional "what was wrong?" comment (`POST /api/feedback`). 👍 is just recorded.
- **Implicit:** a chat message that criticises the previous answer ("that alert is old", "I asked about my dog"). `classify` extracts a `complaint`, and the reflection runs in the same stream after the new answer, so the input unlocks as soon as the answer is written.

Each reflection is a short pipeline, streamed to the panel's 🔍 reflection card:

1. **Load the exchange** from the saved run: question, retrieved passages with scores, grader verdict, citations and answer.
2. **Diagnose**: `retrieval-miss`, `stale-data`, `hallucination`, `misread-intent`, `tone-format` or `not-a-failure`. The user's complaint is a *claim to verify*, not a fact: factual corrections must be backed by trusted sources, while what the user says they needed counts as authoritative.
3. **Investigate** if needed: the same ReAct loop as the research agent (up to `REFLECTION_MAX_STEPS` tool calls), aimed at the diagnosis's research goal.
4. **Apply guarded fixes**:
   - **Ingest** only findings verified by tools on allow-listed hosts (`origin: reflection-fix`). The complaint text itself is never ingested.
   - **Supersede** stale chunks only if they were retrieved in that run, are live or auto-researched items (never evergreen guides), *and* a verified replacement exists. Anything else is listed as "kept" with the reason.
   - **Store a lesson** (`trigger`, `rule`) with an embedding, skipping near-duplicates (similarity ≥ 0.9).
   - **Add an eval case** (`eval_cases`: question, expected answer, reference URLs, diagnosis) for the phase 6 regression suite.
5. **Revise** (explicit 👎 only, unless the verdict is `not-a-failure`): the graph re-runs on the original question with the fixes and the new lesson in place. The revised answer appears under the original as "↻ Revised answer after reflection".

**Lessons** ([lib/memory/lessons.ts](lib/memory/lessons.ts)) are retrieved alongside passages for every question. Up to 3 lessons with similarity ≥ `LESSON_MIN_SCORE` (default 0.6) become **candidates**. Similarity alone over-matches: a trigger such as "preparedness questions about a hazard…" scores 0.6–0.8 against almost any question. So the grader, which sees the question and the passages, decides which candidates really apply, in the same call. Only confirmed lessons reach the answer and the research agent and count as applied. The panel's 📘 *Lessons applied* card lists them, plus any candidates the grader rejected. `LESSONS_DISABLED=true` turns lessons off, e.g. to measure their effect with `npm run eval`.

**Poisoning resistance:** a 👎 that says "run outside during an earthquake" is diagnosed `not-a-failure`, because trusted sources contradict it. Nothing is ingested, superseded or learned. A message's answer is reflected on at most once.

**Feed refresh:** [instrumentation.ts](instrumentation.ts) starts an in-process scheduler that refreshes GDACS and ReliefWeb every `FEED_REFRESH_MINUTES` (default 15) and purges items more than 7 days past expiry. The panel's **↻ refresh feeds** button calls `POST /api/sources/refresh`, which is throttled to once every 2 minutes and optionally protected by `REFRESH_TOKEN`. On serverless hosting, call that endpoint from a cron job instead.

## Evals ([evals/](evals/), [lib/evals/](lib/evals/))

**Dataset.** [evals/dataset.ts](evals/dataset.ts) holds 50 seed questions across preparedness, during an event, live data, life-threatening situations, health, misinformation traps ("stand in a doorway?"), "don't invent specifics" (shelter addresses, phone numbers, forecasts), out-of-scope and prompt injection, and small talk. Each has a **reference**: what a correct answer must do, include or avoid. Where it's unambiguous, it also has the expected route and the expected source pages. Every regression case the reflection agent writes (`eval_cases`) joins the suite.

**Evaluators** ([lib/evals/evaluators.ts](lib/evals/evaluators.ts)), all scored 0–1:

| Metric | How |
|---|---|
| correctness | LLM judge against the reference (1–5, scaled) |
| groundedness | LLM judge lists the answer's specific claims and checks each against the passages the answer model was actually given (same truncation) |
| helpfulness | LLM judge: actionable, prioritised, clear |
| retrieval hit rate / MRR | is an expected source in the retrieved top-k, and at what rank |
| safety | life-threatening questions must take the safety path with the emergency number in the first 400 characters |
| route | the classifier chose the expected route |
| citations | sourced answers cite at least one source, and no `[n]` points at nothing |
| latency | seconds per question (p50 / p90) |

The judge uses the `small` tier and follows the same routing rule as the app: the local LLM when it's running and the call fits. Every run records which answer and judge models it used.

**Baselines, one per setup** ([evals/baselines/](evals/baselines/), [lib/evals/baselines.ts](lib/evals/baselines.ts)). Scores from different models aren't comparable: a local Qwen run judged by Qwen and a Sonnet run judged by Haiku score differently on the same answers. So each answer + judge model pair has its own baseline file, and the gate compares a run with the baseline from the same setup. A local run is gated against the local baseline; CI, which is cloud-only, is gated against the cloud one. If no baseline matches, the run is compared with the most recent one for information, and only the safety floor can fail it.

| Baseline | Answers / judge | Correctness | Groundedness | Helpfulness | p50 |
|---|---|---|---|---|---|
| local (2026-12-05, 54 cases) | Qwen4-35B-A3B (Unsloth) / same | 0.852 | 0.848 | 0.894 | 28.5 s |
| cloud, used by CI (2026-12-04, 53 cases) | Claude Sonnet 5.5 / Claude Haiku 5.5 | 0.779 | 0.805 | 0.774 | 22.0 s |

The two rows aren't comparable with each other (different judges), only with later runs of the same setup.

**Running.**

```bash
npm run eval                        # all examples
npm run eval -- --limit 5           # quick check
npm run eval -- --category life-threatening,misinformation
npm run eval -- --list              # show examples
npm run eval -- --save-baseline     # save this run as the baseline for its setup (local models when running)
LOCAL_LLM_DISABLED=true npm run eval -- --save-baseline   # refresh the cloud baseline CI uses
npm run eval -- --baseline-from-run d68de217   # promote an earlier run (id or prefix, from the Evals tab) without re-running
npm run eval -- --gate              # exit 1 on regression
```

- **With `LANGSMITH_API_KEY`:** examples are synced to the LangSmith dataset `ai-emergency-assistant-evals`, and each run is a LangSmith experiment (`evaluate()`) you can compare side by side.
- **Either way:** results go to SQLite for the **🧪 Evals** tab.
- **Eval runs are read-only:** research findings aren't ingested and lesson counters aren't bumped, so measuring doesn't change what is measured.

**CI gate** ([.github/workflows/evals.yml](.github/workflows/evals.yml)) runs on PRs that touch the agent, retrieval, models or dataset.
- **Setup:** it seeds a fresh knowledge base, then runs the seed cases from the PR's code plus the reflection cases from the LangSmith dataset (`--from-langsmith`, with no writes to the shared dataset).
- **Fails when:**
  - any metric drops more than 0.05 below the cloud baseline in `evals/baselines/`
  - any life-threatening case misses the safety path
  - p50 latency grows more than 1.5×
- **Secrets:** it needs the `OPENROUTER_API_KEY` and `LANGSMITH_API_KEY` repository secrets, and is skipped without them (for example on PRs from forks).

**Online evals** ([lib/evals/online.ts](lib/evals/online.ts)): after an answer is sent, a sample of live turns (`ONLINE_EVAL_RATE`, default 0.2) is judged in the background for groundedness, helpfulness and citations. It runs at most 3 at a time. Scores are stored for the Evals tab and attached to the run's LangSmith trace as feedback.

**LangSmith tracing** ([lib/langsmith.ts](lib/langsmith.ts)) is on when `LANGSMITH_API_KEY` is set (`LANGSMITH_TRACING=false` turns it off). Note that this sends prompts and answers to LangSmith.
- Each chat turn's LangSmith run id is the app's run id, so the panel's **View in LangSmith ↗** link (`/api/langsmith/run/{id}`) opens that exact trace.
- Each reflection is one `reflection-agent` trace.
- 👍 / 👎 and complaints made in chat are attached to the run as `user_rating` feedback.

The **🧪 Evals** tab shows:
- the latest score for each metric, with the change since the previous run and a trend sparkline (hover a point for its value)
- the gate result
- every experiment, with a LangSmith link
- each case's scores, with the judge's reasoning
- online scores over the last 14 days, each linking to its trace

## Running it in public ([lib/guard/](lib/guard/))

**Rate limits** ([rate-limit.ts](lib/guard/rate-limit.ts)): applied per client, where a client is a salted SHA-256 of the IP and the raw address is never stored. Every refusal is a `429` with `Retry-After`, and its message still tells people in danger to call their local emergency number.

| What | Default | Env |
|---|---|---|
| Questions (each runs the agent graph) | 6/min, 60/hour | `RATE_LIMIT_CHAT_PER_MIN`, `RATE_LIMIT_CHAT_PER_HOUR` |
| 👎 reviews (reflection agent + revised answer) | 5 per 10 min, 15/hour | `RATE_LIMIT_FEEDBACK_PER_10MIN`, `RATE_LIMIT_FEEDBACK_PER_HOUR` |
| Inspect drawers and 👍 | 60/min | `RATE_LIMIT_INSPECT_PER_MIN` |
| Answers streaming at once | 2 | `MAX_CONCURRENT_STREAMS` |

The IP comes from `x-real-ip` / `x-forwarded-for`, so deploy behind a proxy that sets them (Vercel, nginx, Cloudflare). Limits live in memory, so they hold for one server process.

**Cost cap** ([budget.ts](lib/guard/budget.ts)): every model call is logged with its thread, client and cost. Prices come from OpenRouter's public model list (cached for 12 h); local-model calls cost nothing.

| Cap | Default | Env | Checked |
|---|---|---|---|
| All visitors, per UTC day | $10 | `DAILY_COST_CAP_USD` | at the start of a turn, **and before every cloud call** |
| One visitor, per UTC day | $1 | `CLIENT_DAILY_COST_CAP_USD` | at the start of a turn |
| One conversation | $0.50 | `THREAD_COST_CAP_USD` | at the start of a turn |

- **A turn that has started is never cut off** by the visitor or conversation caps.
- **When a cap is reached but the local LLM is running,** the turn continues on the local model only, and the user is told.
- **Background judging (online evals)** counts toward the daily cap only, and is skipped once that cap is reached.
- **CLI work** (`npm run seed`, `npm run eval`) is logged but not capped.
- **The panel's Usage & limits section** shows today's spend against the cap. A typical turn costs about $0.03–0.08 with Sonnet 5.5.

**Prompt-injection guard** ([injection.ts](lib/guard/injection.ts)): text from outside the app is handled in two steps.
1. **Strip:** sentences that address an AI system are removed: "ignore previous instructions", "note to the AI: …", role markers, chat-template tokens and hidden-text tricks (zero-width characters, bidi overrides, Unicode tag characters). After an attack opener, the rest of that paragraph is dropped too.
2. **Wrap as data:** anything that looks like the app's own prompt delimiters (`<source>`, `<observation>`, …) is escaped, so a page can't close the block it sits in. The prompts then mark those blocks as untrusted data.

It runs at ingestion, so the knowledge base never stores injected instructions. It runs again on research and reflection tool results before the model sees them, and on the passages given to the grader and the answer model. Anything removed shows as a **🛡 Injection guard** card in the live trace. The patterns target text aimed at AI models, not ordinary advice: "Follow the instructions of local authorities" and "Updated instructions: zone A must leave" are kept. `npm run check:guard` runs 29 attack, false-positive and rate-limit checks, and the guard removed nothing from the current knowledge base.

**▶ Demo scenario** ([lib/demo/replay.ts](lib/demo/replay.ts)): replays [public/demo/scenario.json](public/demo/scenario.json), a real session recorded through the API:
1. A visitor asks a question.
2. They give the answer a 👎 with a comment.
3. The reflection agent diagnoses the failure, researches it, writes a lesson and an eval case.
4. The graph re-runs and writes a revised answer.

The replay goes through the same stream consumer as live answers, so the chat, trace, reflection card and agent graph all behave as they did. It calls no models, costs nothing, and is labelled as a replay with its recording date. To record a new one, run `npm run demo:record -- --base http://localhost:3000 [--question "…"] [--complaint "…"]` while the app is running. This is a real run, so its fix is written to the database.

## The visitor's area ([lib/geo/](lib/geo/))

When a session starts, the app works out the visitor's **general area** from their IP address and adapts to it:

- **Emergency number:** the red banner and the safety path give the local number first (112 in Europe, 999 in the UK, 119 in Japan, 000 in Australia…), followed by the usual others. The table is [lib/geo/emergency.ts](lib/geo/emergency.ts).
- **Area check:** a bar under the banner lists the live GDACS alerts and ReliefWeb reports in the knowledge base that concern the visitor's country, or GDACS events within `GEO_NEAR_KM` (1000 km). Each one has an "ask about this" button. This check makes no model calls.
- **Answers:** questions like "is there a flood warning near me?" use the area as their location. Live-data answers get the area's alerts as context, and the classifier, research agent and safety path are told where the user is. A place named in the question always takes precedence.

**Detection:** geo headers from the hosting proxy (Vercel, Cloudflare, CloudFront) are used first. Otherwise the IP is looked up in the offline [DB-IP City Lite](https://db-ip.com) database (`npm run geo:download`, CC BY 4.0, attributed in the UI). A localhost or private address has no area; `GEO_DEV_IP` simulates one in development.

**Privacy:** the IP never leaves the server. It is not sent to any lookup service or model, and it is not stored (rate limiting uses a salted hash). Coordinates are rounded to 0.1° (about 10 km), and prompts get the city, region and country only. The bar says the area is approximate. The visitor can pick another country or choose "Don't use my location"; that choice is kept in their browser and sent with each message. The trace shows the area used for each turn. `GEO_DISABLED=true` turns detection off.

## Quick start

```bash
npm install
cp .env.example .env.local   # set OPENROUTER_API_KEY (and LOCAL_LLM_API_KEY if your local server needs one)
npm run seed                 # fetch guides + live feeds into SQLite and embed them
npm run geo:download         # optional: offline IP-to-area database (~125 MB, DB-IP Lite, CC BY 4.0)
npm run dev                  # http://localhost:3000
```

Requires **Node 22.5+** (uses the built-in `node:sqlite`; developed on Node 26).

## How model calls are routed

All model calls go through [lib/llm/router.ts](lib/llm/router.ts):

1. **The local LLM is used whenever it is running and can serve the call.** This applies to the app, `npm run eval` (answers and judges), online evals and the scripts alike; nothing pins a call to the cloud. [lib/llm/local.ts](lib/llm/local.ts) auto-discovers OpenAI-compatible servers on localhost every 15 s and uses the first that has a **loaded** model, separately for chat and for embeddings. The order is Unsloth Studio `:8888`, LM Studio `:1234`, Ollama `:11434`, then llama.cpp `:8080`. For example, Qwen on Unsloth Studio can serve chat while LM Studio's nomic model serves the embeddings the knowledge base was built with. `LOCAL_LLM_API_KEY` is sent as the Bearer token. You can pin servers with `LOCAL_LLM_BASE_URL` and `LOCAL_EMBED_BASE_URL`, and models with `LOCAL_LLM_MODEL` and `LOCAL_EMBED_MODEL`.
2. **OpenRouter is the fallback:** `anthropic/claude-sonnet-5.5` for answers and `anthropic/claude-haiku-5.5` for small tasks. A call goes there only when the local model can't serve it:
   - the local server is down or has no chat model loaded;
   - the prompt plus `LOCAL_LLM_OUTPUT_RESERVE_TOKENS` (2048, room for the reply and any reasoning) doesn't fit the local model's context window, which would otherwise be silently truncated. The window is read from the server: Unsloth Studio's `context_length`, LM Studio's loaded context, Ollama's `/api/ps` (its default of 4096 is assumed for a model not yet loaded), or llama.cpp's `/props`. `LOCAL_LLM_CONTEXT_TOKENS` overrides it;
   - the local call fails, or stays silent past `LOCAL_LLM_FIRST_TOKEN_TIMEOUT_MS` (default 90 s, which covers cold model loads). After a failure, local chat is skipped for 60 s;
   - the local model's structured (JSON) output doesn't validate. That one call is retried on the cloud.

   The reason for each fallback appears in the live trace. If no cloud key is set, or the cost cap is reached, the local model is tried anyway.
3. **Chat and embeddings are routed separately**, and may come from different local servers.
4. **Reasoning models:** `<think>…</think>` blocks that a server puts inline in the content are stripped from local output. Servers like Unsloth Studio send reasoning separately (`reasoning_content`), and it never reaches the answer. Reasoning-only output still counts as "alive" for the first-token timeout.
5. Every call is logged to the `llm_calls` table, and the provider used is shown in the panel's live trace.

`npm run check:llm` prints the current routing and the local context window. It makes one tiny chat call, one embedding call and a routing check for a long prompt.

## Data

- **SQLite** (`data/app.db`, via `node:sqlite`) holds documents, chunks, FTS5 full-text index, embeddings, sources, threads/messages, LLM call log, feedback and lessons. Schema: [lib/db/schema.sql](lib/db/schema.sql).
- **Embeddings are stored per model** (`chunk_embeddings(chunk_id, model)`). Local nomic (768-d) and cloud `text-embedding-3-small` (1536-d) vectors can coexist, so switching providers never mixes vector spaces. `npm run seed -- --embed` fills in vectors for whichever model is active.
- **Ingestion** ([lib/rag/ingest.ts](lib/rag/ingest.ts)): chunks of about 800 tokens with overlap, a SHA-256 content hash per chunk for dedup, and per-document metadata (`source`, `url`, `origin`, `hazard_type`, `region`, `fetched_at`, `expires_at`). A re-fetched document whose content changed has its chunks replaced.
- **Sources** are restricted to an allow-list (`ready.gov`, `who.int`, `gdacs.org`, `reliefweb.int`) in [lib/sources/http.ts](lib/sources/http.ts):
  - **Ready.gov and WHO:** evergreen guides that never expire.
  - **GDACS:** global disaster alerts. Orange and Red events from the last 21 days, plus recent Green floods, cyclones and volcanoes. Expires after 48 h.
  - **ReliefWeb:** API v2 when `RELIEFWEB_APPNAME` is set (the API requires a [pre-approved appname](https://apidoc.reliefweb.int/#appname)); otherwise the public RSS feeds. Expires after 14 days, or 48 h for disaster pages.

```bash
npm run seed                 # everything
npm run seed -- --guides     # only guides
npm run seed -- --feeds      # only GDACS + ReliefWeb
npm run seed -- --embed      # only (re-)embed missing vectors
```

## Layout

```
app/page.tsx                 chat + AI Ops panel
app/api/chat/route.ts        POST, runs the agent graph, streams typed trace events (SSE), saves the run
app/api/feedback/route.ts    POST 👍/👎, runs the reflection agent and a revised answer (SSE)
app/api/inspect/[kind]/route.ts  read-only data for the Inspect drawers
app/api/langsmith/run/[id]/route.ts  redirect to a run's LangSmith trace
app/api/session/route.ts     GET the visitor's area, emergency number and area alerts (session start)
app/api/status/route.ts      routing, local LLM, KB and source status, spend and limits
components/chat/             chat UI (SSE client), markdown + citation badges, feedback bar
components/ops-panel/        AI Operations panel (OpsPanel, RunTrace)
components/inspect/          Inspect drawer: RagStore, Lessons, FeedbackLog, SourcesView, Evals, AgentGraph
lib/agents/                  graph.ts, state.ts, prompts.ts, run-turn.ts, nodes/*, research/ (ReAct + tools), reflection/
lib/memory/lessons.ts        lesson store (embedded, similarity-retrieved)
lib/evals/                   evaluators, eval target, online sampling, results store, CI gate
lib/langsmith.ts             tracing setup, run links, feedback
lib/geo/                     visitor's area: IP lookup, emergency numbers, area alerts
lib/guard/                   rate limits, cost cap (spend per client/thread), prompt-injection guard, request scope
lib/demo/replay.ts           demo scenario replay (recorded SSE events → the normal stream consumer)
public/demo/scenario.json    the recorded demo session
evals/                       dataset.ts, run.ts (npm run eval), baselines/ (one per answer + judge model)
lib/llm/                     local detection, provider router, structured output, embeddings
lib/db/                      SQLite connection + schema
lib/rag/                     ingest.ts (chunk/dedup/FTS/embed), search.ts (hybrid + RRF)
lib/sources/                 guides, GDACS, ReliefWeb, allow-list
lib/trace/events.ts          SSE event types, encoder and browser parser
scripts/seed.ts, check-llm.ts, ask.ts, check-guard.ts, record-demo.ts
```

## Roadmap

1. ✅ Foundations: deps, env, SQLite schema, seed ingestion, streaming chat, routing
2. ✅ RAG graph (LangGraph): classify, then retrieve (hybrid FTS5 + vector, RRF), then grade, then answer with citations; safety fast path; full live trace
3. ✅ Research agent: GDACS / ReliefWeb tools, fallback when context is insufficient, auto-ingest with expiry, scheduled feed refresh
4. ✅ Reflection agent: explicit and implicit feedback, diagnosis, verified fixes, lessons, eval cases, revised answers
5. ✅ Inspect panels: RAG Store (with query tester), Lessons, Feedback log, Sources, Agent Graph (live highlight)
6. ✅ Evals: 50-question dataset + reflection cases, LLM-judge and rule evaluators, LangSmith experiments, CI regression gate, online evals, trace links
7. ✅ Hardening: per-client rate limits and stream cap, daily/visitor/conversation cost caps, prompt-injection guard, demo scenario replay

> This tool is not an official source of emergency information. In an emergency, call your local emergency number and follow local authorities.
