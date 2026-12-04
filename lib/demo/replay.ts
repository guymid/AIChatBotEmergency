import { encodeSse, type TraceEvent } from "@/lib/trace/events";

/**
 * The demo scenario: a real session recorded by `npm run demo:record`
 * (public/demo/scenario.json) and replayed in the browser through the same
 * SSE consumer as live answers, so chat, trace, reflection card and agent
 * graph all behave as they did. Replays call no models and cost nothing.
 */
export type RecordedEvent = { t: number; e: TraceEvent };
export type DemoScenario = {
  version: 1;
  recordedAt: string;
  title: string;
  description: string;
  steps: [{ kind: "chat"; question: string; events: RecordedEvent[] }, { kind: "feedback"; comment: string; events: RecordedEvent[] }];
};

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const id = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(id), reject(signal.reason)), { once: true });
  });

/**
 * A fetch-like Response whose SSE body re-emits recorded events with their
 * original rhythm, sped up and with long waits (model latency) shortened.
 */
export function replayResponse(
  events: RecordedEvent[],
  opts: { signal: AbortSignal; speed?: number; maxGapMs?: number; onEvent?: (e: TraceEvent) => void },
): Response {
  const speed = opts.speed ?? 1.5;
  const maxGap = opts.maxGapMs ?? 1200;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let prev = 0;
      try {
        for (const { t, e } of events) {
          const gap = Math.min(maxGap, Math.max(0, t - prev) / speed);
          prev = t;
          if (gap > 4) await sleep(gap, opts.signal);
          opts.onEvent?.(e);
          controller.enqueue(encodeSse(e));
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

export async function loadScenario(): Promise<DemoScenario> {
  const res = await fetch("/demo/scenario.json", { cache: "no-store" });
  if (!res.ok) throw new Error(res.status === 404 ? "No demo recorded yet: run `npm run demo:record` with the app running." : `HTTP ${res.status}`);
  const s = (await res.json()) as DemoScenario;
  if (s.version !== 1 || s.steps?.length !== 2) throw new Error("demo file has an unexpected format; re-record it");
  return s;
}
