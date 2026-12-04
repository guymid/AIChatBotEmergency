import { streamChat } from "@/lib/llm/router";
import { SAFETY_FALLBACK_STEPS, SAFETY_GUIDANCE_PROMPT, areaContext, safetyHeader } from "@/lib/agents/prompts";
import { llmEvents, type NodeCtx, type State, type Update } from "@/lib/agents/state";

/**
 * Life-threatening fast path: the emergency-number message is fixed text and is
 * sent before any model call, so it reaches the user even if every LLM is down.
 * Then a short model-written list of immediate steps (or fixed steps on failure).
 */
export async function safety(state: State, ctx: NodeCtx): Promise<Update> {
  const header = safetyHeader(state.area);
  let text = header;
  ctx.emit({ type: "token", text: header });

  try {
    const onEvent = llmEvents(ctx, "safety_guidance");
    for await (const ev of streamChat({
      tier: "small",
      purpose: "safety_guidance",
      messageId: ctx.messageId,
      signal: ctx.signal,
      messages: [
        ["system", SAFETY_GUIDANCE_PROMPT + (state.area ? `\n${areaContext(state.area)}` : "")],
        ["human", state.question],
      ],
    })) {
      if (ev.type === "token") {
        text += ev.text;
        ctx.emit({ type: "token", text: ev.text });
      } else onEvent(ev);
    }
  } catch (e) {
    if (ctx.signal?.aborted) throw e;
    // Model failed: fall back to fixed steps so the user still gets guidance.
    const fallback = (text === header ? "" : "\n\n") + SAFETY_FALLBACK_STEPS;
    text += fallback;
    ctx.emit({ type: "token", text: fallback });
  }
  return { finalAnswer: text, citations: [] };
}
