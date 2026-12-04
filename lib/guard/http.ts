import { clientKey } from "./client";
import { hit, maxConcurrentStreams, openStream, type Bucket } from "./rate-limit";
import { checkTurnBudget } from "./budget";
import type { RequestScope } from "./scope";

/** Every refusal still carries the life-safety message: a limit must never hide it. */
export const EMERGENCY_NOTE =
  "If you or someone else is in immediate danger, call your local emergency number now (911 US/Canada, 112 EU, 999 UK, 000 Australia) and follow local authorities.";

export type Refusal = { status: 429; code: "rate_limited" | "too_many_streams" | "budget"; message: string; retryAfterS?: number };

export function refusalResponse(r: Refusal): Response {
  return Response.json(
    { error: `${r.message} ${EMERGENCY_NOTE}`, code: r.code, retryAfterS: r.retryAfterS },
    { status: r.status, headers: r.retryAfterS ? { "Retry-After": String(r.retryAfterS) } : undefined },
  );
}

/** Rate limit only (cheap endpoints). */
export function limitRequest(req: Request, bucket: Bucket): { client: string } | Refusal {
  const client = clientKey(req);
  const r = hit(bucket, client);
  if (!r.ok) {
    return {
      status: 429,
      code: "rate_limited",
      retryAfterS: r.retryAfterS,
      message: `Too many requests (limit: ${r.reason}). Please wait ${r.retryAfterS} s and try again.`,
    };
  }
  return { client };
}

/**
 * Admission for work that runs the agents (a chat turn, a reflection):
 * concurrent-stream slot → rate limit → cost cap. On success returns the
 * scope to run the work under and a release() for the stream slot.
 */
export async function admitAgentRun(
  req: Request,
  bucket: Bucket,
  threadId: string,
): Promise<{ scope: RequestScope; release: () => void } | Refusal> {
  // Stream slot first, so a request refused for concurrency doesn't use up the rate limit.
  const client = clientKey(req);
  const release = openStream(client);
  if (!release) {
    return {
      status: 429,
      code: "too_many_streams",
      message: `You already have ${maxConcurrentStreams()} answers in progress. Wait for one to finish.`,
    };
  }
  const limited = limitRequest(req, bucket);
  if ("status" in limited) {
    release();
    return limited;
  }
  const budget = await checkTurnBudget({ client, threadId });
  if (!budget.ok) {
    release();
    return { status: 429, code: "budget", message: budget.message };
  }
  return { scope: { client, threadId, origin: "web", localOnly: budget.localOnly }, release };
}
