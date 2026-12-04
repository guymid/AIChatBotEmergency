import { hybridSearch } from "@/lib/rag/search";
import { lessonCandidates } from "@/lib/memory/lessons";
import type { NodeCtx, State, Update } from "@/lib/agents/state";

const TOP_K = Number(process.env.RETRIEVAL_TOP_K ?? 6);

export async function retrieve(state: State, ctx: NodeCtx): Promise<Update> {
  const c = state.classification;
  // The classifier's standalone query resolves follow-ups ("what about there?").
  const query = c?.searchQuery || state.question;
  // Knowledge base and reflection memory are searched in parallel. Lessons found
  // here are only candidates: the grader confirms which apply (and emits them).
  const [r, lessons] = await Promise.all([hybridSearch(query, { k: TOP_K }), lessonCandidates(query)]);

  ctx.emit({
    type: "retrieval",
    query,
    embedModel: r.embedModel,
    vectorCandidates: r.vectorCandidates,
    ftsCandidates: r.ftsCandidates,
    ftsQuery: r.ftsQuery,
    ms: r.ms,
    note: r.note,
    // Don't ship whole chunks to the browser; the snippet is enough for the panel.
    hits: r.hits.map((h) => {
      const { content, ...rest } = h;
      void content;
      return rest;
    }),
  });
  return { hits: r.hits, lessons };
}
