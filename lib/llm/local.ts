import { config } from "@/lib/config";

/**
 * Detects which local OpenAI-compatible servers are running and what they can
 * serve. Chat and embeddings are discovered separately, so e.g. Unsloth Studio
 * can serve chat while LM Studio serves the embedding model the knowledge base
 * was indexed with.
 *
 * Servers probed (first with a usable model wins, per capability):
 *  - LOCAL_LLM_BASE_URL / LOCAL_EMBED_BASE_URL if set (then only that server), else
 *  - Unsloth Studio  http://localhost:8888/v1   (/v1/models carries loaded + context_length)
 *  - LM Studio       http://localhost:1234/v1   (/api/v0/models carries type, state, context)
 *  - Ollama          http://localhost:11434/v1  (/api/ps carries the loaded context)
 *  - llama.cpp       http://localhost:8080/v1   (/props carries n_ctx)
 * Only models that are loaded (or that the server loads on demand, like Ollama) are used.
 *
 * The chat model's context window is detected too, so the router can send a call
 * that won't fit to the cloud instead of letting the server truncate it.
 * LOCAL_LLM_MODEL / LOCAL_EMBED_MODEL / LOCAL_LLM_CONTEXT_TOKENS override detection.
 */
export type LocalStatus = {
  reachable: boolean;
  /** Chat server (or the first reachable server if none serves chat). */
  baseUrl: string;
  chatModel: string | null;
  /** Server that serves the embedding model (may differ from the chat server). */
  embedBaseUrl: string | null;
  embedModel: string | null;
  /** Context window of the chat model in tokens, if known. */
  chatContextTokens: number | null;
  /** What was found on each probed server (for the status panel and check:llm). */
  servers: { baseUrl: string; kind: string; chat: string | null; embed: string | null; context: number | null; error?: string }[];
  checkedAt: string;
  error?: string;
  /** Set when a chat call failed recently; chat is routed to the cloud until then. */
  chatCooldownUntil?: string;
};

const CACHE_MS = 15_000;
const COOLDOWN_MS = 60_000;
const PROBE_TIMEOUT_MS = 1_500;

const DEFAULT_SERVERS = [
  "http://localhost:8888/v1", // Unsloth Studio
  "http://localhost:1234/v1", // LM Studio
  "http://localhost:11434/v1", // Ollama
  "http://localhost:8080/v1", // llama.cpp server
];

const g = globalThis as unknown as {
  __localStatus?: { value: LocalStatus; at: number };
  __localChatFailedAt?: number;
  __localEmbedFailedAt?: number;
};

function authHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${config.local.apiKey()}` };
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: authHeaders(), signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), cache: "no-store" });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

type ModelEntry = {
  id: string;
  owned_by?: string;
  // Unsloth Studio / llama.cpp style
  loaded?: boolean;
  status?: { value?: string } | string;
  context_length?: number;
  // LM Studio v0 style
  type?: string;
  state?: string;
  loaded_context_length?: number;
  max_context_length?: number;
};

const isEmbed = (id: string, type?: string) => type === "embeddings" || /embed/i.test(id);

type Probe = LocalStatus["servers"][number];

async function probe(baseUrl: string): Promise<Probe> {
  const out: Probe = { baseUrl, kind: "openai-compatible", chat: null, embed: null, context: null };
  let entries: ModelEntry[];
  try {
    entries = ((await getJson(`${baseUrl}/models`)) as { data?: ModelEntry[] }).data ?? [];
  } catch (e) {
    return { ...out, error: (e as Error).message };
  }
  const root = baseUrl.replace(/\/v1$/, "");

  // LM Studio: richer list with model type and load state.
  try {
    const v0 = ((await getJson(`${root}/api/v0/models`)) as { data?: ModelEntry[] }).data;
    if (Array.isArray(v0)) {
      const loaded = (m: ModelEntry) => m.state === "loaded";
      const chat = v0.find((m) => (m.type === "llm" || m.type === "vlm") && loaded(m));
      const embed = v0.find((m) => m.type === "embeddings" && loaded(m)) ?? v0.find((m) => m.type === "embeddings");
      return {
        ...out,
        kind: "LM Studio",
        chat: chat?.id ?? null,
        embed: embed?.id ?? null,
        context: chat?.loaded_context_length ?? chat?.max_context_length ?? null,
      };
    }
  } catch {
    /* not LM Studio */
  }

  // Servers that report load state per model (Unsloth Studio, llama-swap…): only loaded models.
  const hasLoadState = entries.some((m) => typeof m.loaded === "boolean" || m.status !== undefined);
  const isLoaded = (m: ModelEntry) =>
    !hasLoadState || m.loaded === true || (typeof m.status === "object" ? m.status?.value === "loaded" : m.status === "loaded");
  const usable = entries.filter(isLoaded);
  const chat = usable.find((m) => !isEmbed(m.id, m.type)) ?? null;
  const embed = usable.find((m) => isEmbed(m.id, m.type)) ?? null;
  if (entries.some((m) => m.owned_by === "unsloth-studio")) out.kind = "Unsloth Studio";
  out.chat = chat?.id ?? null;
  out.embed = embed?.id ?? null;
  out.context = chat?.context_length ?? null;

  if (out.chat && !out.context) {
    // Ollama: /api/ps lists loaded models with their runtime context.
    try {
      const ps = (await getJson(`${root}/api/ps`)) as { models?: { name?: string; model?: string; context_length?: number }[] };
      if (Array.isArray(ps.models)) {
        out.kind = "Ollama";
        const m = ps.models.find((x) => x.name === out.chat || x.model === out.chat);
        out.context = m?.context_length ?? 4096; // not loaded yet: assume Ollama's default num_ctx
      }
    } catch {
      /* not Ollama */
    }
  }
  if (out.chat && !out.context) {
    // llama.cpp server: /props carries the slot context size.
    try {
      const props = (await getJson(`${root}/props`)) as { default_generation_settings?: { n_ctx?: number }; n_ctx?: number };
      out.context = props.default_generation_settings?.n_ctx ?? props.n_ctx ?? null;
      if (out.context && out.kind === "openai-compatible") out.kind = "llama.cpp";
    } catch {
      /* unknown server: context unknown */
    }
  }
  return out;
}

async function detect(): Promise<LocalStatus> {
  const chatUrls = config.local.baseUrlOverride() ? [config.local.baseUrl()] : DEFAULT_SERVERS;
  const embedUrls = config.local.embedBaseUrlOverride()
    ? [config.local.embedBaseUrl()]
    : config.local.baseUrlOverride()
      ? [config.local.baseUrl()]
      : DEFAULT_SERVERS;
  const base: LocalStatus = {
    reachable: false,
    baseUrl: chatUrls[0],
    chatModel: null,
    embedBaseUrl: null,
    embedModel: null,
    chatContextTokens: null,
    servers: [],
    checkedAt: new Date().toISOString(),
  };
  if (config.local.disabled()) return { ...base, error: "disabled by LOCAL_LLM_DISABLED" };

  const urls = [...new Set([...chatUrls, ...embedUrls])];
  const probes = await Promise.all(urls.map(probe));
  const byUrl = new Map(probes.map((p) => [p.baseUrl, p]));
  const wantChat = config.local.chatModel();
  const wantEmbed = config.local.embedModel();

  const chatServer = chatUrls.map((u) => byUrl.get(u)!).find((p) => !p.error && (p.chat || wantChat));
  const embedServer = embedUrls.map((u) => byUrl.get(u)!).find((p) => !p.error && (p.embed || wantEmbed));
  const reachable = probes.filter((p) => !p.error);
  const override = Number(process.env.LOCAL_LLM_CONTEXT_TOKENS);

  return {
    ...base,
    reachable: reachable.length > 0,
    baseUrl: chatServer?.baseUrl ?? reachable[0]?.baseUrl ?? base.baseUrl,
    chatModel: chatServer ? wantChat || chatServer.chat : null,
    chatContextTokens: override > 0 ? override : (chatServer?.context ?? null),
    embedBaseUrl: embedServer?.baseUrl ?? null,
    embedModel: embedServer ? wantEmbed || embedServer.embed : null,
    servers: probes,
    error: reachable.length ? undefined : "no local LLM server reachable",
  };
}

export async function getLocalStatus(force = false): Promise<LocalStatus> {
  const cached = g.__localStatus;
  let status: LocalStatus;
  if (!force && cached && Date.now() - cached.at < CACHE_MS) {
    status = cached.value;
  } else {
    status = await detect();
    g.__localStatus = { value: status, at: Date.now() };
  }
  const failedAt = g.__localChatFailedAt;
  if (failedAt && Date.now() - failedAt < COOLDOWN_MS) {
    return { ...status, chatCooldownUntil: new Date(failedAt + COOLDOWN_MS).toISOString() };
  }
  return status;
}

export type LocalServer = { baseUrl: string; model: string };

/** Local chat server + model to use right now, or null if calls should go to the cloud. */
export async function localChat(): Promise<LocalServer | null> {
  const s = await getLocalStatus();
  return s.chatModel && !s.chatCooldownUntil ? { baseUrl: s.baseUrl, model: s.chatModel } : null;
}

/** Local chat model id (or null). */
export async function localChatModel(): Promise<string | null> {
  return (await localChat())?.model ?? null;
}

/** Context window (tokens) of the local chat model, or null if unknown. */
export async function localChatContext(): Promise<number | null> {
  return (await getLocalStatus()).chatContextTokens;
}

export async function localEmbed(): Promise<LocalServer | null> {
  const s = await getLocalStatus();
  const failedAt = g.__localEmbedFailedAt;
  if (failedAt && Date.now() - failedAt < COOLDOWN_MS) return null;
  return s.embedModel && s.embedBaseUrl ? { baseUrl: s.embedBaseUrl, model: s.embedModel } : null;
}

export async function localEmbedModel(): Promise<string | null> {
  return (await localEmbed())?.model ?? null;
}

export function markLocalChatFailed() {
  g.__localChatFailedAt = Date.now();
}
export function markLocalEmbedFailed() {
  g.__localEmbedFailedAt = Date.now();
}
