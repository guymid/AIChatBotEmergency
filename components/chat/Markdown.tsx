"use client";

import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Citation } from "@/lib/trace/events";

/**
 * Renders an answer as Markdown, turning inline [n] markers into citation
 * badges that link to the source (only for sources that really exist).
 */
export function Markdown({ text, citations }: { text: string; citations: Citation[] }) {
  const byN = new Map(citations.map((c) => [c.n, c]));
  // [3] → [3](cite:3), but not markdown links like [text](url) or [3](…)
  const withCites = text.replace(/\[(\d{1,2})\](?!\()/g, (m, n) => (byN.has(Number(n)) ? `[${n}](cite:${n})` : m));

  return (
    <div className="prose-chat">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => (url.startsWith("cite:") ? url : defaultUrlTransform(url))}
        components={{
          a({ href, children }) {
            if (href?.startsWith("cite:")) {
              const c = byN.get(Number(href.slice(5)));
              if (!c) return <>{children}</>;
              return (
                <a
                  href={c.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={`${c.title} — ${c.source}`}
                  className="mx-0.5 inline-flex h-4 min-w-4 -translate-y-0.5 items-center justify-center rounded bg-blue-600/15 px-1 align-baseline text-[10px] font-semibold text-blue-700 no-underline hover:bg-blue-600/30 dark:text-blue-300"
                >
                  {c.n}
                </a>
              );
            }
            return (
              <a href={href} target="_blank" rel="noopener noreferrer" className="text-blue-700 underline dark:text-blue-300">
                {children}
              </a>
            );
          },
        }}
      >
        {withCites}
      </ReactMarkdown>
    </div>
  );
}
