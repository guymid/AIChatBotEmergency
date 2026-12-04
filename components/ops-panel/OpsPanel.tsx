"use client";

import { useEffect, useState } from "react";
import type { NodeName, TraceEvent } from "@/lib/trace/events";
import { RunTrace } from "./RunTrace";
import { INSPECT_TABS, InspectDrawer, type InspectKind } from "@/components/inspect/InspectDrawer";

export type TimedEvent = TraceEvent & { t: number };
export type TurnTrace = {
  key: string;
  question: string;
  startedAt: number;
  events: TimedEvent[];
  /** "reflection" = started by 👎 feedback rather than a chat message. */
  kind?: "chat" | "reflection";
  done?: boolean;
  /** A recorded scenario replayed in the browser (no models called). */
  demo?: { recordedAt: string };
};
export type { NodeName };

type Status = {
  routing: {
    chat: { provider: string; model: string } | null;
    fallback: { provider: string; model: string } | null;
    embeddings: string | null;
    openrouterConfigured: boolean;
  };
  local: {
    reachable: boolean;
    baseUrl: string;
    chatModel: string | null;
    embedModel: string | null;
    error?: string;
    chatCooldownUntil?: string;
    servers?: { baseUrl: string; kind: string; chat: string | null; embed: string | null; context: number | null; error?: string }[];
  };
  kb: { source: string; documents: number; chunks: number; expired_chunks: number }[];
  embeddings: { model: string; chunks: number; dim: number }[];
  sources: { id: string; name: string; kind: string; last_fetched_at: string | null; last_status: string | null; item_count: number }[];
  feeds: { lastRefresh: { startedAt: string; ms: number; purged: number } | null; nextRefreshAt: string | null };
  autoResearched: { n: number };
  langsmith: { configured: boolean; tracing: boolean; project: string };
  guard: {
    budget: { spentToday: number; dailyCap: number; clientCap: number; threadCap: number };
    limits: { chat: { max: number; windowMs: number }[]; feedback: { max: number; windowMs: number }[]; concurrentStreams: number };
  };
};

const usd = (n: number) => (n < 0.01 && n > 0 ? "<$0.01" : `$${n.toFixed(2)}`);
const perWindow = (l: { max: number; windowMs: number }) => `${l.max}/${l.windowMs >= 3_600_000 ? "h" : l.windowMs === 60_000 ? "min" : `${l.windowMs / 60_000} min`}`;

/** Today's cloud spend against the daily cap (a single meter: no legend needed). */
function UsageLimits({ guard }: { guard: Status["guard"] }) {
  const { budget, limits } = guard;
  const share = budget.dailyCap > 0 ? Math.min(1, budget.spentToday / budget.dailyCap) : 1;
  const tone = share >= 1 ? "bg-red-600" : share >= 0.8 ? "bg-amber-500" : "bg-[#257de0] dark:bg-[#338ced]";
  return (
    <div className="space-y-1.5 text-xs">
      <div>
        <div className="flex justify-between">
          <span>Cloud spend today (all visitors)</span>
          <span className="tabular-nums">
            <b>{usd(budget.spentToday)}</b> of {usd(budget.dailyCap)}
          </span>
        </div>
        <div
          className="mt-1 h-1.5 overflow-hidden rounded-full bg-black/10 dark:bg-white/10"
          role="meter"
          aria-valuemin={0}
          aria-valuemax={budget.dailyCap}
          aria-valuenow={budget.spentToday}
          aria-label="Cloud spend today against the daily cap"
        >
          <div className={`h-full rounded-full ${tone}`} style={{ width: `${Math.max(share > 0 ? 2 : 0, share * 100)}%` }} />
        </div>
        {share >= 1 && <p className="mt-0.5 text-red-700 dark:text-red-300">Cap reached: cloud models are paused until midnight UTC (local model still answers).</p>}
      </div>
      <p className="text-black/55 dark:text-white/55">
        Per visitor: {usd(budget.clientCap)}/day · per conversation: {usd(budget.threadCap)} · questions {limits.chat.map(perWindow).join(", ")} · 👎 reviews{" "}
        {limits.feedback.map(perWindow).join(", ")} · {limits.concurrentStreams} answers at once
      </p>
    </div>
  );
}

function RefreshButton({ onDone }: { onDone: () => void }) {
  const [state, setState] = useState<"idle" | "busy" | string>("idle");
  return (
    <button
      disabled={state === "busy"}
      onClick={async () => {
        setState("busy");
        try {
          const res = await fetch("/api/sources/refresh", { method: "POST" });
          const json = await res.json();
          setState(res.status === 429 ? "wait 2 min" : res.ok ? "done" : (json.error ?? `HTTP ${res.status}`));
        } catch (e) {
          setState((e as Error).message);
        } finally {
          onDone();
          setTimeout(() => setState("idle"), 4000);
        }
      }}
      className="rounded border border-black/15 px-1.5 py-0.5 text-[11px] font-normal normal-case hover:bg-black/5 disabled:opacity-50 dark:border-white/20 dark:hover:bg-white/10"
    >
      {state === "idle" ? "↻ refresh feeds" : state === "busy" ? "refreshing…" : state}
    </button>
  );
}

export function Dot({ ok }: { ok: boolean }) {
  return <span className={`inline-block size-2 shrink-0 rounded-full ${ok ? "bg-green-500" : "bg-zinc-400"}`} />;
}

export function Section({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="border-b border-black/10 px-4 py-3 dark:border-white/10">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold tracking-wide text-black/50 uppercase dark:text-white/50">{title}</h3>
        {right}
      </div>
      {children}
    </section>
  );
}

const ago = (iso: string | null) => {
  if (!iso) return "never";
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

export function OpsPanel({ turns, busy }: { turns: TurnTrace[]; busy: boolean }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null); // null = follow latest
  const [reload, setReload] = useState(0);
  const [drawer, setDrawer] = useState<InspectKind | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch("/api/status", { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as Status;
        if (alive) {
          setStatus(json);
          setStatusError(null);
        }
      } catch (e) {
        if (alive) setStatusError((e as Error).message);
      }
    };
    load();
    const id = setInterval(load, 15_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [busy, reload]); // also refresh after each run / feed refresh

  const idx = selected ?? turns.length - 1;
  const turn = turns[idx];
  const isLive = !!turn && !turn.done;

  return (
    <aside className="hidden w-[420px] shrink-0 overflow-y-auto border-l border-black/10 text-sm lg:block dark:border-white/10">
      <div className="border-b border-black/10 px-4 py-3 dark:border-white/10">
        <h2 className="font-semibold">AI Operations</h2>
        <p className="text-xs text-black/50 dark:text-white/50">What the assistant is doing behind the scenes.</p>
        <div className="mt-2 flex flex-wrap gap-1">
          {INSPECT_TABS.map((t) => (
            <button
              key={t.kind}
              onClick={() => setDrawer(drawer === t.kind ? null : t.kind)}
              className={`rounded-md border px-2 py-0.5 text-xs ${
                drawer === t.kind
                  ? "border-black/80 bg-black/80 text-white dark:border-white/85 dark:bg-white/85 dark:text-black"
                  : "border-black/15 hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/10"
              }`}
            >
              <span aria-hidden>{t.icon}</span> {t.label}
            </button>
          ))}
        </div>
      </div>
      {drawer && (
        <InspectDrawer
          kind={drawer}
          onChange={setDrawer}
          onClose={() => setDrawer(null)}
          events={turn?.events ?? []}
          question={turn?.question}
        />
      )}

      <Section
        title={turn ? "Live trace" : "Live trace (no runs yet)"}
        right={
          turns.length > 1 && (
            <select
              value={idx}
              onChange={(e) => {
                const v = Number(e.target.value);
                setSelected(v === turns.length - 1 ? null : v);
              }}
              className="max-w-[200px] rounded border border-black/15 bg-transparent px-1 py-0.5 text-xs dark:border-white/20"
            >
              {turns.map((t, i) => (
                <option key={t.key} value={i}>
                  #{i + 1} {t.kind === "reflection" ? "🔍 " : ""}
                  {t.question.slice(0, 40)}
                </option>
              ))}
            </select>
          )
        }
      >
        {turn ? (
          <RunTrace turn={turn} live={isLive} langsmith={!!status?.langsmith.tracing} />
        ) : (
          <p className="text-xs text-black/50 dark:text-white/50">
            Ask a question to see each step of the agent graph: classification, hybrid retrieval with scores, relevance grading,
            and the model calls behind the answer.
          </p>
        )}
      </Section>

      <Section title="Model routing">
        {statusError && <p className="text-red-600">status unavailable: {statusError}</p>}
        {status && (
          <ul className="space-y-1">
            <li className="flex items-center gap-2">
              <Dot ok={status.local.reachable && !!status.local.chatModel && !status.local.chatCooldownUntil} />
              <span>
                Local LLM{" "}
                {status.local.reachable
                  ? status.local.chatModel
                    ? status.local.chatCooldownUntil
                      ? `(${status.local.chatModel}, cooling down after an error)`
                      : `(${status.local.chatModel})`
                    : "(running, no chat model loaded)"
                  : "(not running)"}
              </span>
            </li>
            {status.local.servers
              ?.filter((s) => !s.error)
              .map((s) => (
                <li key={s.baseUrl} className="ml-4 text-xs text-black/55 dark:text-white/55">
                  {s.kind} <span className="font-mono">{s.baseUrl.replace(/^https?:\/\//, "").replace(/\/v1$/, "")}</span>
                  {": "}
                  {[s.chat && `chat ${s.chat}${s.context ? ` (${Math.round(s.context / 1024)}k ctx)` : ""}`, s.embed && `embed ${s.embed}`].filter(Boolean).join(" · ") ||
                    "no loaded models"}
                </li>
              ))}
            <li>
              Chat →{" "}
              {status.routing.chat ? (
                <b>
                  {status.routing.chat.provider === "local" ? "🖥️ local" : "☁️ OpenRouter"} {status.routing.chat.model}
                </b>
              ) : (
                <b className="text-red-600">no provider available</b>
              )}
              {status.routing.fallback && (
                <span className="text-black/50 dark:text-white/50"> (fallback: {status.routing.fallback.model})</span>
              )}
            </li>
            <li>
              Embeddings → <b>{status.routing.embeddings ?? "none"}</b>
            </li>
          </ul>
        )}
        {!status && !statusError && <p className="text-black/50">loading…</p>}
      </Section>

      {status?.guard && (
        <Section title="Usage & limits">
          <UsageLimits guard={status.guard} />
        </Section>
      )}

      <Section title="Knowledge base">
        {status && status.kb.length === 0 && (
          <p className="text-black/50">
            Empty — run <code>npm run seed</code>.
          </p>
        )}
        {status && status.kb.length > 0 && (
          <table className="w-full text-xs">
            <thead className="text-left text-black/50 dark:text-white/50">
              <tr>
                <th className="font-normal">source</th>
                <th className="text-right font-normal">docs</th>
                <th className="text-right font-normal">chunks</th>
                <th className="text-right font-normal">expired</th>
              </tr>
            </thead>
            <tbody>
              {status.kb.map((k) => (
                <tr key={k.source}>
                  <td>{k.source}</td>
                  <td className="text-right tabular-nums">{k.documents}</td>
                  <td className="text-right tabular-nums">{k.chunks}</td>
                  <td className="text-right tabular-nums">{k.expired_chunks}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {status?.embeddings.map((e) => (
          <p key={e.model} className="mt-1 text-xs text-black/50 dark:text-white/50">
            {e.chunks} vectors · {e.model} ({e.dim}d)
          </p>
        ))}
      </Section>

      <Section title="Sources" right={<RefreshButton onDone={() => setReload((n) => n + 1)} />}>
        {status && (
          <p className="mb-1.5 text-[11px] text-black/50 dark:text-white/50">
            Feeds auto-refresh{" "}
            {status.feeds.nextRefreshAt ? `· next ${new Date(status.feeds.nextRefreshAt).toLocaleTimeString()}` : "(scheduler off)"}
            {" · "}
            {status.autoResearched.n} doc{status.autoResearched.n === 1 ? "" : "s"} added by the research agent
          </p>
        )}
        <ul className="space-y-1 text-xs">
          {status?.sources.map((s) => (
            <li key={s.id} className="flex items-center gap-2">
              <Dot ok={!!s.last_status?.startsWith("ok")} />
              <span className="flex-1">
                {s.name} <span className="text-black/40 dark:text-white/40">({s.kind})</span>
              </span>
              <span className="text-black/50 dark:text-white/50" title={s.last_status ?? ""}>
                {s.item_count} · {ago(s.last_fetched_at)}
              </span>
            </li>
          ))}
        </ul>
      </Section>
    </aside>
  );
}
