import { z } from "zod";
import { structuredChat } from "@/lib/llm/router";
import { CLASSIFY_PROMPT, areaContext } from "@/lib/agents/prompts";
import { llmEvents, type NodeCtx, type State, type Update } from "@/lib/agents/state";
import type { Classification } from "@/lib/trace/events";

// Forgiving schema: small local models often get one field wrong; .catch keeps the rest.
const Schema = z.object({
  intent: z
    .enum(["preparedness", "active_event", "evacuation", "medical", "shelter", "recovery", "small_talk", "other"])
    .catch("other"),
  urgency: z.enum(["life_threatening", "urgent", "normal"]).catch("normal"),
  hazard: z
    .string()
    .nullable()
    .catch(null)
    .transform((h) => (h ? h.toLowerCase().trim() : null)),
  location: z.string().nullable().catch(null),
  needs_live_data: z.boolean().catch(false),
  search_query: z.string().catch(""),
  complaint: z.string().nullable().catch(null).default(null),
});

/**
 * Keyword safety net, independent of the model: first-person/present-tense
 * danger. It can only raise urgency, never lower it.
 */
const DANGER_PATTERNS: RegExp[] = [
  /\b(i'?m|i am|we'?re|we are|someone is|somebody is|he'?s|he is|she'?s|she is|they'?re|they are|my \w+ (is|are)|people are)\b[^.?!]{0,40}\b(trapped|stuck under|drowning|bleeding (heavily|badly|a lot)|unconscious|not breathing|can'?t breathe|unresponsive|on fire|buried|having a (heart attack|stroke|seizure))\b/i,
  /\b(water|flood(water)?)\b[^.?!]{0,30}\b(rising|coming in|up to (my|our) (waist|chest|neck))\b[^.?!]{0,40}\b(can'?t (get out|leave|escape)|trapped|stuck|help)\b/i,
  /\b(house|home|building|room|car) is on fire\b/i,
  /\b(help me|please help|sos|mayday)\b[^.?!]{0,60}\b(trapped|dying|drowning|fire|bleeding|injured|hurt)\b/i,
  /\b(can'?t|cannot) breathe\b/i,
];

export function dangerOverride(text: string): string | undefined {
  const hit = DANGER_PATTERNS.map((re) => text.match(re)?.[0]).find(Boolean);
  return hit ? `keyword safety net matched “${hit.slice(0, 60)}”` : undefined;
}

export async function classify(state: State, ctx: NodeCtx): Promise<Update> {
  const convo = state.history
    .slice(-6)
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.slice(0, 600)}`)
    .join("\n");

  const res = await structuredChat({
    tier: "small",
    purpose: "classify",
    schema: Schema,
    messageId: ctx.messageId,
    signal: ctx.signal,
    onEvent: llmEvents(ctx, "classify"),
    messages: [
      ["system", CLASSIFY_PROMPT],
      ["human", `${state.area ? `${areaContext(state.area)}\n\n` : ""}${convo ? `Conversation so far:\n${convo}\n\n` : ""}Latest user message:\n${state.question}`],
    ],
  });

  const d = res.data;
  const c: Classification = {
    intent: d?.intent ?? "other",
    urgency: d?.urgency ?? "normal",
    hazard: d?.hazard ?? null,
    location: d?.location ?? null,
    needsLiveData: d?.needs_live_data ?? false,
    searchQuery: d?.search_query?.trim() || state.question,
    // Only meaningful if there is a previous answer to complain about.
    complaint:
      state.history.some((m) => m.role === "assistant") && d?.complaint && !/^(null|none|n\/?a|no)$/i.test(d.complaint.trim())
        ? d.complaint.trim()
        : null,
    parseError: res.error,
  };

  // Live-data question with no place named: it's about the user's own area.
  if (state.area && !c.location && c.needsLiveData) {
    c.location = state.area.country;
    if (!c.searchQuery.toLowerCase().includes(state.area.country.toLowerCase())) c.searchQuery = `${c.searchQuery} ${state.area.country}`;
  }

  const override = dangerOverride(state.question);
  if (override && c.urgency !== "life_threatening") {
    c.urgency = "life_threatening";
    c.safetyOverride = override;
  }

  const route = c.urgency === "life_threatening" ? "safety" : c.intent === "small_talk" ? "direct" : "rag";
  ctx.emit({ type: "classification", result: c, route });
  return { classification: c, route };
}
