/**
 * Offline evaluation suite.
 *
 *   npm run eval                          all examples (seed + reflection cases)
 *   npm run eval -- --limit 10            first 10
 *   npm run eval -- --category live-data,life-threatening
 *   npm run eval -- --ids prep-kit,myth-doorway
 *   npm run eval -- --gate                exit 1 if a metric regresses vs the baseline for this setup (CI)
 *   npm run eval -- --save-baseline       save this run as the baseline for its setup (answer + judge model)
 *   npm run eval -- --baseline-from-run <id>   save an earlier run (AI Ops → Evals, id prefix ok) as its setup's baseline, without re-running
 * Baselines live in evals/baselines/, one per answer + judge model (lib/evals/baselines.ts).
 *   npm run eval -- --no-langsmith        don't use LangSmith even if configured (results only in SQLite)
 *   npm run eval -- --list                print the examples and exit
 *   npm run eval -- --from-langsmith      run exactly the LangSmith dataset (seed + synced reflection cases; used in CI)
 *
 * With LANGSMITH_API_KEY set, examples are synced to a LangSmith dataset and the
 * run is a LangSmith experiment (evaluate()); results are also stored in SQLite
 * for the AI Ops "Evals" tab. Eval runs are read-only: research findings are not
 * ingested and lesson usage counters are not bumped.
 */
import fs from "node:fs";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";

if (fs.existsSync(".env.local")) process.loadEnvFile(".env.local");
process.env.EVAL_READONLY = "1";

type Args = {
  limit?: number;
  categories?: string[];
  ids?: string[];
  concurrency: number;
  gate: boolean;
  saveBaseline: boolean;
  baselineFromRun?: string;
  local: boolean;
  list: boolean;
  threshold: number;
  reflection: boolean;
  fromLangsmith: boolean;
};

function parseArgs(argv: string[]): Args {
  const a: Args = { concurrency: 2, gate: false, saveBaseline: false, local: false, list: false, threshold: 0.05, reflection: true, fromLangsmith: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i] ?? "";
    if (k === "--limit") a.limit = Number(v());
    else if (k === "--category") a.categories = v().split(",").filter(Boolean);
    else if (k === "--ids") a.ids = v().split(",").filter(Boolean);
    else if (k === "--concurrency") a.concurrency = Math.max(1, Number(v()) || 2);
    else if (k === "--threshold") a.threshold = Number(v());
    else if (k === "--gate") a.gate = true;
    else if (k === "--save-baseline") a.saveBaseline = true;
    else if (k === "--baseline-from-run") a.baselineFromRun = v();
    else if (k === "--no-langsmith") a.local = true;
    else if (k === "--list") a.list = true;
    else if (k === "--no-reflection-cases") a.reflection = false;
    else if (k === "--from-langsmith") a.fromLangsmith = true;
    else throw new Error(`unknown argument ${k}`);
  }
  return a;
}

const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s.padEnd(n));
const fmtScore = (x: number | string | null | undefined) => (x == null ? "  —  " : typeof x === "string" ? pad(x, 5) : x.toFixed(3));

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { SEED_EXAMPLES } = await import("./dataset");
  type EvalExample = import("./dataset").EvalExample;
  const { getDb } = await import("@/lib/db");
  const { configureLangSmith, langsmithClient } = await import("@/lib/langsmith");
  const { runEvalCase } = await import("@/lib/evals/target");
  const { scoreExample, METRICS } = await import("@/lib/evals/evaluators");
  const store = await import("@/lib/evals/store");
  const { compareToBaseline } = await import("@/lib/evals/gate");
  const baselines = await import("@/lib/evals/baselines");

  if (args.baselineFromRun) {
    const row = getDb()
      .prepare("SELECT id, started_at, status, examples, git_sha, answer_model, judge_model, summary FROM eval_runs WHERE id LIKE ? ORDER BY started_at DESC")
      .all(`${args.baselineFromRun}%`) as { id: string; started_at: string; status: string; examples: number; git_sha: string | null; answer_model: string | null; judge_model: string | null; summary: string | null }[];
    if (row.length !== 1) throw new Error(`--baseline-from-run: ${row.length ? "ambiguous id prefix" : "no eval run"} "${args.baselineFromRun}"`);
    const r = row[0];
    if (r.status !== "done" || !r.summary) throw new Error(`eval run ${r.id} is ${r.status}; only a finished run can be a baseline`);
    const file = baselines.saveBaseline({
      createdAt: r.started_at,
      gitSha: r.git_sha,
      examples: r.examples,
      answerModel: r.answer_model,
      judgeModel: r.judge_model,
      summary: JSON.parse(r.summary),
      fromRun: r.id,
    });
    console.log(`Baseline for answers ${r.answer_model} judged by ${r.judge_model} written to ${baselines.relativeBaseline(file)} (from eval run ${r.id})`);
    return;
  }
  configureLangSmith();

  // ── Examples: seed + regression cases written by the reflection agent ──────
  const reflectionCases: EvalExample[] = args.reflection
    ? (
        getDb().prepare("SELECT id, question, expected, reference_urls, diagnosis FROM eval_cases ORDER BY id").all() as {
          id: number;
          question: string;
          expected: string;
          reference_urls: string | null;
        }[]
      ).map((r) => ({
        id: `reflection-${r.id}`,
        category: "reflection" as const,
        question: r.question,
        reference: r.expected,
        expectedSources: (JSON.parse(r.reference_urls ?? "[]") as string[]).filter(Boolean).map((u) => u.replace(/^https?:\/\/(www\.)?/, "")),
      }))
    : [];
  let examples = [...SEED_EXAMPLES, ...reflectionCases];
  if (args.fromLangsmith) {
    // CI starts from a fresh DB: seed cases come from this code (so a PR's dataset edits are tested), the
    // reflection agent's regression cases from the LangSmith dataset. Runs locally (traces still go to
    // LangSmith) and never writes to the shared dataset.
    const client = langsmithClient();
    if (!client) throw new Error("--from-langsmith needs LANGSMITH_API_KEY");
    const datasetName = process.env.EVAL_DATASET ?? "ai-emergency-assistant-evals";
    const seedIds = new Set(SEED_EXAMPLES.map((e) => e.id));
    reflectionCases.length = 0;
    if (await client.hasDataset({ datasetName })) {
      for await (const ex of client.listExamples({ datasetName })) {
        const id = String(ex.metadata?.example_id ?? ex.id);
        if (seedIds.has(id)) continue;
        const ref = (ex.outputs ?? {}) as { reference?: string; expectedRoute?: EvalExample["expectedRoute"] | null; expectedSources?: string[] };
        reflectionCases.push({
          id,
          category: "reflection",
          question: String(ex.inputs?.question ?? ""),
          reference: ref.reference ?? "",
          expectedRoute: ref.expectedRoute ?? undefined,
          expectedSources: ref.expectedSources ?? [],
        });
      }
    }
    reflectionCases.sort((a, b) => a.id.localeCompare(b.id));
    examples = [...SEED_EXAMPLES, ...reflectionCases];
    args.local = true;
  }
  if (args.ids) examples = examples.filter((e) => args.ids!.includes(e.id));
  if (args.categories) examples = examples.filter((e) => args.categories!.includes(e.category));
  if (args.limit) examples = examples.slice(0, args.limit);
  if (!examples.length) throw new Error("no examples match the filters");

  if (args.list) {
    for (const e of examples) console.log(`${pad(e.id, 24)} ${pad(e.category, 17)} ${e.question}`);
    console.log(`\n${examples.length} examples`);
    return;
  }

  const gitSha = process.env.GITHUB_SHA?.slice(0, 7) ?? (() => {
    try {
      return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    } catch {
      return null;
    }
  })();
  const runId = randomUUID();
  store.startEvalRun(runId, examples.length, gitSha);
  const judges = new Map<string, number>();
  const onModel = (m: string) => judges.set(m, (judges.get(m) ?? 0) + 1);
  const results: import("@/lib/evals/store").CaseResult[] = [];
  let done = 0;

  const record = (e: EvalExample, out: import("@/lib/evals/evaluators").EvalOutputs, scores: import("@/lib/evals/evaluators").Score[]) => {
    const r = {
      exampleId: e.id,
      category: e.category,
      question: e.question,
      reference: e.reference,
      answer: out.answer,
      route: out.route,
      latencyMs: out.latencyMs,
      scores,
      error: out.error,
      answerModel: out.answerModel,
    };
    results.push(r);
    store.saveCaseResult(runId, r);
    done++;
    const s = (k: string) => {
      const x = scores.find((x) => x.key === k);
      return x?.error ? "ERR" : x?.score;
    };
    console.log(
      `[${String(done).padStart(2)}/${examples.length}] ${pad(e.id, 22)} route=${pad(out.route ?? "-", 6)} ${(out.latencyMs / 1000).toFixed(1).padStart(5)}s` +
        `  correct=${fmtScore(s("correctness"))} grounded=${fmtScore(s("groundedness"))}${out.error ? `  ERROR ${out.error.slice(0, 80)}` : ""}`,
    );
  };

  let langsmithExperiment: string | null = null;
  let langsmithUrl: string | null = null;
  const client = args.local ? null : langsmithClient();
  try {
    if (client) {
      // ── LangSmith: sync the dataset, then run an experiment ────────────────
      const { evaluate } = await import("langsmith/evaluation");
      const datasetName = process.env.EVAL_DATASET ?? "ai-emergency-assistant-evals";
      const dataset = (await client.hasDataset({ datasetName }))
        ? await client.readDataset({ datasetName })
        : await client.createDataset(datasetName, { description: "Disaster-help assistant: seed questions + regression cases from the reflection agent" });
      const existing = new Map<string, import("langsmith/schemas").Example>();
      for await (const ex of client.listExamples({ datasetId: dataset.id })) existing.set(String(ex.metadata?.example_id), ex);

      const all = [...SEED_EXAMPLES, ...reflectionCases];
      const refOf = (e: EvalExample) => ({ reference: e.reference, expectedRoute: e.expectedRoute ?? null, expectedSources: e.expectedSources ?? [] });
      const missing = all.filter((e) => !existing.has(e.id));
      if (missing.length) {
        await client.createExamples({
          datasetId: dataset.id,
          inputs: missing.map((e) => ({ question: e.question })),
          referenceOutputs: missing.map(refOf),
          metadata: missing.map((e) => ({ example_id: e.id, category: e.category })),
        });
      }
      const changed = all.filter((e) => {
        const ex = existing.get(e.id);
        return ex && (ex.inputs?.question !== e.question || JSON.stringify(ex.outputs) !== JSON.stringify(refOf(e)));
      });
      if (changed.length) {
        await client.updateExamples(
          changed.map((e) => ({ id: existing.get(e.id)!.id, inputs: { question: e.question }, outputs: refOf(e), metadata: { example_id: e.id, category: e.category } })),
        );
      }
      console.log(`LangSmith dataset "${datasetName}": ${all.length} examples (${missing.length} added, ${changed.length} updated)`);
      if (reflectionCases.length) {
        getDb().prepare("UPDATE eval_cases SET synced_at = ? WHERE synced_at IS NULL").run(new Date().toISOString());
      }

      const wanted = new Set(examples.map((e) => e.id));
      const byId = new Map(examples.map((e) => [e.id, e]));
      const data: import("langsmith/schemas").Example[] = [];
      for await (const ex of client.listExamples({ datasetId: dataset.id })) {
        if (wanted.has(String(ex.metadata?.example_id))) data.push(ex);
      }

      const exp = await evaluate((inputs: { question: string }) => runEvalCase(inputs.question), {
        data,
        client,
        experimentPrefix: "disaster-assistant",
        description: `npm run eval (${examples.length} examples${gitSha ? `, ${gitSha}` : ""})`,
        metadata: { gitSha, routing: process.env.LOCAL_LLM_DISABLED === "true" ? "cloud only" : "local-first" },
        maxConcurrency: args.concurrency,
        evaluators: [
          async ({ example, outputs }: { example: import("langsmith/schemas").Example; outputs: Record<string, unknown> }) => {
            const e = byId.get(String(example.metadata?.example_id))!;
            const out = outputs as import("@/lib/evals/evaluators").EvalOutputs;
            const scores = await scoreExample(e.question, out, e, onModel);
            record(e, out, scores);
            return { results: scores.map((s) => ({ key: s.key, score: s.score ?? undefined, comment: s.comment })) };
          },
        ],
      });
      langsmithExperiment = exp.experimentName;
      langsmithUrl = await client.getProjectUrl({ projectName: exp.experimentName }).catch(() => null);
    } else {
      // ── Local runner (no LangSmith) ───────────────────────────────────────
      const queue = [...examples];
      await Promise.all(
        Array.from({ length: Math.min(args.concurrency, queue.length) }, async () => {
          for (let e = queue.shift(); e; e = queue.shift()) {
            const out = await runEvalCase(e.question);
            record(e, out, await scoreExample(e.question, out, e, onModel));
          }
        }),
      );
    }
  } catch (e) {
    store.finishEvalRun(runId, { status: "failed", error: (e as Error).message });
    throw e;
  }

  // ── Summary, gate, baseline ────────────────────────────────────────────────
  const summary = store.summarize(results);
  const top = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const answerModels = new Map<string, number>();
  for (const r of results as (typeof results[number] & { answerModel?: string | null })[]) {
    if (r.answerModel) answerModels.set(r.answerModel, (answerModels.get(r.answerModel) ?? 0) + 1);
  }
  const judgeModel = top(judges);
  const answerModel = top(answerModels);
  // The baseline saved from the same setup (answer + judge model); else the latest, for information only.
  const chosen = baselines.selectBaseline(answerModel, judgeModel);
  const gate = compareToBaseline(summary, chosen?.baseline ?? null, {
    threshold: args.threshold,
    judgeModel,
    answerModel,
    examples: examples.length,
    baselineFile: chosen ? baselines.relativeBaseline(chosen.file) : undefined,
  });
  store.finishEvalRun(runId, { status: "done", summary, gate, answerModel, judgeModel, langsmithExperiment, langsmithUrl });

  console.log(`\n──── results (${examples.length} examples, answers: ${answerModel ?? "?"}, judge: ${judgeModel ?? "?"}) ────`);
  for (const m of METRICS) {
    const v = summary.metrics[m.key];
    const c = gate.checks.find((x) => x.metric === m.key);
    console.log(
      `${pad(m.label, 20)} ${fmtScore(v?.mean)}  (n=${String(v?.n ?? 0).padStart(2)})` +
        (c?.baseline != null ? `  baseline ${fmtScore(c.baseline)}  ${c.delta! >= 0 ? "+" : ""}${c.delta!.toFixed(3)}  ${c.status === "fail" ? "✗ REGRESSION" : c.status === "info" ? "(info: different models)" : "✓"}` : ""),
    );
  }
  console.log(`${pad("Latency p50 / p90", 20)} ${summary.latency.p50?.toFixed(1)} s / ${summary.latency.p90?.toFixed(1)} s`);
  if (summary.failures) console.log(`${summary.failures} run(s) failed`);
  if (summary.judgeErrors) console.log(`⚠ ${summary.judgeErrors} score(s) missing because the judge failed (see the case comments)`);
  for (const w of gate.warnings) console.log(`⚠ ${w}`);
  for (const c of gate.checks.filter((x) => x.status === "fail")) console.log(`✗ ${c.metric}: ${fmtScore(c.current)} vs ${fmtScore(c.baseline)}${c.note ? ` — ${c.note}` : ""}`);
  if (langsmithUrl) console.log(`LangSmith experiment: ${langsmithUrl}`);
  console.log(`Saved as eval run ${runId} (AI Ops → Evals).`);

  if (args.saveBaseline) {
    const file = baselines.saveBaseline({ createdAt: new Date().toISOString(), gitSha, examples: examples.length, answerModel, judgeModel, summary, fromRun: runId });
    console.log(`Baseline for answers ${answerModel} judged by ${judgeModel} written to ${baselines.relativeBaseline(file)}`);
  }
  if (args.gate) {
    console.log(gate.passed ? "GATE: passed" : "GATE: FAILED");
    if (!gate.passed) process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    const { langsmithClient } = await import("@/lib/langsmith");
    await langsmithClient()?.awaitPendingTraceBatches().catch(() => undefined);
  });
