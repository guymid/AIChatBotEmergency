import { getDb } from "@/lib/db";
import { localChatModel } from "@/lib/llm/local";
import { currentScope, type RequestScope } from "./scope";

/**
 * Cost cap for public traffic, in US dollars of cloud (OpenRouter) spend.
 * Local-model calls are free and never capped.
 *
 *  - DAILY_COST_CAP_USD        all web traffic together, per UTC day (hard ceiling,
 *                              also enforced on every cloud call)
 *  - CLIENT_DAILY_COST_CAP_USD one client (hashed IP) per UTC day
 *  - THREAD_COST_CAP_USD       one conversation ("session")
 *
 * Per-client and per-thread caps are checked when a turn starts, so an answer
 * is never cut off half-way; the global cap is also checked before each call.
 */

const num = (name: string, fallback: number) => {
  const raw = process.env[name]?.trim();
  const v = Number(raw);
  return raw && Number.isFinite(v) && v >= 0 ? v : fallback;
};
export const caps = () => ({
  daily: num("DAILY_COST_CAP_USD", 10),
  client: num("CLIENT_DAILY_COST_CAP_USD", 1),
  thread: num("THREAD_COST_CAP_USD", 0.5),
});

// ── Pricing ─────────────────────────────────────────────────────────────────
type Price = { prompt: number; completion: number; overrides?: { minPromptTokens: number; prompt: number; completion: number }[] };
const g = globalThis as unknown as { __prices?: { at: number; map: Map<string, Price> }; __pricesLoading?: Promise<void> };
const PRICE_TTL_MS = 12 * 3_600_000;

/** OpenRouter's public model list carries per-token prices; cached for 12 h. */
export function loadPrices(): Promise<void> {
  if (g.__prices && Date.now() - g.__prices.at < PRICE_TTL_MS) return Promise.resolve();
  g.__pricesLoading ??= (async () => {
    try {
      const res = await fetch("https://openrouter.ai/api/v1/models", { signal: AbortSignal.timeout(15_000), cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        data: { id: string; pricing?: { prompt?: string; completion?: string; overrides?: { min_prompt_tokens?: number; prompt?: string; completion?: string }[] } }[];
      };
      const map = new Map<string, Price>();
      for (const m of json.data) {
        if (!m.pricing) continue;
        map.set(m.id, {
          prompt: Number(m.pricing.prompt) || 0,
          completion: Number(m.pricing.completion) || 0,
          overrides: m.pricing.overrides
            ?.filter((o) => o.min_prompt_tokens)
            .map((o) => ({ minPromptTokens: o.min_prompt_tokens!, prompt: Number(o.prompt) || 0, completion: Number(o.completion) || 0 })),
        });
      }
      g.__prices = { at: Date.now(), map };
    } catch (e) {
      console.warn(`[budget] could not load OpenRouter prices (${(e as Error).message}); using the fallback price`);
    } finally {
      g.__pricesLoading = undefined;
    }
  })();
  return g.__pricesLoading;
}

/** USD for one call. Unknown models use a deliberately high fallback (LLM_FALLBACK_PRICE_PER_MTOK, in/out). */
export function costOf(provider: string, model: string, inputTokens = 0, outputTokens = 0): number {
  if (provider !== "openrouter") return 0;
  void loadPrices();
  const p = g.__prices?.map.get(model);
  if (!p) {
    const [fin, fout] = (process.env.LLM_FALLBACK_PRICE_PER_MTOK ?? "3,15").split(",").map(Number);
    return (inputTokens * (fin || 3) + outputTokens * (fout || 15)) / 1e6;
  }
  const o = [...(p.overrides ?? [])].sort((a, b) => b.minPromptTokens - a.minPromptTokens).find((x) => inputTokens >= x.minPromptTokens);
  return inputTokens * (o?.prompt ?? p.prompt) + outputTokens * (o?.completion ?? p.completion);
}

// ── Spend ───────────────────────────────────────────────────────────────────
const dayStart = () => new Date().toISOString().slice(0, 10) + "T00:00:00.000Z";
const sum = (sql: string, ...args: (string | number)[]) =>
  ((getDb().prepare(sql).get(...args) as { s: number | null }).s ?? 0);

export const spentToday = () =>
  sum("SELECT SUM(cost_usd) s FROM llm_calls WHERE origin IN ('web','web-eval') AND created_at >= ?", dayStart());
export const clientSpentToday = (client: string) =>
  sum("SELECT SUM(cost_usd) s FROM llm_calls WHERE client = ? AND origin = 'web' AND created_at >= ?", client, dayStart());
export const threadSpent = (threadId: string) => sum("SELECT SUM(cost_usd) s FROM llm_calls WHERE thread_id = ? AND origin = 'web'", threadId);

export type BudgetCheck =
  | { ok: true; localOnly?: boolean }
  | { ok: false; scope: "daily" | "client" | "thread"; spent: number; cap: number; message: string };

const MESSAGES = {
  daily: "The assistant has reached its daily spending limit for cloud AI models. Please try again tomorrow.",
  client: "You've reached today's usage limit for this assistant. Please try again tomorrow.",
  thread: "This conversation has reached its usage limit. Start a new chat to continue.",
};

/** Which cap (if any) blocks cloud calls for this scope. */
export function overCap(scope: Pick<RequestScope, "client" | "threadId">, which: ("daily" | "client" | "thread")[] = ["daily", "client", "thread"]) {
  const c = caps();
  const checks = {
    daily: () => ({ spent: spentToday(), cap: c.daily }),
    client: () => ({ spent: clientSpentToday(scope.client), cap: c.client }),
    thread: () => (scope.threadId ? { spent: threadSpent(scope.threadId), cap: c.thread } : { spent: 0, cap: Infinity }),
  };
  for (const k of which) {
    const { spent, cap } = checks[k]();
    if (spent >= cap) return { scope: k, spent, cap, message: MESSAGES[k] } as const;
  }
  return null;
}

/**
 * Before a turn: may it use the cloud? If a cap is reached but the local model
 * is running, the turn goes ahead on the local model only (it costs nothing).
 */
export async function checkTurnBudget(scope: Pick<RequestScope, "client" | "threadId">): Promise<BudgetCheck> {
  await loadPrices();
  const over = overCap(scope);
  if (!over) return { ok: true };
  if (await localChatModel()) return { ok: true, localOnly: true };
  return { ok: false, ...over };
}

/** Backstop on each cloud call: only the global ceiling, so turns already running finish. */
export function cloudBlocked(): string | null {
  const scope = currentScope();
  if (!scope) return null; // CLI work (seed, evals) is not capped
  if (scope.localOnly) return "usage limit reached: local model only";
  const over = overCap(scope, ["daily"]);
  return over ? over.message : null;
}

export function budgetStatus() {
  const c = caps();
  return { spentToday: Math.round(spentToday() * 10000) / 10000, dailyCap: c.daily, clientCap: c.client, threadCap: c.thread };
}
