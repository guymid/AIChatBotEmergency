import { encodeSse, type TraceEvent } from "./events";

/** Build an SSE Response whose body is produced by `run(send)`. */
export function sseResponse(run: (send: (e: TraceEvent) => void) => Promise<void>): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (e: TraceEvent) => {
        try {
          controller.enqueue(encodeSse(e));
        } catch {
          /* client went away */
        }
      };
      try {
        await run(send);
      } catch (e) {
        console.error("[sse]", e);
        send({ type: "error", message: (e as Error).message ?? "Something went wrong" });
      } finally {
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
