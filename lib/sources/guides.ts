import * as cheerio from "cheerio";
import type { IngestDoc } from "@/lib/rag/ingest";
import { fetchAllowed } from "./http";

/** Seed corpus: evergreen preparedness / health guidance from official sources. */
export const GUIDES: { url: string; hazard: string | null }[] = [
  // Ready.gov (US FEMA) — preparedness by hazard
  { url: "https://www.ready.gov/kit", hazard: null },
  { url: "https://www.ready.gov/plan", hazard: null },
  { url: "https://www.ready.gov/evacuation", hazard: null },
  { url: "https://www.ready.gov/shelter", hazard: null },
  { url: "https://www.ready.gov/floods", hazard: "flood" },
  { url: "https://www.ready.gov/earthquakes", hazard: "earthquake" },
  { url: "https://www.ready.gov/hurricanes", hazard: "cyclone" },
  { url: "https://www.ready.gov/tsunamis", hazard: "tsunami" },
  { url: "https://www.ready.gov/wildfires", hazard: "wildfire" },
  { url: "https://www.ready.gov/tornadoes", hazard: "tornado" },
  { url: "https://www.ready.gov/heat", hazard: "heat" },
  { url: "https://www.ready.gov/winter-weather", hazard: "winter-storm" },
  { url: "https://www.ready.gov/volcanoes", hazard: "volcano" },
  { url: "https://www.ready.gov/landslides-debris-flow", hazard: "landslide" },
  { url: "https://www.ready.gov/power-outages", hazard: null },
  // WHO — health aspects of disasters
  { url: "https://www.who.int/news-room/fact-sheets/detail/climate-change-heat-and-health", hazard: "heat" },
  { url: "https://www.who.int/news-room/fact-sheets/detail/cholera", hazard: "epidemic" },
  { url: "https://www.who.int/news-room/fact-sheets/detail/drinking-water", hazard: null },
];

const CONTENT_SELECTORS = ["main article", "article", ".sf-detail-body-wrapper", ".sf-detail-content", "main", "body"];

/** Extract readable text from an HTML page, keeping heading/paragraph structure. */
export function extractMainText(html: string): { title: string; text: string } {
  const $ = cheerio.load(html);
  const title =
    $('meta[property="og:title"]').attr("content")?.trim() || $("h1").first().text().trim() || $("title").text().trim();
  $("script,style,noscript,svg,nav,header,footer,form,aside,iframe,button,.visually-hidden,.sr-only").remove();
  // Language switchers / breadcrumbs are noise.
  $('[class*="language"],[class*="breadcrumb"],[class*="share"],[class*="social"]').remove();

  let best = "";
  for (const sel of CONTENT_SELECTORS) {
    const el = $(sel).first();
    if (!el.length) continue;
    // Put block elements on their own lines so the splitter has boundaries.
    el.find("h1,h2,h3,h4,p,li,tr,br,div").each((_, n) => {
      $(n).prepend("\n");
    });
    el.find("h1,h2,h3,h4").each((_, n) => {
      $(n).prepend("\n## ");
    });
    const text = el
      .text()
      .replace(/[ \t ]+/g, " ")
      .replace(/\n\s*\n\s*\n+/g, "\n\n")
      .replace(/\n /g, "\n")
      .trim();
    if (text.length > best.length * 1.2) best = text;
    if (best.length > 1500 && sel !== "body") break;
  }
  return { title, text: best };
}

export async function fetchGuide(g: { url: string; hazard: string | null }): Promise<IngestDoc> {
  const html = await (await fetchAllowed(g.url)).text();
  const { title, text } = extractMainText(html);
  return {
    source: new URL(g.url).hostname.replace(/^www\./, ""),
    url: g.url,
    title: title || g.url,
    text,
    origin: "seed",
    hazardType: g.hazard,
    region: null,
    expiresAt: null,
  };
}
