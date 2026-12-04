import fs from "node:fs";
import path from "node:path";
import type { Baseline } from "./gate";

/**
 * One regression baseline per setup: the answer model and the judge model.
 * Scores from different models aren't comparable (a local Qwen run judged by
 * Qwen vs a Sonnet run judged by Haiku), so the gate picks the baseline saved
 * from the same setup as the run:
 *   evals/baselines/<answer model>__judge__<judge model>.json
 * CI runs cloud-only (LOCAL_LLM_DISABLED=true) and so picks the cloud baseline;
 * a run on the local LLM picks the local one. When no baseline matches, the run
 * is compared with the most recent one for information only.
 */
const DIR = path.join(process.cwd(), "evals", "baselines");
/** Before per-setup baselines there was a single file; it is still read if present. */
const LEGACY = path.join(process.cwd(), "evals", "baseline.json");

const clean = (s: string | null) => (s ?? "unknown").toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-|-$/g, "");

export function baselinePath(answerModel: string | null, judgeModel: string | null) {
  return path.join(DIR, `${clean(answerModel)}__judge__${clean(judgeModel)}.json`);
}

export type StoredBaseline = { file: string; baseline: Baseline };

export function listBaselines(): StoredBaseline[] {
  const files = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => f.endsWith(".json")).map((f) => path.join(DIR, f)) : [];
  if (fs.existsSync(LEGACY)) files.push(LEGACY);
  return files
    .map((file) => {
      try {
        return { file, baseline: JSON.parse(fs.readFileSync(file, "utf8")) as Baseline };
      } catch {
        return null;
      }
    })
    .filter((b): b is StoredBaseline => b !== null)
    .sort((a, b) => b.baseline.createdAt.localeCompare(a.baseline.createdAt));
}

/** The baseline for this setup; else the most recent one (`exact: false`: compare for information only). */
export function selectBaseline(answerModel: string | null, judgeModel: string | null): (StoredBaseline & { exact: boolean }) | null {
  const all = listBaselines();
  const exact = all.find((b) => b.baseline.answerModel === answerModel && b.baseline.judgeModel === judgeModel);
  if (exact) return { ...exact, exact: true };
  return all[0] ? { ...all[0], exact: false } : null;
}

export function saveBaseline(b: Baseline): string {
  fs.mkdirSync(DIR, { recursive: true });
  const file = baselinePath(b.answerModel, b.judgeModel);
  fs.writeFileSync(file, JSON.stringify(b, null, 2) + "\n");
  return file;
}

export const relativeBaseline = (file: string) => path.relative(process.cwd(), file).replace(/\\/g, "/");
