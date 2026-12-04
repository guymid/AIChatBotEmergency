import { connection } from "next/server";
import { areaFromRequest, describeArea, geoDbAvailable, userArea, type Area } from "@/lib/geo/area";
import { areaAlerts } from "@/lib/geo/alerts";
import { emergencyNumbersFor, knownCountries } from "@/lib/geo/emergency";
import { lastRefresh } from "@/lib/sources/refresh";
import { getDb } from "@/lib/db";
import { limitRequest, refusalResponse } from "@/lib/guard/http";

/**
 * Session start: the visitor's general area (from their IP, or the one they
 * chose: ?country=NL, or ?country=off to not use a location), its emergency
 * number, and the live alerts already known for that area.
 */
export async function GET(req: Request) {
  await connection();
  const limited = limitRequest(req, "inspect");
  if ("status" in limited) return refusalResponse(limited);

  const choice = new URL(req.url).searchParams.get("country")?.trim().toUpperCase();
  let area: Area | null = null;
  let reason: string | undefined;
  if (choice === "OFF") reason = "you chose not to use a location";
  else if (choice && /^[A-Z]{2}$/.test(choice)) area = userArea({ countryCode: choice });
  else {
    const detected = await areaFromRequest(req);
    area = detected.area;
    reason = detected.reason;
  }

  // This process's last refresh, else the newest feed item stored (after a restart).
  const feedsCheckedAt =
    lastRefresh()?.startedAt ??
    ((getDb().prepare("SELECT MAX(fetched_at) AS t FROM documents WHERE source IN ('gdacs','reliefweb')").get() as { t: string | null }).t ?? null);
  return Response.json({
    area,
    label: area ? describeArea(area) : null,
    reason,
    emergency: area ? emergencyNumbersFor(area.countryCode) : null,
    alerts: area ? areaAlerts(area) : [],
    feedsCheckedAt,
    countries: knownCountries(),
    geo: { database: geoDbAvailable(), attribution: area?.source === "ip" ? { text: "IP geolocation by DB-IP", url: "https://db-ip.com" } : null },
  });
}
