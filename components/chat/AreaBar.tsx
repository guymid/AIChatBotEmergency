"use client";

import { useState } from "react";

export type SessionArea = {
  countryCode: string;
  country: string;
  region: string | null;
  city: string | null;
  lat: number | null;
  lon: number | null;
  source: "proxy" | "ip" | "user";
};

export type SessionInfo = {
  area: SessionArea | null;
  label: string | null;
  reason?: string;
  emergency: { primary: string; detail?: string; note?: string } | null;
  alerts: {
    title: string;
    url: string;
    source: string;
    level: "Red" | "Orange" | "Green" | null;
    hazard: string | null;
    publishedAt: string | null;
    inCountry: boolean;
    distanceKm: number | null;
  }[];
  feedsCheckedAt: string | null;
  countries: { code: string; name: string }[];
  geo: { database: boolean; attribution: { text: string; url: string } | null };
};

/** "auto" = detect from the connection; "off" = don't use a location; else an ISO country code. */
export type AreaChoice = "auto" | "off" | string;

const LEVEL_STYLE: Record<string, string> = {
  Red: "bg-red-600 text-white",
  Orange: "bg-orange-500 text-black",
  Green: "bg-green-600 text-white",
};

const checkedAt = (iso: string) => {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${time}`;
};

const shortDate =(iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" }) : "");

/**
 * The visitor's general area, checked at session start: emergency number,
 * live alerts in or near the area, and a way to change it or switch it off.
 */
export function AreaBar({
  session,
  choice,
  onChoose,
  onAsk,
  disabled,
}: {
  session: SessionInfo | null;
  choice: AreaChoice;
  onChoose: (c: AreaChoice) => void;
  onAsk: (question: string) => void;
  disabled?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  if (!session) return null;
  const { area, emergency, alerts } = session;
  const notable = alerts.filter((a) => a.level !== "Green" || a.inCountry);

  return (
    <div className="border-b border-black/10 px-4 py-1.5 text-sm dark:border-white/10">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>
          📍{" "}
          {area ? (
            <>
              <b>{session.label}</b>{" "}
              <span className="text-black/50 dark:text-white/50">
                ({area.source === "user" ? "your choice" : "approximate, from your connection"})
              </span>
            </>
          ) : (
            <span className="text-black/60 dark:text-white/60">Area not set{session.reason ? ` — ${session.reason}` : ""}</span>
          )}
        </span>
        {emergency && (
          <span>
            Emergency: <b>{emergency.primary}</b>
            {emergency.detail && <span className="text-black/50 dark:text-white/50"> ({emergency.detail})</span>}
          </span>
        )}
        {area && (
          <span className="text-black/70 dark:text-white/70">
            {alerts.length === 0 ? (
              <>✓ No active GDACS alerts or recent ReliefWeb reports for your area</>
            ) : (
              <>
                ⚠ {alerts.length} live item{alerts.length === 1 ? "" : "s"} for your area
              </>
            )}
            {session.feedsCheckedAt && <span className="text-black/45 dark:text-white/45"> · feeds checked {checkedAt(session.feedsCheckedAt)}</span>}
          </span>
        )}
        {editing ? (
          <select
            autoFocus
            value={choice}
            disabled={disabled}
            onChange={(e) => {
              onChoose(e.target.value);
              setEditing(false);
            }}
            onBlur={() => setEditing(false)}
            className="rounded border border-black/15 bg-transparent px-1 py-0.5 text-xs dark:border-white/20 dark:bg-zinc-900"
            aria-label="Your area"
          >
            <option value="auto">Detect from my connection</option>
            <option value="off">Don&apos;t use my location</option>
            {session.countries.map((c) => (
              <option key={c.code} value={c.code}>
                {c.name}
              </option>
            ))}
          </select>
        ) : (
          <button onClick={() => setEditing(true)} disabled={disabled} className="text-xs text-blue-700 hover:underline disabled:opacity-50 dark:text-blue-300">
            change
          </button>
        )}
        {session.geo.attribution && (
          <a href={session.geo.attribution.url} target="_blank" rel="noopener noreferrer" className="ml-auto text-[11px] text-black/40 hover:underline dark:text-white/40">
            {session.geo.attribution.text}
          </a>
        )}
      </div>
      {notable.length > 0 && (
        <ul className="mt-1 flex flex-wrap gap-1.5">
          {notable.slice(0, 4).map((a) => (
            <li key={a.url}>
              <button
                onClick={() => onAsk(`What should I know about the ${a.title}? Is my area affected?`)}
                disabled={disabled}
                title="Ask the assistant about this alert"
                className="flex max-w-[28rem] items-center gap-1.5 rounded-full border border-black/10 px-2 py-0.5 text-xs hover:bg-black/5 disabled:opacity-50 dark:border-white/15 dark:hover:bg-white/10"
              >
                {a.level && <span className={`rounded px-1 text-[10px] font-semibold ${LEVEL_STYLE[a.level]}`}>{a.level}</span>}
                <span className="truncate">{a.title.replace(/^GDACS (Red|Orange|Green) /, "")}</span>
                <span className="shrink-0 text-black/45 dark:text-white/45">
                  {a.inCountry ? "in your country" : a.distanceKm !== null ? `~${a.distanceKm} km` : ""}
                  {a.publishedAt ? ` · ${shortDate(a.publishedAt)}` : ""}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
