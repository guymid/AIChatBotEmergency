/** Central, typed access to environment configuration. Server-only. */

function str(name: string, fallback = ""): string {
  const v = process.env[name];
  return v === undefined || v.trim() === "" ? fallback : v.trim();
}

export const config = {
  openrouter: {
    apiKey: () => str("OPENROUTER_API_KEY"),
    baseUrl: "https://openrouter.ai/api/v1",
    largeModel: () => str("LLM_LARGE_MODEL", "anthropic/claude-sonnet-5.5"),
    smallModel: () => str("LLM_SMALL_MODEL", "anthropic/claude-haiku-5.5"),
    embedModel: () => str("OPENROUTER_EMBED_MODEL", "openai/text-embedding-3-small"),
  },
  local: {
    apiKey: () => str("LOCAL_LLM_API_KEY", "local"),
    /** Set only to pin one local server; otherwise known local servers are auto-discovered (lib/llm/local.ts). */
    baseUrlOverride: () => Boolean(str("LOCAL_LLM_BASE_URL")),
    baseUrl: () => str("LOCAL_LLM_BASE_URL", "http://localhost:1234/v1").replace(/\/+$/, ""),
    embedBaseUrlOverride: () => Boolean(str("LOCAL_EMBED_BASE_URL")),
    embedBaseUrl: () => str("LOCAL_EMBED_BASE_URL", str("LOCAL_LLM_BASE_URL", "http://localhost:1234/v1")).replace(/\/+$/, ""),
    chatModel: () => str("LOCAL_LLM_MODEL"),
    embedModel: () => str("LOCAL_EMBED_MODEL"),
    disabled: () => str("LOCAL_LLM_DISABLED") === "true",
    /** Fall back to the cloud if the local model produces nothing within this time. */
    firstTokenTimeoutMs: () => Number(str("LOCAL_LLM_FIRST_TOKEN_TIMEOUT_MS", "90000")) || 90_000,
  },
  databasePath: () => str("DATABASE_PATH", "data/app.db"),
  reliefwebAppname: () => str("RELIEFWEB_APPNAME"),
  userAgent: "aichatbotemergency/0.1 (+disaster-help demo)",
};
