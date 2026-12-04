import { Client } from "langsmith";

/**
 * LangSmith integration: tracing of every graph run, "View in LangSmith" links,
 * and feedback (user 👍/👎, online-eval scores) attached to traced runs.
 *
 * Tracing is ON when LANGSMITH_API_KEY is set, unless LANGSMITH_TRACING=false.
 * LangChain/LangGraph read these env vars on every run, so setting them once at
 * startup (instrumentation.ts, scripts) is enough.
 */
const DEFAULT_PROJECT = "ai-emergency-assistant";

export function configureLangSmith() {
  const env = process.env;
  if (!env.LANGSMITH_API_KEY) return;
  env.LANGSMITH_TRACING ??= "true";
  env.LANGSMITH_PROJECT ??= DEFAULT_PROJECT;
}

export function langsmithStatus() {
  const env = process.env;
  const configured = Boolean(env.LANGSMITH_API_KEY);
  return {
    configured,
    tracing: configured && env.LANGSMITH_TRACING === "true",
    project: env.LANGSMITH_PROJECT ?? DEFAULT_PROJECT,
  };
}

const g = globalThis as unknown as { __lsClient?: Client; __lsProjectId?: Promise<string> };

export function langsmithClient(): Client | null {
  if (!process.env.LANGSMITH_API_KEY) return null;
  return (g.__lsClient ??= new Client());
}

/** The tracing project's id (cached; reset on failure so a later call can retry). */
function projectId(client: Client): Promise<string> {
  return (g.__lsProjectId ??= client
    .readProject({ projectName: langsmithStatus().project })
    .then((p) => p.id)
    .catch((e) => {
      g.__lsProjectId = undefined;
      throw e;
    }));
}

/** Browser URL of a root run (its trace id equals its run id). */
export async function runUrl(runId: string): Promise<string | null> {
  const client = langsmithClient();
  if (!client || !langsmithStatus().tracing) return null;
  const res = await client.runs.getURL(runId, { project_id: await projectId(client), trace_id: runId });
  return res.url ?? null;
}

/** Attach a score to a traced run. Best-effort: never throws, because feedback must not break a chat turn. */
export async function sendRunFeedback(runId: string, key: string, score: number, comment?: string) {
  const client = langsmithClient();
  if (!client || !langsmithStatus().tracing) return;
  try {
    const sessionId = await projectId(client);
    await client.createFeedback({ runId, sessionId, key, score, comment: comment?.slice(0, 2000) });
  } catch (e) {
    console.warn(`[langsmith] feedback ${key} for run ${runId} failed:`, (e as Error).message);
  }
}
