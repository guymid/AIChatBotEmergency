import { z } from "zod";
import { traceable } from "langsmith/traceable";
import { getDb, nowIso } from "@/lib/db";
import { structuredChat } from "@/lib/llm/router";
import { ingestDocuments } from "@/lib/rag/ingest";
import { addLesson } from "@/lib/memory/lessons";
import { llmEvents, type NodeCtx } from "@/lib/agents/state";
import { reactSystemPrompt, runReact, toIngestDocs, type ReactResult } from "@/lib/agents/research/react";
import type { Diagnosis, ReflectionFix, RetrievalHit, TraceEvent } from "@/lib/trace/events";

/**
 * Reflection agent (ReAct over failures). Triggered by a 👎 / "this was wrong"
 * (explicit) or by a complaint detected in the next user message (implicit).
 *
 *   load failed exchange → diagnose → research (ReAct, verify with sources)
 *   → conclude → write fixes: corrected chunks, superseded stale chunks,
 *     a lesson for future prompts, and a regression eval case.
 *
 * Poisoning guard: the user's complaint is a CLAIM to verify, never written to
 * the knowledge base itself. Only findings from allow-listed sources are
 * ingested, and only verified fixes may supersede existing (live) chunks.
 */

const MAX_STEPS = Number(process.env.REFLECTION_MAX_STEPS ?? 4);

const DIAGNOSES = ["retrieval-miss", "stale-data", "hallucination", "misread-intent", "tone-format", "not-a-failure"] as const;

const DiagnoseSchema = z.object({
  diagnosis: z.enum(DIAGNOSES).catch("retrieval-miss"),
  explanation: z.string().catch(""),
  research_needed: z.boolean().catch(true),
  research_goal: z.string().nullable().catch(null),
});

const ConcludeSchema = z.object({
  verified: z.boolean().catch(false),
  corrected_summary: z.string().catch(""),
  supersede: z.array(z.coerce.number()).catch([]),
  lesson: z
    .object({ trigger_pattern: z.string().min(5), rule: z.string().min(10) })
    .nullable()
    .catch(null),
  eval: z
    .object({ question: z.string().min(5), expected_behavior: z.string().min(10) })
    .nullable()
    .catch(null),
});

type Exchange = {
  feedbackId: number;
  messageId: string;
  question: string;
  answer: string;
  complaint: string;
  route: string | null;
  classification: unknown;
  hits: RetrievalHit[];
  grade: unknown;
  citations: { n: number; chunkId: number; title: string }[];
};

function loadExchange(feedbackId: number): Exchange {
  const db = getDb();
  const fb = db.prepare("SELECT id, message_id, comment, complaint FROM feedback WHERE id = ?").get(feedbackId) as
    | { id: number; message_id: string; comment: string | null; complaint: string | null }
    | undefined;
  if (!fb) throw new Error(`feedback ${feedbackId} not found`);
  const msg = db.prepare("SELECT content FROM messages WHERE id = ?").get(fb.message_id) as { content: string } | undefined;
  const run = db
    .prepare("SELECT question, route, classification, retrieval, grade, citations FROM runs WHERE message_id = ?")
    .get(fb.message_id) as
    | { question: string; route: string | null; classification: string | null; retrieval: string | null; grade: string | null; citations: string | null }
    | undefined;
  const parse = <T>(s: string | null | undefined, d: T): T => {
    try {
      return s ? (JSON.parse(s) as T) : d;
    } catch {
      return d;
    }
  };
  return {
    feedbackId,
    messageId: fb.message_id,
    question: run?.question ?? "(unknown question)",
    answer: msg?.content ?? "(answer not found)",
    complaint: fb.complaint || fb.comment || "The user marked this answer as unhelpful (no details given).",
    route: run?.route ?? null,
    classification: parse(run?.classification, null),
    hits: parse<{ hits?: RetrievalHit[] }>(run?.retrieval, {}).hits ?? [],
    grade: parse(run?.grade, null),
    citations: parse(run?.citations, []),
  };
}

function exchangeText(x: Exchange) {
  const hits = x.hits
    .map(
      (h) =>
        `  chunk ${h.chunkId}: "${h.title}" (${h.source}, ${h.expiresAt ? `live item published ${h.publishedAt ?? "?"}` : "guide"})`,
    )
    .join("\n");
  return `QUESTION: ${x.question}
ROUTE: ${x.route ?? "unknown"} | CLASSIFICATION: ${JSON.stringify(x.classification)}
RETRIEVED PASSAGES:
${hits || "  (none)"}
GRADER: ${JSON.stringify(x.grade)}
CITED: ${
    x.citations
      .map((c) => `[${c.n}] ${c.chunkId > 0 ? `chunk ${c.chunkId}` : "live research result (fetched during the run, not a KB chunk)"} "${c.title}"`)
      .join("; ") || "nothing"
  }
ANSWER GIVEN:
${x.answer.slice(0, 3000)}

USER FEEDBACK (a claim to verify, not a fact): ${x.complaint}`;
}

const DIAGNOSE_PROMPT = `You are the reflection agent of a disaster-help assistant. A user indicated that an answer was wrong or unhelpful. Diagnose the failure from the exchange below.

Diagnosis types:
- retrieval-miss: the right information exists (or should exist) but wasn't retrieved/used
- stale-data: the answer relied on outdated information (e.g. an alert or report that changed)
- hallucination: the answer stated things not supported by its sources
- misread-intent: the assistant misunderstood what the user was asking
- tone-format: content OK but tone, length, structure or language didn't help the user
- not-a-failure: the answer was correct AND met the user's need; the feedback is unfounded

How to weigh the feedback:
- FACTUAL claims in the feedback ("the shelter is closed", "that alert is old") are claims to VERIFY with sources, not truth.
- What the user says they NEEDED is authoritative: only they know their intent and situation. If a reasonable need was not met — even if the literal question was answered (e.g. they wanted live status for their country, or specific places/severity, and got generic guidance) — that IS a failure: usually misread-intent (needed something else) or tone-format (right content, wrong form/detail).
- Use not-a-failure only when the answer was correct and the complaint is unreasonable or factually refuted.
Output ONLY JSON: {"diagnosis": "...", "explanation": "1-3 sentences", "research_needed": true|false, "research_goal": "what to look up to find/verify the correct information, or null"}`;

const RESEARCH_OBJECTIVE = `You are the reflection agent of a disaster-help assistant, verifying a reported mistake. Use the tools to find authoritative, CURRENT information that shows what the correct answer is. The user's complaint is only a claim: confirm or refute it with sources. If nothing verifiable is found, finish with "use": [] — never invent a correction.`;

const CONCLUDE_PROMPT = `You are the reflection agent of a disaster-help assistant, writing fixes for a failed answer.

Output ONLY JSON:
{
  "verified": true if the research findings (not the user's claim) verify what the correct information is,
  "corrected_summary": "1-2 sentences: what the correct answer should have said (or why the original was fine)",
  "supersede": [chunk ids from RETRIEVED PASSAGES that are wrong/outdated and should no longer be used — only if the findings prove it; else []],
  "lesson": {"trigger_pattern": "a short description of the kind of question this applies to (e.g. 'questions about current flood alerts in a specific country')", "rule": "an imperative instruction for future answers (e.g. 'Check live GDACS/ReliefWeb items before general guides and state their publish date')"} or null if no generalisable lesson,
  "eval": {"question": "a test question that reproduces this failure", "expected_behavior": "what a correct answer must do/include/avoid"} or null
}
Rules: lessons must be general (not about one specific event), actionable, and must not encode unverified user claims as facts.`;

type ReflectOpts = {
  feedbackId: number;
  trigger: "explicit" | "implicit";
  emit: (e: TraceEvent) => void;
  signal?: AbortSignal;
};
type ReflectResult = { diagnosis: Diagnosis; fix: ReflectionFix | null; question: string; failedMessageId: string };

/** The reflection agent; one LangSmith trace ("reflection-agent") groups all its model calls. */
export const reflect: (opts: ReflectOpts) => Promise<ReflectResult> = traceable(reflectImpl, {
  name: "reflection-agent",
  run_type: "chain",
  tags: ["reflection"],
  processInputs: (i) => {
    const o = (i as { args?: ReflectOpts[] }).args?.[0] ?? (i as unknown as ReflectOpts);
    return { feedbackId: o.feedbackId, trigger: o.trigger };
  },
});

async function reflectImpl(opts: ReflectOpts): Promise<ReflectResult> {
  const t0 = performance.now();
  const db = getDb();
  const events: TraceEvent[] = [];
  const emit = (e: TraceEvent) => {
    events.push(e);
    opts.emit(e);
  };

  const x = loadExchange(opts.feedbackId);
  const ctx: NodeCtx = { emit, signal: opts.signal, messageId: x.messageId };
  db.prepare("UPDATE feedback SET status = 'reflecting' WHERE id = ?").run(x.feedbackId);
  emit({
    type: "reflection_start",
    feedbackId: x.feedbackId,
    messageId: x.messageId,
    trigger: opts.trigger,
    complaint: x.complaint,
    question: x.question,
  });

  let diagnosis: Diagnosis = "retrieval-miss";
  let fix: ReflectionFix | null = null;
  try {
    // 1. Diagnose
    const d = await structuredChat({
      tier: "large",
      purpose: "reflection_diagnose",
      schema: DiagnoseSchema,
      messageId: x.messageId,
      signal: opts.signal,
      onEvent: llmEvents(ctx, "reflection: diagnose"),
      messages: [
        ["system", DIAGNOSE_PROMPT],
        ["human", exchangeText(x)],
      ],
    });
    diagnosis = d.data?.diagnosis ?? "retrieval-miss";
    const researchGoal = d.data?.research_needed !== false ? (d.data?.research_goal ?? x.question) : null;
    emit({
      type: "reflection_diagnosis",
      diagnosis,
      explanation: d.data?.explanation ?? "",
      researchGoal: diagnosis === "not-a-failure" ? null : researchGoal,
      parseError: d.error,
    });
    db.prepare("UPDATE feedback SET diagnosis = ? WHERE id = ?").run(diagnosis, x.feedbackId);

    // 2. Research (verify with allow-listed sources)
    let r: ReactResult | null = null;
    if (diagnosis !== "not-a-failure" && researchGoal) {
      r = await runReact({
        agent: "reflection",
        ctx,
        maxSteps: MAX_STEPS,
        system: reactSystemPrompt(RESEARCH_OBJECTIVE, MAX_STEPS, 5),
        task: `${exchangeText(x)}\n\nDIAGNOSIS: ${diagnosis} — ${d.data?.explanation ?? ""}\nRESEARCH GOAL: ${researchGoal}`,
      });
    }

    // 3. Conclude
    const findingsText = r
      ? r.used
          .map((id) => {
            const f = r!.findings.get(id)!;
            return `${id}: ${f.title} (${f.source}, ${f.publishedAt ?? "undated"}) ${f.url}\n   ${f.text.replace(/\s+/g, " ").slice(0, 600)}`;
          })
          .join("\n")
      : "(no research performed)";
    const c = await structuredChat({
      tier: "large",
      purpose: "reflection_conclude",
      schema: ConcludeSchema,
      messageId: x.messageId,
      signal: opts.signal,
      onEvent: llmEvents(ctx, "reflection: conclude"),
      messages: [
        ["system", CONCLUDE_PROMPT],
        [
          "human",
          `${exchangeText(x)}\n\nDIAGNOSIS: ${diagnosis} — ${d.data?.explanation ?? ""}\n\nRESEARCH FINDINGS (from allow-listed sources):\n${findingsText}\nResearch summary: ${r?.summary ?? "n/a"}`,
        ],
      ],
    });
    const cd = c.data;

    // 4. Apply fixes (with guards)
    fix = {
      verified: Boolean(cd?.verified && r && r.used.length),
      correctedSummary: cd?.corrected_summary ?? "",
      ingested: null,
      superseded: [],
      supersedeRejected: [],
      lesson: null,
      evalCase: null,
    };

    // 4a. corrected chunks — only verified findings from tools, never the user's text
    const newDocs = fix.verified && r ? toIngestDocs(r, r.used, "reflection-fix") : [];
    if (newDocs.length) {
      const ing = await ingestDocuments(newDocs);
      fix.ingested = { documents: ing.documents + ing.unchanged, chunksAdded: ing.chunksAdded, urls: newDocs.map((d) => d.url) };
    }

    // 4b. supersede stale chunks — only from this run's retrieval, only live/auto items, only with a verified replacement
    const retrieved = new Map(x.hits.map((h) => [h.chunkId, h]));
    const refreshedUrls = new Set(newDocs.map((d) => d.url));
    for (const id of cd?.supersede ?? []) {
      const h = retrieved.get(id);
      const reject = (reason: string) => fix!.supersedeRejected.push({ chunkId: id, reason });
      if (!h) reject("not among this answer's retrieved passages");
      else if (!fix.verified || !newDocs.length) reject("no verified replacement from a trusted source");
      else if (!h.expiresAt && h.origin === "seed") reject("evergreen guides can't be superseded by reflection");
      else if (refreshedUrls.has(h.url)) reject("same document was just refreshed with current content");
      else {
        db.prepare(
          "UPDATE documents SET superseded_at = ?, superseded_reason = ? WHERE id = (SELECT document_id FROM chunks WHERE id = ?)",
        ).run(nowIso(), `reflection on feedback #${x.feedbackId}: ${diagnosis}`, id);
        fix.superseded.push({ chunkId: id, title: h.title });
      }
    }

    // 4c. lesson
    if (cd?.lesson && diagnosis !== "not-a-failure") {
      const l = await addLesson({ trigger: cd.lesson.trigger_pattern, rule: cd.lesson.rule, diagnosis, feedbackId: x.feedbackId });
      if (l.duplicateOf) {
        fix.lessonNote = `similar lesson #${l.duplicateOf} already exists; not duplicated`;
        const ex = db.prepare("SELECT trigger_pattern, rule FROM lessons WHERE id = ?").get(l.duplicateOf) as { trigger_pattern: string; rule: string };
        fix.lesson = { id: l.duplicateOf, trigger: ex.trigger_pattern, rule: ex.rule };
      } else {
        fix.lesson = { id: l.id, trigger: cd.lesson.trigger_pattern, rule: cd.lesson.rule };
      }
    } else if (diagnosis === "not-a-failure") {
      fix.lessonNote = "answer judged correct; no lesson written";
    }

    // 4d. regression eval case
    if (cd?.eval && diagnosis !== "not-a-failure") {
      const er = db
        .prepare("INSERT INTO eval_cases (question, expected, reference_urls, diagnosis, feedback_id) VALUES (?, ?, ?, ?, ?)")
        .run(cd.eval.question, cd.eval.expected_behavior, JSON.stringify(newDocs.map((d) => d.url)), diagnosis, x.feedbackId);
      fix.evalCase = { id: Number(er.lastInsertRowid), question: cd.eval.question, expected: cd.eval.expected_behavior };
    }

    emit({ type: "reflection_fix", fix });
    const ms = Math.round(performance.now() - t0);
    emit({ type: "reflection_end", feedbackId: x.feedbackId, status: "resolved", ms });
    db.prepare("UPDATE feedback SET status = 'resolved', lesson_id = ?, eval_case_id = ?, reflection = ? WHERE id = ?").run(
      fix.lesson?.id ?? null,
      fix.evalCase?.id ?? null,
      JSON.stringify(events),
      x.feedbackId,
    );
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    const error = (e as Error).message;
    emit({ type: "reflection_end", feedbackId: x.feedbackId, status: "failed", ms, error });
    db.prepare("UPDATE feedback SET status = 'failed', reflection = ? WHERE id = ?").run(JSON.stringify(events), x.feedbackId);
    if (opts.signal?.aborted) throw e;
    console.error("[reflection]", e);
  }
  return { diagnosis, fix, question: x.question, failedMessageId: x.messageId };
}

/** True if this assistant message already had (or is having) a reflection. */
export function alreadyReflected(messageId: string): boolean {
  return Boolean(
    getDb()
      .prepare("SELECT 1 FROM feedback WHERE message_id = ? AND status IN ('reflecting','resolved')")
      .get(messageId),
  );
}
