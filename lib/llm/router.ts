import { ChatOpenAI } from "@langchain/openai";
import type { BaseMessageLike } from "@langchain/core/messages";
import type { z } from "zod";
import { config } from "@/lib/config";
import { getDb } from "@/lib/db";
import { localChat, localChatContext, localEmbed, markLocalChatFailed, markLocalEmbedFailed } from "./local";
import { currentScope } from "@/lib/guard/scope";
import { cloudBlocked, costOf } from "@/lib/guard/budget";

/**
 * Provider routing. Rule: when the local LLM is running (reachable and serving a
 * usable chat model), every call it can handle goes to it. A call goes to
 * OpenRouter only when
 *  - the local server is down or has no chat model loaded (or LOCAL_LLM_DISABLED=true),
 *  - the prompt plus room for the reply doesn't fit the local model's context window,
 *  - the local call fails or stays silent before its first token, or
 *  - the local model's structured (JSON) output is unusable (structuredChat retries that call).
 * There is no way to pin a call to the cloud while the local model can serve it.
 */
export type Provider = "local" | "openrouter";
/** large = answers/reflection, small = classify/grade/judge (same local model for both). */
export type Tier = "large" | "small";

export type ChatTarget = { provider: Provider; model: string; llm: ChatOpenAI };

function makeChat(provider: Provider, model: string, temperature: number, baseURL?: string): ChatOpenAI {
  if (provider === "local") {
    return new ChatOpenAI({
      model,
      temperature,
      apiKey: config.local.apiKey(),
      configuration: { baseURL: baseURL ?? config.local.baseUrl() },
      maxRetries: 0, // fail fast and fall back to the cloud
    });
  }
  return new ChatOpenAI({
    model,
    temperature,
    apiKey: config.openrouter.apiKey(),
    configuration: {
      baseURL: config.openrouter.baseUrl,
      defaultHeaders: { "X-Title": "AI Emergency Assistant" },
    },
    maxRetries: 2,
  });
}

/** Ordered list of chat targets to try: local first when running, then cloud. */
export async function chatTargets(tier: Tier, temperature: number = 0.2): Promise<ChatTarget[]> {
  const out: ChatTarget[] = [];
  const local = await localChat();
  if (local) out.push({ provider: "local", model: local.model, llm: makeChat("local", local.model, temperature, local.baseUrl) });
  if (config.openrouter.apiKey()) {
    const model = tier === "large" ? config.openrouter.largeModel() : config.openrouter.smallModel();
    out.push({ provider: "openrouter", model, llm: makeChat("openrouter", model, temperature) });
  }
  return out;
}

export function logLlmCall(c: {
  purpose: string;
  provider: Provider;
  model: string;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  messageId?: string;
  error?: string;
}) {
  try {
    const scope = currentScope();
    getDb()
      .prepare(
        `INSERT INTO llm_calls (message_id, purpose, provider, model, input_tokens, output_tokens, latency_ms, error, thread_id, client, origin, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        c.messageId ?? null,
        c.purpose,
        c.provider,
        c.model,
        c.inputTokens ?? null,
        c.outputTokens ?? null,
        Math.round(c.latencyMs),
        c.error ?? null,
        scope?.threadId ?? null,
        scope?.client ?? null,
        scope?.origin ?? null,
        costOf(c.provider, c.model, c.inputTokens, c.outputTokens),
      );
  } catch (e) {
    console.error("[llm] failed to log call", e);
  }
}

export type ChatStreamEvent =
  | { type: "provider"; provider: Provider; model: string; fallbackReason?: string }
  | { type: "token"; text: string }
  | {
      type: "done";
      provider: Provider;
      model: string;
      latencyMs: number;
      inputTokens?: number;
      outputTokens?: number;
      text: string;
    };

/** Rough token count of a prompt (≈3.5 characters per token; errs on the high side for English). */
export function estimatePromptTokens(messages: BaseMessageLike[]): number {
  let chars = 0;
  for (const m of messages) {
    const content =
      typeof m === "string" ? m : Array.isArray(m) ? m[1] : m && typeof m === "object" && "content" in m ? (m as { content: unknown }).content : "";
    chars += (typeof content === "string" ? content : JSON.stringify(content ?? "")).length + 8;
  }
  return Math.ceil(chars / 3.5);
}

/** Tokens kept free for the reply when checking that a prompt fits the local context. */
// 2048 leaves room for an answer plus a reasoning model's thinking tokens.
const outputReserve = () => Number(process.env.LOCAL_LLM_OUTPUT_RESERVE_TOKENS) || 2048;

/**
 * Removes <think>…</think> reasoning that some local servers put inline in the
 * content (others, like Unsloth Studio / llama.cpp, send it separately as
 * reasoning_content, which never reaches the answer). Works on a token stream.
 */
export function thinkFilter(): ((piece: string) => string) & { flush: () => string } {
  let inThink = false;
  let buf = "";
  const push = (piece: string): string => {
    buf += piece;
    let out = "";
    for (;;) {
      if (inThink) {
        const end = buf.indexOf("</think>");
        if (end < 0) {
          buf = buf.slice(-8); // keep a possible partial closing tag
          return out;
        }
        buf = buf.slice(end + 8).replace(/^\s+/, "");
        inThink = false;
      } else {
        const start = buf.indexOf("<think>");
        if (start < 0) {
          // hold back a possible partial "<think>" at the end
          const keep = /<t?h?i?n?k?$/.exec(buf)?.[0]?.length ?? 0;
          out += buf.slice(0, buf.length - keep);
          buf = buf.slice(buf.length - keep);
          return out;
        }
        out += buf.slice(0, start);
        buf = buf.slice(start + 7);
        inThink = true;
      }
    }
  };
  /** End of stream: release a held-back partial tag (unless inside an unclosed think block). */
  const flush = () => {
    const rest = inThink ? "" : buf;
    buf = "";
    return rest;
  };
  return Object.assign(push, { flush });
}

/**
 * Stream one chat completion with provider fallback.
 * Fallback happens only if a provider fails before emitting any token.
 */
export async function* streamChat(opts: {
  tier: Tier;
  purpose: string;
  messages: BaseMessageLike[];
  messageId?: string;
  signal?: AbortSignal;
  temperature?: number;
  /** Internal: skip the local model (structuredChat's retry after unusable local output). */
  skipLocal?: string;
}): AsyncGenerator<ChatStreamEvent> {
  let targets = await chatTargets(opts.tier, opts.temperature);
  if (!targets.length) {
    throw new Error("No LLM available: the local LLM is not running and OPENROUTER_API_KEY is not set.");
  }
  // Cost cap (public traffic only): no cloud calls once the cap is reached; the local model stays available.
  const blocked = targets.some((t) => t.provider === "openrouter") ? cloudBlocked() : null;
  if (blocked) {
    targets = targets.filter((t) => t.provider !== "openrouter");
    if (!targets.length) throw new Error(blocked);
  }
  let fallbackReason: string | undefined;
  // The local model can't serve this call: send it to the cloud (only if a cloud target remains).
  if (targets[0]?.provider === "local" && targets.length > 1) {
    const ctxTokens = await localChatContext();
    const need = estimatePromptTokens(opts.messages) + outputReserve();
    if (opts.skipLocal) fallbackReason = opts.skipLocal;
    else if (ctxTokens && need > ctxTokens) {
      fallbackReason = `prompt ≈${need - outputReserve()} tokens + ${outputReserve()} for the reply exceeds the local model's ${ctxTokens}-token context`;
    }
    // The reason travels with the cloud target's "provider" event, so the live trace shows it.
    if (fallbackReason) targets = targets.slice(1);
  }

  for (const t of targets) {
    const start = performance.now();
    let text = "";
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    yield { type: "provider", provider: t.provider, model: t.model, fallbackReason };
    // A local model that is still cold-loading can take minutes; give up after a
    // first-token deadline so the user isn't left waiting (cloud fallback).
    const firstToken = new AbortController();
    const timer =
      t.provider === "local" && targets.length > 1
        ? setTimeout(
            () => firstToken.abort(new Error(`no output within ${config.local.firstTokenTimeoutMs()} ms`)),
            config.local.firstTokenTimeoutMs(),
          )
        : undefined;
    const signal = opts.signal ? AbortSignal.any([opts.signal, firstToken.signal]) : firstToken.signal;
    const strip = t.provider === "local" ? thinkFilter() : Object.assign((x: string) => x, { flush: () => "" });
    try {
      const stream = await t.llm.stream(opts.messages, { signal });
      for await (const chunk of stream) {
        const raw = typeof chunk.content === "string" ? chunk.content : chunk.text;
        // The model is alive, even while it only streams reasoning (reasoning_content).
        if (raw || chunk.additional_kwargs?.reasoning_content) clearTimeout(timer);
        const piece = raw ? strip(raw) : "";
        if (piece) {
          clearTimeout(timer);
          text += piece;
          yield { type: "token", text: piece };
        }
        if (chunk.usage_metadata) {
          inputTokens = chunk.usage_metadata.input_tokens;
          outputTokens = chunk.usage_metadata.output_tokens;
        }
      }
      const tail = strip.flush();
      if (tail) {
        text += tail;
        yield { type: "token", text: tail };
      }
      const latencyMs = performance.now() - start;
      logLlmCall({ ...opts, provider: t.provider, model: t.model, latencyMs, inputTokens, outputTokens });
      yield { type: "done", provider: t.provider, model: t.model, latencyMs, inputTokens, outputTokens, text };
      return;
    } catch (e) {
      clearTimeout(timer);
      const reason = firstToken.signal.aborted ? (firstToken.signal.reason as Error) : (e as Error);
      const msg = reason?.message ?? String(e);
      logLlmCall({ ...opts, provider: t.provider, model: t.model, latencyMs: performance.now() - start, error: msg });
      // Mid-stream failures and user aborts can't be retried transparently.
      if (text || opts.signal?.aborted) throw e;
      if (t.provider === "local") markLocalChatFailed();
      fallbackReason = `${t.provider} failed: ${msg.slice(0, 200)}`;
      console.warn(`[llm] ${fallbackReason}`);
    }
  }
  throw new Error(fallbackReason ?? "All LLM providers failed");
}

type ChatOpts = Parameters<typeof streamChat>[0] & {
  /** Receives provider / done events (for the trace); tokens are not forwarded. */
  onEvent?: (e: Exclude<ChatStreamEvent, { type: "token" }>) => void;
};

/** Non-streaming completion with the same routing/fallback as streamChat. */
export async function completeChat(opts: ChatOpts): Promise<Extract<ChatStreamEvent, { type: "done" }>> {
  for await (const ev of streamChat(opts)) {
    if (ev.type === "token") continue;
    opts.onEvent?.(ev);
    if (ev.type === "done") return ev;
  }
  throw new Error("LLM stream ended without a result");
}

/** Pull the first JSON object out of model text (handles ```json fences and chatter). */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  const src = fenced ?? text;
  const start = src.indexOf("{");
  const end = src.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("no JSON object in model output");
  return JSON.parse(src.slice(start, end + 1));
}

/**
 * JSON-structured output that works with any provider (including small local
 * models without tool calling): prompt for JSON, then validate with zod.
 * Returns data = null with an error if the output can't be parsed/validated.
 */
export async function structuredChat<T>(
  opts: ChatOpts & { schema: z.ZodType<T> },
): Promise<{ data: T | null; raw: string; error?: string }> {
  const parse = (text: string): { data: T | null; raw: string; error?: string } => {
    try {
      const parsed = opts.schema.safeParse(extractJson(text));
      if (parsed.success) return { data: parsed.data, raw: text };
      return { data: null, raw: text, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
    } catch (e) {
      return { data: null, raw: text, error: (e as Error).message };
    }
  };
  const res = await completeChat({ temperature: 0, ...opts });
  const out = parse(res.text);
  // Local output the app can't use (small models sometimes break the JSON format):
  // retry this one call on the cloud, if available; otherwise return the failure.
  if (!out.data && res.provider === "local" && config.openrouter.apiKey() && !cloudBlocked()) {
    const reason = `local output unusable (${(out.error ?? "").slice(0, 120)})`;
    console.warn(`[llm] ${opts.purpose}: ${reason}; retrying on OpenRouter`);
    const retry = await completeChat({ temperature: 0, ...opts, skipLocal: reason }).catch(() => null);
    if (retry) return parse(retry.text);
  }
  return out;
}

// ── Embeddings ──────────────────────────────────────────────────────────────

export type EmbedResult = {
  /** Storage key: provider-qualified so different vector spaces never mix. */
  modelKey: string;
  provider: Provider;
  model: string;
  vectors: Float32Array[];
};

const EMBED_BATCH = 32;

function normalise(v: number[]): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return Float32Array.from(v, (x) => x / n);
}

/** Nomic models are trained with task prefixes. */
function prefixFor(model: string, kind: "document" | "query"): string {
  if (/nomic/i.test(model)) return kind === "query" ? "search_query: " : "search_document: ";
  return "";
}

async function embedWith(
  provider: Provider,
  model: string,
  texts: string[],
  kind: "document" | "query",
  localBaseUrl?: string,
): Promise<Float32Array[]> {
  const baseUrl = provider === "local" ? (localBaseUrl ?? config.local.embedBaseUrl()) : config.openrouter.baseUrl;
  const apiKey = provider === "local" ? config.local.apiKey() : config.openrouter.apiKey();
  const prefix = prefixFor(model, kind);
  const out: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const batch = texts.slice(i, i + EMBED_BATCH).map((t) => prefix + t);
    const start = performance.now();
    const res = await fetch(`${baseUrl}/embeddings`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, input: batch }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const error = `${res.status} ${body.slice(0, 200)}`;
      logLlmCall({ purpose: "embed", provider, model, latencyMs: performance.now() - start, error });
      throw new Error(`embedding failed (${provider}/${model}): ${error}`);
    }
    const json = (await res.json()) as { data: { index: number; embedding: number[] }[]; usage?: { prompt_tokens?: number } };
    const sorted = [...json.data].sort((a, b) => a.index - b.index);
    out.push(...sorted.map((d) => normalise(d.embedding)));
    logLlmCall({
      purpose: "embed",
      provider,
      model,
      latencyMs: performance.now() - start,
      inputTokens: json.usage?.prompt_tokens,
    });
  }
  return out;
}

/** The model key embed() will use right now (absent failures). */
export async function activeEmbedModelKey(): Promise<string | null> {
  const local = await localEmbed();
  if (local) return `local:${local.model}`;
  return config.openrouter.apiKey() ? `openrouter:${config.openrouter.embedModel()}` : null;
}

export async function embed(texts: string[], kind: "document" | "query"): Promise<EmbedResult> {
  const local = await localEmbed();
  if (local) {
    try {
      const vectors = await embedWith("local", local.model, texts, kind, local.baseUrl);
      return { modelKey: `local:${local.model}`, provider: "local", model: local.model, vectors };
    } catch (e) {
      markLocalEmbedFailed();
      console.warn(`[llm] local embeddings failed, using OpenRouter: ${(e as Error).message}`);
    }
  }
  if (!config.openrouter.apiKey()) {
    throw new Error("No embedding provider: local embeddings unavailable and OPENROUTER_API_KEY not set.");
  }
  const model = config.openrouter.embedModel();
  const vectors = await embedWith("openrouter", model, texts, kind);
  return { modelKey: `openrouter:${model}`, provider: "openrouter", model, vectors };
}
