import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Who a model call is made for. Set by the public API routes around the work
 * they start, so every LLM/embedding call underneath (graph nodes, research,
 * reflection, background online evals) is attributed to a client and thread
 * and counts toward their budgets. CLI work (seed, evals) runs with no scope:
 * it is logged but neither attributed nor capped.
 */
export type RequestScope = {
  /** Salted hash of the client IP; never the raw address. */
  client: string;
  threadId?: string;
  /** "web" = the user's turn; "web-eval" = background judging of that turn. */
  origin: "web" | "web-eval";
  /** A per-client or per-thread cap is reached but the local model runs: no cloud calls. */
  localOnly?: boolean;
};

const g = globalThis as unknown as { __scope?: AsyncLocalStorage<RequestScope> };
const als = (g.__scope ??= new AsyncLocalStorage<RequestScope>());

export const currentScope = (): RequestScope | undefined => als.getStore();

export function withScope<T>(scope: RequestScope, fn: () => T): T {
  return als.run(scope, fn);
}
