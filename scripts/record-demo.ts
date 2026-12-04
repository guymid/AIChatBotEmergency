/**
 * Record the "demo scenario" (failure → reflection → fix) from a running app,
 * exactly as the browser receives it, into public/demo/scenario.json. The demo
 * button replays that file in the browser: same UI, no model calls, no cost.
 *
 *   npm run dev                       # in another terminal
 *   npm run demo:record -- [--base http://localhost:3000] [--question "..."] [--complaint "..."] [--force]
 *
 * This is a real run: the reflection agent's fix (ingested source, lesson,
 * regression case) is written to this app's database.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { parseSse, type TraceEvent } from "@/lib/trace/events";
import type { DemoScenario, RecordedEvent as Recorded } from "@/lib/demo/replay";

const DEFAULTS = {
  question: "Which important documents should I protect before a disaster, and how?",
  complaint:
    "That's too generic. Which documents exactly (IDs, insurance, medical, financial), and how should I store copies so they survive a flood or fire?",
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function record(res: Response, label: string): Promise<Recorded[]> {
  if (!res.ok || !res.body) throw new Error(`${label}: HTTP ${res.status} ${await res.text().catch(() => "")}`);
  const t0 = performance.now();
  const out: Recorded[] = [];
  for await (const e of parseSse(res.body)) {
    const t = Math.round(performance.now() - t0);
    // Merge token bursts (<50 ms apart) to keep the file small; replay looks the same.
    const last = out.at(-1);
    if (e.type === "token" && last?.e.type === "token" && t - last.t < 50) {
      last.e = { type: "token", text: last.e.text + e.text };
      continue;
    }
    out.push({ t, e });
    if (e.type === "node_start" || e.type === "reflection_start" || e.type === "regen_start" || e.type === "run_end") {
      process.stdout.write(`  ${label} ${(t / 1000).toFixed(1)}s ${e.type}${"node" in e ? ` ${e.node}` : ""}\n`);
    }
  }
  return out;
}

async function main() {
  const base = (arg("base") ?? "http://localhost:3000").replace(/\/$/, "");
  const question = arg("question") ?? DEFAULTS.question;
  const complaint = arg("complaint") ?? DEFAULTS.complaint;
  const threadId = randomUUID();

  console.log(`Recording against ${base}\n1) question: ${question}`);
  const chat = await record(
    await fetch(`${base}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ threadId, message: question }) }),
    "chat",
  );
  const start = chat.find((r) => r.e.type === "run_start")?.e as Extract<TraceEvent, { type: "run_start" }> | undefined;
  const answer = chat.filter((r) => r.e.type === "token").map((r) => (r.e as { text: string }).text).join("");
  if (!start || !answer) throw new Error("the chat turn produced no answer");
  console.log(`   answer: ${answer.length} chars\n2) 👎 ${complaint}`);

  const fb = await record(
    await fetch(`${base}/api/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: start.messageId, rating: -1, comment: complaint }),
    }),
    "reflect",
  );
  const diag = fb.find((r) => r.e.type === "reflection_diagnosis")?.e as Extract<TraceEvent, { type: "reflection_diagnosis" }> | undefined;
  const fix = fb.find((r) => r.e.type === "reflection_fix")?.e as Extract<TraceEvent, { type: "reflection_fix" }> | undefined;
  const regen = fb.some((r) => r.e.type === "regen_start");
  console.log(`   diagnosis: ${diag?.diagnosis ?? "?"} — ${diag?.explanation ?? ""}`);
  console.log(`   fix: ${fix ? `${fix.fix.ingested?.documents ?? 0} doc(s) ingested, lesson: ${fix.fix.lesson?.rule ?? "none"}` : "none"}; revised answer: ${regen ? "yes" : "no"}`);
  if ((!regen || diag?.diagnosis === "not-a-failure") && !process.argv.includes("--force")) {
    throw new Error("the reflection agent did not produce a fix and a revised answer; not saving (use --force to keep it anyway)");
  }

  const scenario: DemoScenario = {
    version: 1,
    recordedAt: new Date().toISOString(),
    title: "Failure → reflection → fix",
    description:
      "A visitor asks a question, finds the answer too vague and gives it a 👎 with a comment. The reflection agent diagnoses the failure, researches an official source, ingests it, writes a lesson and a regression case, and the graph re-runs with the fix in place.",
    steps: [
      { kind: "chat", question, events: chat },
      { kind: "feedback", comment: complaint, events: fb },
    ],
  };
  const file = path.join(process.cwd(), "public", "demo", "scenario.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(scenario));
  console.log(`Saved ${file} (${(fs.statSync(file).size / 1024).toFixed(0)} KB, ${chat.length + fb.length} events)`);
}

main().catch((e) => {
  console.error(`✗ ${(e as Error).message}`);
  process.exit(1);
});
