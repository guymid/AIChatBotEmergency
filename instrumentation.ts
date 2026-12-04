/** Runs once when the Next.js server starts. */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { configureLangSmith } = await import("@/lib/langsmith");
    configureLangSmith(); // tracing on when LANGSMITH_API_KEY is set (opt out: LANGSMITH_TRACING=false)
    const { startFeedScheduler } = await import("@/lib/sources/scheduler");
    startFeedScheduler();
  }
}
