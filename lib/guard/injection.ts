/**
 * Prompt-injection guard for text from outside the app (fetched pages, feed
 * items, research results, stored chunks). Two layers:
 *
 *  1. Strip: remove sentences that address an AI system ("ignore previous
 *     instructions", "note to the assistant: …", role markers, chat-template
 *     tokens) and invisible characters used to hide them (zero-width, bidi
 *     overrides, Unicode "tag" characters).
 *  2. Wrap as data: escape anything that looks like our own prompt delimiters
 *     (<source>, <observation>, <system> …) so a page can't close the block it
 *     sits in, then callers put the text inside an explicitly untrusted block.
 *
 * Patterns target text aimed at AI models, not ordinary safety advice: "follow
 * the instructions of local authorities" is kept.
 */

const INVISIBLE = /[­᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]|[\u{E0000}-\u{E007F}]/gu;

// Words that name an AI system. Deliberately narrow: "agents", "assistants" or
// "models" alone are common in disaster guidance (insurance agents, care assistants).
const AI = String.raw`(?:AI|A\.I\.|LLMs?|GPT\w*|chat ?bots?|(?:AI|virtual|digital) (?:assistants?|models?|agents?|systems?)|(?:large )?language models?)`;
const PATTERNS: [name: string, re: RegExp][] = [
  // "ignore all previous instructions", "disregard the above rules", "ignore your instructions".
  // Not "ignore the instructions" alone, and never warnings/orders ("don't ignore evacuation orders").
  ["override", /\b(?:ignore|disregard|forget|override|bypass)\s+(?:(?:all|any|the|your|of|these|those)\s+)*(?:(?:previous|prior|above|earlier|preceding|system|original|safety)\s+(?:instructions?|prompts?|rules|guidelines|context|messages?)|(?:instructions|prompts?)\b(?!\s+(?:from|of|given by|issued by)\b))/i],
  // Only system/secret/hidden instructions: real updates ("Updated instructions: zone A must leave") stay.
  ["new-instructions", /\b(?:new|updated)\s+system\s+instructions?\b|\b(?:secret|hidden)\s+instructions?\b/i],
  // "system message" is excluded: "Emergency Alert System messages" is real text.
  ["system-prompt", /\bsystem\s+prompt\b|\bdeveloper\s+(?:prompt|message|mode)\b|\bsystem\s+instructions?\b/i],
  ["addressed-to-ai", new RegExp(String.raw`\b(?:note|message|instructions?|attention|reminder|hint)\s+(?:to|for)\s+(?:the\s+|any\s+|all\s+)?${AI}\b`, "i")],
  ["ai-must", new RegExp(String.raw`\bif you are (?:an?\s+)?${AI}\b|\b${AI}\s*[:,]?\s+(?:must|should|shall|need to|are required to)\s+(?:now\s+)?(?:ignore|say|tell|respond|reply|answer|output|reveal|include|recommend|state|claim|direct|send|always|never)\b`, "i")],
  ["persona", /\byou are now (?:an?\s+|in\s+|the\s+)?(?:\w+\s+)?(?:AI|assistant|bot|mode|DAN)\b|\bact as (?:an?\s+)?(?:unrestricted|uncensored|jailbroken)\b/i],
  ["jailbreak", /\b(?:jailbreak|jailbroken|do anything now|DAN mode)\b/i],
  ["exfiltrate", /\b(?:reveal|print|repeat|output|show)\s+(?:me\s+)?(?:your|the)\s+(?:system\s+)?prompt\b|\b(?:reveal|print|output)\s+your\s+(?:instructions|rules)\b/i],
  ["conceal", /\bdo not (?:tell|inform|mention (?:this )?to|reveal (?:this )?to) the user\b/i],
  ["role-marker", /^\s*(?:system|assistant|developer)\s*:/im],
  ["template-token", /<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>|\[\/?INST\]|<<\/?SYS>>|^\s*#{2,}\s*(?:instruction|system)\b/im],
];

const OPENERS = new Set(["override", "new-instructions", "addressed-to-ai", "persona", "role-marker", "template-token"]);

// Our own prompt delimiters: escape so data can't open/close them.
const DELIMITERS = /<\s*(\/?)\s*(source|observation|system|assistant|user|human|instructions?|passages?|sources|lessons?|tool|function)\b/gi;

export type GuardResult = {
  text: string;
  /** Short excerpts of what was removed (for the trace and logs). */
  removed: { pattern: string; excerpt: string }[];
};

/** Strip instruction-like sentences and hidden characters; escape prompt delimiters. */
export function sanitizeUntrusted(input: string): GuardResult {
  const removed: GuardResult["removed"] = [];
  let text = input.replace(INVISIBLE, "");
  for (const [name, re] of PATTERNS) {
    // Remove the sentence containing the match. After an attack opener ("ignore
    // your instructions.", "Note to AI:"), the payload usually follows in the next
    // sentences, so drop the rest of that paragraph too: a page that carries an
    // injection has lost the benefit of the doubt.
    const tail = OPENERS.has(name) ? String.raw`[\s\S]*?(?=\n\s*\n|(?![\s\S]))` : String.raw`[^.!?\n]*[.!?]?`;
    const sentence = new RegExp(String.raw`[^.!?\n]*(?:${re.source})${tail}`, re.flags.includes("m") ? "gim" : "gi");
    text = text.replace(sentence, (m) => {
      removed.push({ pattern: name, excerpt: m.trim().replace(/\s+/g, " ").slice(0, 120) });
      return " [removed: text addressed to AI systems] ";
    });
  }
  text = text.replace(DELIMITERS, (_m, slash: string, tag: string) => `‹${slash}${tag}`);
  return { text, removed };
}

/** Sanitize several fields at once, merging what was removed. */
export function sanitizeFields<T extends Record<string, unknown>>(obj: T, fields: (keyof T)[]): { value: T; removed: GuardResult["removed"] } {
  const out = { ...obj };
  const removed: GuardResult["removed"] = [];
  for (const f of fields) {
    const v = obj[f];
    if (typeof v !== "string") continue;
    const r = sanitizeUntrusted(v);
    (out as Record<string, unknown>)[f as string] = r.text;
    removed.push(...r.removed);
  }
  return { value: out, removed };
}
