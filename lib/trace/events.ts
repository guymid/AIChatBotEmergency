/**
 * Typed events streamed to the browser over SSE. The chat pane consumes
 * `token` and `citations`; the AI Ops panel consumes everything.
 * Later phases add tool_call, lesson_applied, reflection steps, …
 */
export type ProviderName = "local" | "openrouter";
/** Which ReAct agent produced a research_step / tool_result / research_done event. */
export type AgentName = "research" | "reflection";
export type NodeName = "classify" | "safety" | "retrieve" | "grade" | "research" | "answer";

export type Classification = {
  intent: "preparedness" | "active_event" | "evacuation" | "medical" | "shelter" | "recovery" | "small_talk" | "other";
  urgency: "life_threatening" | "urgent" | "normal";
  hazard: string | null;
  location: string | null;
  needsLiveData: boolean;
  searchQuery: string;
  /** What the user says was wrong with the previous answer (implicit negative feedback), if anything. */
  complaint?: string | null;
  /** Set when the keyword safety net overrode the model's urgency. */
  safetyOverride?: string;
  /** Set when the model output could not be parsed and defaults were used. */
  parseError?: string;
};

export type RetrievalHit = {
  n?: number; // citation number, once in the answer context
  chunkId: number;
  title: string;
  source: string;
  url: string;
  origin: string;
  hazardType: string | null;
  region: string | null;
  publishedAt: string | null;
  fetchedAt: string;
  expiresAt: string | null;
  snippet: string;
  vectorScore?: number;
  vectorRank?: number;
  ftsRank?: number;
  rrf: number;
};

export type Grade = {
  relevantChunkIds: number[];
  /** The passages support a safe, useful answer (gap "none" or "minor"). */
  sufficient: boolean;
  /** What the passages lack: none · minor (details) · core (the topic itself) · live (current information). */
  gap?: "none" | "minor" | "core" | "live";
  /** Whether the research agent runs next, and why (absent in traces from before this field). */
  research?: { run: boolean; reason: string };
  reasoning: string;
  parseError?: string;
};

export type ResearchFinding = {
  id: string;
  title: string;
  source: string;
  url: string;
  publishedAt: string | null;
  region: string | null;
};

export type Diagnosis = "retrieval-miss" | "stale-data" | "hallucination" | "misread-intent" | "tone-format" | "not-a-failure";

export type AppliedLesson = { id: number; rule: string; trigger: string; score: number };

export type ReflectionFix = {
  verified: boolean;
  correctedSummary: string;
  ingested: { documents: number; chunksAdded: number; urls: string[] } | null;
  superseded: { chunkId: number; title: string }[];
  supersedeRejected: { chunkId: number; reason: string }[];
  lesson: { id: number; trigger: string; rule: string } | null;
  lessonNote?: string;
  evalCase: { id: number; question: string; expected: string } | null;
};

export type Citation = { n: number; chunkId: number; title: string; url: string; source: string; fetchedAt: string; live: boolean };

export type TraceEvent =
  | { type: "run_start"; runId: string; threadId: string; messageId: string; at: string }
  | { type: "node_start"; node: NodeName }
  | { type: "node_end"; node: NodeName; ms: number; error?: string }
  | { type: "provider"; provider: ProviderName; model: string; purpose: string; fallbackReason?: string }
  | {
      type: "llm_end";
      purpose: string;
      provider: ProviderName;
      model: string;
      latencyMs: number;
      inputTokens?: number;
      outputTokens?: number;
    }
  | { type: "classification"; result: Classification; route: "rag" | "safety" | "direct" }
  | {
      type: "retrieval";
      query: string;
      embedModel: string | null;
      vectorCandidates: number;
      ftsCandidates: number;
      ftsQuery: string;
      hits: RetrievalHit[];
      ms: number;
      note?: string;
    }
  | { type: "grade"; result: Grade; kept: number; total: number }
  | { type: "research_step"; agent: AgentName; step: number; thought: string; action: string; args: Record<string, unknown>; error?: string }
  | {
      type: "tool_result";
      agent: AgentName;
      step: number;
      tool: string;
      ok: boolean;
      ms: number;
      note?: string;
      error?: string;
      findings: ResearchFinding[];
    }
  | { type: "research_done"; agent: AgentName; used: string[]; summary: string; steps: number; findings: number }
  | {
      type: "ingest";
      documents: number;
      unchanged: number;
      chunksAdded: number;
      embedded: number;
      embedModel?: string;
      ms: number;
      urls: string[];
      error?: string;
    }
  /** Lessons the grader confirmed for this question; `rejected` = similar by text but judged not to apply. */
  | { type: "lessons_applied"; lessons: AppliedLesson[]; rejected?: AppliedLesson[] }
  /** The prompt-injection guard removed instruction-like text from fetched content. */
  | { type: "guard"; where: "research" | "reflection" | "grade" | "answer"; title: string; url: string; removed: { pattern: string; excerpt: string }[] }
  | {
      type: "reflection_start";
      feedbackId: number;
      messageId: string;
      trigger: "explicit" | "implicit";
      complaint: string;
      question: string;
    }
  | { type: "reflection_diagnosis"; diagnosis: Diagnosis; explanation: string; researchGoal: string | null; parseError?: string }
  | { type: "reflection_fix"; fix: ReflectionFix }
  | { type: "reflection_end"; feedbackId: number; status: "resolved" | "failed"; ms: number; error?: string }
  /** A corrected answer follows (same stream); its tokens belong to this new assistant message. */
  | { type: "regen_start"; messageId: string; replaces: string }
  | { type: "token"; text: string }
  | { type: "citations"; used: Citation[]; considered: number }
  | { type: "run_end"; messageId: string; totalMs: number }
  | { type: "error"; message: string }
  /** The visitor's general area used for this turn (null = none). */
  | { type: "area"; label: string | null; countryCode: string | null; source: "proxy" | "ip" | "user" | null; emergency: string | null }
  /** Informational message for the user (e.g. a usage limit switched the turn to the local model). */
  | { type: "notice"; message: string };

export function encodeSse(e: TraceEvent): Uint8Array {
  return new TextEncoder().encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
}

/** Incremental SSE parser for the browser (fetch + ReadableStream). */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<TraceEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const data = frame
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (data) yield JSON.parse(data) as TraceEvent;
    }
  }
}
