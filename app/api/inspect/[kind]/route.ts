import { connection } from "next/server";
import {
  evalsOverview,
  feedbackLog,
  graphOverview,
  lessonsList,
  ragDocument,
  ragDocuments,
  ragTestQuery,
  sourcesOverview,
} from "@/lib/inspect/queries";
import { limitRequest, refusalResponse } from "@/lib/guard/http";
import { withScope } from "@/lib/guard/scope";

/**
 * Read-only data for the AI Ops "Inspect" drawers.
 *   /api/inspect/rag               documents (filters: q, origin, source, hazard, status, page)
 *   /api/inspect/rag?doc=ID        one document with its chunks and the runs that used it
 *   /api/inspect/rag?test=QUERY    ranked hybrid-search hits + lesson similarity for a query
 *   /api/inspect/evals[?run=ID]    offline experiments (+ one run's cases) and online-eval scores
 *   /api/inspect/lessons | feedback | sources | graph
 */
export async function GET(req: Request, { params }: { params: Promise<{ kind: string }> }) {
  await connection(); // synchronous SQLite reads happen at request time
  const limited = limitRequest(req, "inspect");
  if ("status" in limited) return refusalResponse(limited);
  const { kind } = await params;
  const p = new URL(req.url).searchParams;
  try {
    switch (kind) {
      case "rag": {
        const test = p.get("test")?.trim();
        if (test) {
          // Embeds the query: attribute it like a chat call.
          const run = () => ragTestQuery(test.slice(0, 500), Math.min(20, Number(p.get("k")) || 10));
          return Response.json(await withScope({ client: limited.client, origin: "web" }, run));
        }
        const doc = Number(p.get("doc"));
        if (doc) {
          const d = ragDocument(doc);
          return d ? Response.json(d) : Response.json({ error: "document not found" }, { status: 404 });
        }
        return Response.json(await ragDocuments(p));
      }
      case "lessons":
        return Response.json(lessonsList());
      case "feedback":
        return Response.json(feedbackLog(p));
      case "sources":
        return Response.json(sourcesOverview());
      case "evals":
        return Response.json(evalsOverview(p));
      case "graph":
        return Response.json(await graphOverview());
      default:
        return Response.json({ error: `unknown inspect kind "${kind}"` }, { status: 404 });
    }
  } catch (e) {
    console.error("[inspect]", kind, e);
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
