"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { parseSse, type Citation, type Diagnosis, type NodeName, type ReflectionFix, type TraceEvent } from "@/lib/trace/events";
import { OpsPanel, type TurnTrace } from "@/components/ops-panel/OpsPanel";
import { Markdown } from "./Markdown";
import { FeedbackBar, type FeedbackState } from "./Feedback";
import { loadScenario, replayResponse, type DemoScenario } from "@/lib/demo/replay";
import { AreaBar, type AreaChoice, type SessionInfo } from "./AreaBar";
import { uuid } from "@/lib/uuid";
import { inCountry } from "@/lib/geo/emergency";

const AREA_KEY = "area-choice";

type ChatMessage = {
  id: string;
  /** The server's message id (needed for feedback), from run_start / regen_start. */
  serverId?: string;
  role: "user" | "assistant";
  content: string;
  error?: boolean;
  citations?: Citation[];
  step?: NodeName;
  complete?: boolean;
  feedback?: FeedbackState;
  /** Regenerated after the reflection agent fixed the previous answer. */
  revised?: boolean;
  /** Informational note from the server (e.g. usage limit → local model only). */
  notice?: string;
};

/** Demo replay progress, shown as a caption over the chat. */
type DemoState = {
  scenario: DemoScenario;
  stage: 1 | 2 | 3 | 4 | 5;
  diagnosis?: string;
  error?: string;
};

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<boolean>((resolve) => {
    if (signal.aborted) return resolve(false);
    const id = setTimeout(() => resolve(true), ms);
    signal.addEventListener("abort", () => (clearTimeout(id), resolve(false)), { once: true });
  });

function DemoCaption({ demo, onClose }: { demo: DemoState; onClose: () => void }) {
  const { scenario, stage } = demo;
  const steps = [
    "A visitor asks a question",
    "The answer arrives",
    "👎 + comment → the reflection agent diagnoses and fixes",
    "Revised answer, with the fix in place",
  ];
  return (
    <div className="sticky top-0 z-10 rounded-lg border border-violet-500/30 bg-violet-50/95 px-3 py-2 text-sm shadow-sm backdrop-blur dark:bg-violet-950/90">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-violet-900 dark:text-violet-100">▶ Demo: {scenario.title}</p>
          <ol className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
            {steps.map((label, i) => {
              const n = i + 1;
              const state = stage > n ? "done" : stage === n ? "now" : "next";
              return (
                <li
                  key={label}
                  className={
                    state === "now"
                      ? "font-semibold text-violet-900 dark:text-violet-100"
                      : state === "done"
                        ? "text-violet-900/70 dark:text-violet-100/70"
                        : "text-black/40 dark:text-white/40"
                  }
                >
                  {state === "done" ? "✓" : `${n}.`} {label}
                </li>
              );
            })}
          </ol>
          {stage >= 3 && (
            <div className="mt-1 space-y-0.5 text-xs text-violet-950 dark:text-violet-100">
              <p className="line-clamp-2" title={scenario.steps[1].comment}>
                👎 “{scenario.steps[1].comment}”
              </p>
              {demo.diagnosis && (
                <p className="line-clamp-2" title={demo.diagnosis}>
                  Diagnosis: <b>{demo.diagnosis}</b>
                </p>
              )}
            </div>
          )}
          {stage === 5 && (
            <p className="mt-1 text-xs text-violet-950 dark:text-violet-100">
              Done. Open <b>Lessons</b>, <b>Feedback</b> and <b>RAG Store</b> in AI Operations to see what was learned.
            </p>
          )}
          {demo.error && <p className="mt-1 text-xs text-red-700 dark:text-red-300">{demo.error}</p>}
          <p className="mt-1 text-[11px] text-black/50 dark:text-white/50">
            Replay of a real session recorded {new Date(scenario.recordedAt).toLocaleString()}; no models are called. Ask your own question to leave the demo.
          </p>
        </div>
        <button onClick={onClose} className="rounded px-1.5 text-lg leading-none hover:bg-black/5 dark:hover:bg-white/10" aria-label="Close demo">
          ×
        </button>
      </div>
    </div>
  );
}

const STEP_LABEL: Record<NodeName, string> = {
  classify: "Understanding your question…",
  safety: "Preparing urgent safety guidance…",
  retrieve: "Searching trusted sources…",
  grade: "Checking the sources are relevant…",
  research: "Checking live sources (GDACS, ReliefWeb)…",
  answer: "Writing an answer…",
};

function SourceList({ citations }: { citations: Citation[] }) {
  return (
    <ol className="mt-3 space-y-0.5 border-t border-black/10 pt-2 text-xs dark:border-white/10">
      {citations.map((c) => (
        <li key={c.n} className="flex gap-1.5">
          <span className="font-semibold text-blue-700 dark:text-blue-300">[{c.n}]</span>
          <a href={c.url} target="_blank" rel="noopener noreferrer" className="min-w-0 truncate hover:underline">
            {c.title}
          </a>
          <span className="shrink-0 text-black/50 dark:text-white/50">
            · {c.source}
            {c.live ? ` · live, fetched ${new Date(c.fetchedAt).toLocaleString()}` : ""}
          </span>
        </li>
      ))}
    </ol>
  );
}

const SUGGESTIONS = [
  "What should be in an emergency kit?",
  "A flood warning was issued for my area. What do I do now?",
  "How do I stay safe during an earthquake?",
  "How can I keep cool safely during a heatwave?",
];

type StreamCtx = {
  turnKey: string;
  /** Local id of the message that tokens currently go to (retargeted by regen_start). */
  target: string;
  /** Called once the answer is complete — the stream may continue with a reflection. */
  onAnswerDone?: () => void;
};

export function ChatApp() {
  const threadRef = useRef<string | null>(null); // created lazily on first send
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [turns, setTurns] = useState<TurnTrace[]>([]);
  const [demo, setDemo] = useState<DemoState | null>(null);
  // Session start: the visitor's general area, its emergency number and live alerts.
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [areaChoice, setAreaChoice] = useState<AreaChoice>("auto");
  useEffect(() => {
    const stored = localStorage.getItem(AREA_KEY) ?? "auto";
    let alive = true;
    fetch(`/api/session${stored === "auto" ? "" : `?country=${encodeURIComponent(stored)}`}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((s: SessionInfo | null) => {
        if (!alive) return;
        setAreaChoice(stored);
        setSession(s);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  const chooseArea = useCallback(async (c: AreaChoice) => {
    localStorage.setItem(AREA_KEY, c);
    setAreaChoice(c);
    const r = await fetch(`/api/session${c === "auto" ? "" : `?country=${encodeURIComponent(c)}`}`, { cache: "no-store" });
    if (r.ok) setSession(await r.json());
  }, []);
  /** Sent with each message: the area to use, or null when the visitor switched it off. */
  const areaForRequest = areaChoice === "off" ? null : (session?.area ?? undefined);
  const [demoError, setDemoError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null); // the chat answer being written
  const streamsRef = useRef(new Set<AbortController>()); // every open stream (incl. reflections)
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  const patchMsg = useCallback(
    (match: (m: ChatMessage) => boolean, fn: (m: ChatMessage) => ChatMessage) =>
      setMessages((ms) => ms.map((m) => (match(m) ? fn(m) : m))),
    [],
  );

  /** Reads one SSE stream: tokens → chat messages, all other events → the ops-panel turn. */
  const consume = useCallback(
    async (res: Response, ctx: StreamCtx, ac: AbortController) => {
      const pushEvent = (e: TraceEvent) =>
        setTurns((t) =>
          t.map((turn) =>
            turn.key === ctx.turnKey ? { ...turn, events: [...turn.events, { ...e, t: Date.now() - turn.startedAt }] } : turn,
          ),
        );
      const patch = (fn: (m: ChatMessage) => ChatMessage) => {
        const id = ctx.target;
        patchMsg((m) => m.id === id, fn);
      };
      const appendText = (s: string, error = false) => patch((m) => ({ ...m, content: m.content + s, error: m.error || error }));

      // The reflection outcome is shown on the message under review (matched by server id).
      let reviewed: string | null = null;
      let diagnosis: { diagnosis: Diagnosis; explanation: string } | null = null;
      let fix: ReflectionFix | null = null;
      let revised = false;
      const setFeedback = (f: FeedbackState) => {
        const sid = reviewed;
        if (sid) patchMsg((m) => m.serverId === sid, (m) => ({ ...m, feedback: f }));
      };
      const fail = (message: string) => {
        if (reviewed && !revised) setFeedback({ kind: "failed", error: message });
        else appendText(`\n\n⚠️ ${message}`, true);
      };

      try {
        if (!res.ok || !res.body) {
          const err = await res.json().catch(() => ({ error: res.statusText }));
          throw new Error(err.error ?? `HTTP ${res.status}`);
        }
        for await (const ev of parseSse(res.body)) {
          if (ev.type === "token") {
            appendText(ev.text);
            continue;
          }
          pushEvent(ev);
          switch (ev.type) {
            case "error":
              fail(ev.message);
              break;
            case "run_start":
              patch((m) => ({ ...m, serverId: m.serverId ?? ev.messageId }));
              break;
            case "node_start":
              patch((m) => ({ ...m, step: ev.node }));
              break;
            case "node_end":
              if (ev.node === "answer" || ev.node === "safety") {
                patch((m) => ({ ...m, complete: true }));
                ctx.onAnswerDone?.();
              }
              break;
            case "citations":
              patch((m) => ({ ...m, citations: ev.used }));
              break;
            case "notice":
              patch((m) => ({ ...m, notice: ev.message }));
              break;
            case "reflection_start":
              reviewed = ev.messageId;
              setFeedback({ kind: "reflecting", trigger: ev.trigger });
              break;
            case "reflection_diagnosis":
              diagnosis = { diagnosis: ev.diagnosis, explanation: ev.explanation };
              break;
            case "reflection_fix":
              fix = ev.fix;
              break;
            case "reflection_end": {
              if (ev.status === "failed") {
                setFeedback({ kind: "failed", error: ev.error ?? "reflection failed" });
                break;
              }
              const d = diagnosis?.diagnosis ?? "not-a-failure";
              setFeedback({
                kind: "reflected",
                diagnosis: d,
                summary: (d !== "not-a-failure" && fix?.correctedSummary) || diagnosis?.explanation || "",
                lesson: fix?.lesson?.rule,
                // Only the feedback endpoint regenerates; the implicit (chat) path just learns.
                revised: ctx.target === "__pending_regen__" && d !== "not-a-failure" && !!fix,
              });
              break;
            }
            case "regen_start": {
              revised = true;
              const newId = uuid();
              const msg: ChatMessage = { id: newId, serverId: ev.messageId, role: "assistant", content: "", revised: true };
              const replaces = ev.replaces;
              setMessages((ms) => {
                // Place the revised answer right after the one it replaces (after any earlier revisions).
                let i = ms.findIndex((m) => m.serverId === replaces);
                if (i < 0) return [...ms, msg];
                while (ms[i + 1]?.revised) i++;
                return [...ms.slice(0, i + 1), msg, ...ms.slice(i + 1)];
              });
              ctx.target = newId;
              break;
            }
          }
        }
      } catch (e) {
        if (!ac.signal.aborted) {
          const message = (e as Error).message;
          fail(message);
          pushEvent({ type: "error", message });
        }
      } finally {
        patch((m) => ({ ...m, complete: true }));
        setTurns((t) => t.map((turn) => (turn.key === ctx.turnKey ? { ...turn, done: true } : turn)));
        streamsRef.current.delete(ac);
      }
    },
    [patchMsg],
  );

  const send = useCallback(
    async (text: string) => {
      const message = text.trim();
      if (!message || busy) return;
      setInput("");
      setBusy(true);
      if (demo) {
        // The replayed conversation isn't in this server's database: start fresh.
        setDemo(null);
        threadRef.current = null;
        setMessages([]);
        setTurns([]);
      }
      const userId = uuid();
      const tempAssistantId = uuid();
      setMessages((m) => [
        ...m,
        { id: userId, role: "user", content: message },
        { id: tempAssistantId, role: "assistant", content: "" },
      ]);
      const turnKey = tempAssistantId;
      setTurns((t) => [...t, { key: turnKey, kind: "chat", question: message, startedAt: Date.now(), events: [] }]);

      threadRef.current ??= uuid();
      const threadId = threadRef.current;
      const ac = new AbortController();
      abortRef.current = ac;
      streamsRef.current.add(ac);
      // Input unlocks as soon as the answer is written; an implicit reflection may keep streaming.
      let unlocked = false;
      const unlock = () => {
        if (unlocked) return;
        unlocked = true;
        setBusy(false);
        if (abortRef.current === ac) abortRef.current = null;
      };
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId, message, area: areaForRequest }),
        signal: ac.signal,
      }).catch((e: Error) => Response.json({ error: e.message }, { status: 599 }));
      await consume(res, { turnKey, target: tempAssistantId, onAnswerDone: unlock }, ac);
      unlock();
    },
    [busy, consume, demo, areaForRequest],
  );

  const giveFeedback = useCallback(
    async (msg: ChatMessage, rating: 1 | -1, comment?: string) => {
      const sid = msg.serverId;
      if (!sid) return;
      const setFb = (f: FeedbackState) => patchMsg((m) => m.serverId === sid, (m) => ({ ...m, feedback: f }));
      setFb({ kind: "sending" });
      const ac = new AbortController();
      streamsRef.current.add(ac);
      try {
        const res = await fetch("/api/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messageId: sid, rating, comment, area: areaForRequest }),
          signal: ac.signal,
        });
        if (!res.headers.get("content-type")?.includes("text/event-stream")) {
          streamsRef.current.delete(ac);
          const json = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string; note?: string };
          if (!res.ok) return setFb({ kind: "failed", error: json.error ?? `HTTP ${res.status}` });
          return setFb(json.note ? { kind: "note", text: json.note } : rating === 1 ? { kind: "up" } : { kind: "note", text: "Thanks." });
        }
        const idx = messages.findIndex((m) => m.id === msg.id);
        const question = messages.slice(0, idx).findLast((m) => m.role === "user")?.content ?? "feedback";
        const turnKey = uuid();
        setTurns((t) => [
          ...t,
          { key: turnKey, kind: "reflection", question: `👎 ${comment ?? question}`, startedAt: Date.now(), events: [] },
        ]);
        // No tokens flow until regen_start retargets to the new (revised) message.
        await consume(res, { turnKey, target: "__pending_regen__" }, ac);
      } catch (e) {
        streamsRef.current.delete(ac);
        if (!ac.signal.aborted) setFb({ kind: "failed", error: (e as Error).message });
      }
    },
    [consume, messages, patchMsg, areaForRequest],
  );

  const newChat = () => {
    for (const ac of streamsRef.current) ac.abort();
    streamsRef.current.clear();
    abortRef.current = null;
    setBusy(false);
    threadRef.current = null;
    setMessages([]);
    setTurns([]);
    setDemo(null);
    setDemoError(null);
  };

  /** Replay the recorded failure → reflection → fix scenario through the normal stream consumer. */
  const runDemo = async () => {
    newChat();
    let scenario: DemoScenario;
    try {
      scenario = await loadScenario();
    } catch (e) {
      setDemoError((e as Error).message);
      return;
    }
    const [chat, fb] = scenario.steps;
    const demoMark = { recordedAt: scenario.recordedAt };
    setBusy(true);
    setDemo({ scenario, stage: 1 });
    const stage = (n: DemoState["stage"], extra: Partial<DemoState> = {}) => setDemo((d) => (d ? { ...d, stage: n, ...extra } : d));
    const controller = () => {
      const ac = new AbortController();
      abortRef.current = ac;
      streamsRef.current.add(ac);
      return ac;
    };
    try {
      // 1) the question and the (flawed) answer
      const ac1 = controller();
      const userId = uuid();
      const answerId = uuid();
      setMessages([
        { id: userId, role: "user", content: chat.question },
        { id: answerId, role: "assistant", content: "" },
      ]);
      setTurns([{ key: answerId, kind: "chat", question: chat.question, startedAt: Date.now(), events: [], demo: demoMark }]);
      await consume(
        replayResponse(chat.events, { signal: ac1.signal, onEvent: (e) => e.type === "node_start" && e.node === "answer" && stage(2) }),
        { turnKey: answerId, target: answerId },
        ac1,
      );
      if (ac1.signal.aborted || !(await sleep(2500, ac1.signal))) return;

      // 2) the visitor's 👎 with a comment → reflection → revised answer
      const ac2 = controller();
      const reviewed = chat.events.find((r) => r.e.type === "run_start")?.e;
      if (reviewed?.type === "run_start") {
        const sid = reviewed.messageId;
        patchMsg((m) => m.serverId === sid, (m) => ({ ...m, feedback: { kind: "sending" } }));
      }
      stage(3);
      const turnKey = uuid();
      setTurns((t) => [...t, { key: turnKey, kind: "reflection", question: `👎 ${fb.comment}`, startedAt: Date.now(), events: [], demo: demoMark }]);
      await consume(
        replayResponse(fb.events, {
          signal: ac2.signal,
          onEvent: (e) => {
            if (e.type === "reflection_diagnosis") stage(3, { diagnosis: `${e.diagnosis}: ${e.explanation}` });
            if (e.type === "regen_start") stage(4);
          },
        }),
        { turnKey, target: "__pending_regen__" },
        ac2,
      );
      if (!ac2.signal.aborted) stage(5);
    } catch (e) {
      setDemo((d) => (d ? { ...d, error: (e as Error).message } : d));
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  };

  return (
    <div className="flex h-dvh flex-col">
      <header className="flex items-center justify-between border-b border-black/10 px-4 py-2 dark:border-white/10">
        <div className="flex items-center gap-2">
          <span className="text-xl" aria-hidden>
            🆘
          </span>
          <h1 className="font-semibold">AI Emergency Assistant</h1>
        </div>
        <div className="flex gap-2">
          <button
            onClick={runDemo}
            title="Replay a recorded session: a flawed answer, a 👎, the reflection agent's fix and the revised answer (no models called)"
            className="rounded-md border border-violet-500/40 px-3 py-1 text-sm text-violet-800 hover:bg-violet-500/10 dark:text-violet-200"
          >
            ▶ Demo scenario
          </button>
          <button
            onClick={newChat}
            className="rounded-md border border-black/15 px-3 py-1 text-sm hover:bg-black/5 dark:border-white/15 dark:hover:bg-white/10"
          >
            New chat
          </button>
        </div>
      </header>
      <div
        role="note"
        className="border-b border-red-300 bg-red-50 px-4 py-1.5 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/60 dark:text-red-100"
      >
        {session?.emergency && session.area ? (
          <>
            <strong>In immediate danger? Call {session.emergency.primary} now</strong> (emergency number in {inCountry(session.area.country)}; elsewhere
            911 · 112 · 999).
          </>
        ) : (
          <>
            <strong>In immediate danger? Call your local emergency number now</strong> (911 · 112 · 999).
          </>
        )}{" "}
        This assistant is not an official source — always follow instructions from local authorities.
      </div>
      <AreaBar session={session} choice={areaChoice} onChoose={chooseArea} onAsk={(q) => send(q)} disabled={busy} />

      <div className="flex min-h-0 flex-1">
        {/* Chat pane */}
        <main className="flex min-w-0 flex-1 flex-col">
          <div className="flex-1 overflow-y-auto px-4 py-6">
            <div className="mx-auto flex max-w-3xl flex-col gap-4">
              {demo && <DemoCaption demo={demo} onClose={newChat} />}
              {demoError && (
                <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:bg-amber-950/40 dark:text-amber-100">
                  Demo unavailable: {demoError}
                </p>
              )}
              {messages.length === 0 && !demo && (
                <div className="mt-10 text-center">
                  <p className="mb-4 text-black/60 dark:text-white/60">
                    Ask about preparing for, getting through, or recovering from a disaster.
                  </p>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {SUGGESTIONS.map((s) => (
                      <button
                        key={s}
                        onClick={() => send(s)}
                        className="rounded-lg border border-black/10 px-3 py-2 text-left text-sm hover:bg-black/5 dark:border-white/15 dark:hover:bg-white/10"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {messages.map((m) => (
                <div key={m.id} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
                  <div
                    className={
                      m.role === "user"
                        ? "max-w-[85%] rounded-2xl rounded-br-sm bg-blue-600 px-4 py-2 whitespace-pre-wrap text-white"
                        : `max-w-[85%] rounded-2xl rounded-bl-sm px-4 py-2 ${
                            m.error
                              ? "bg-amber-50 text-amber-950 dark:bg-amber-950/40 dark:text-amber-100"
                              : m.revised
                                ? "border border-violet-500/30 bg-violet-500/5"
                                : "bg-black/5 dark:bg-white/10"
                          }`
                    }
                  >
                    {m.revised && (
                      <p className="mb-1 text-xs font-semibold text-violet-700 dark:text-violet-300">↻ Revised answer after reflection</p>
                    )}
                    {m.notice && <p className="mb-1 text-xs text-amber-800 dark:text-amber-200">ⓘ {m.notice}</p>}
                    {m.role === "user" ? (
                      m.content
                    ) : m.content ? (
                      <>
                        <Markdown text={m.content} citations={m.citations ?? []} />
                        {!!m.citations?.length && <SourceList citations={m.citations} />}
                        {m.complete && m.serverId && (!demo || (m.feedback && m.feedback.kind !== "none")) && (!m.error || (m.feedback && m.feedback.kind !== "none")) && (
                          <FeedbackBar state={m.feedback ?? { kind: "none" }} onSubmit={(r, c) => giveFeedback(m, r, c)} />
                        )}
                      </>
                    ) : (
                      <span className="animate-pulse text-black/50 dark:text-white/50">
                        {m.step ? STEP_LABEL[m.step] : "Thinking…"}
                      </span>
                    )}
                  </div>
                </div>
              ))}
              <div ref={endRef} />
            </div>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              send(input);
            }}
            className="border-t border-black/10 p-3 dark:border-white/10"
          >
            <div className="mx-auto flex max-w-3xl gap-2">
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    send(input);
                  }
                }}
                rows={2}
                maxLength={4000}
                placeholder="Describe your situation or ask a question… (or tell it what was wrong with the last answer)"
                className="flex-1 resize-none rounded-lg border border-black/15 bg-transparent px-3 py-2 outline-none focus:border-blue-500 dark:border-white/20"
              />
              {busy ? (
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  className="rounded-lg border border-black/15 px-4 dark:border-white/20"
                >
                  Stop
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!input.trim()}
                  className="rounded-lg bg-blue-600 px-4 font-medium text-white disabled:opacity-40"
                >
                  Send
                </button>
              )}
            </div>
          </form>
        </main>

        <OpsPanel turns={turns} busy={busy || turns.some((t) => !t.done)} />
      </div>
    </div>
  );
}
