import { langsmithStatus, runUrl } from "@/lib/langsmith";

/** "View in LangSmith": redirect to a traced run (our run id = the LangSmith root run id). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return Response.json({ error: "invalid run id" }, { status: 400 });
  if (!langsmithStatus().tracing) return Response.json({ error: "LangSmith tracing is off (set LANGSMITH_API_KEY)" }, { status: 404 });
  try {
    const url = await runUrl(id);
    if (!url) return Response.json({ error: "run not found in LangSmith" }, { status: 404 });
    return Response.redirect(url, 302);
  } catch (e) {
    // Traces upload in batches; a run that just finished may not be visible yet.
    return Response.json({ error: `LangSmith lookup failed: ${(e as Error).message}` }, { status: 502 });
  }
}
