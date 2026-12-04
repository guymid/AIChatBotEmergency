import { z } from "zod";
import { areaFromRequest, describeArea, userArea, type Area } from "./area";
import { emergencyNumbersFor } from "./emergency";
import type { TraceEvent } from "@/lib/trace/events";

/**
 * The area sent with a chat message or feedback: what the session endpoint
 * returned or what the visitor chose; null = "don't use my location";
 * absent = detect from the request (API clients).
 */
export const AreaInput = z
  .object({
    countryCode: z.string().regex(/^[A-Za-z]{2}$/),
    region: z.string().max(80).nullish(),
    city: z.string().max(80).nullish(),
    lat: z.number().min(-90).max(90).nullish(),
    lon: z.number().min(-180).max(180).nullish(),
    source: z.enum(["proxy", "ip", "user"]).optional(),
  })
  .nullable()
  .optional();

export async function resolveArea(req: Request, input: z.infer<typeof AreaInput>): Promise<Area | null> {
  if (input === null) return null;
  if (input) return userArea(input);
  return (await areaFromRequest(req)).area;
}

export function areaEvent(area: Area | null): TraceEvent {
  const n = area ? emergencyNumbersFor(area.countryCode) : null;
  return {
    type: "area",
    label: area ? describeArea(area) : null,
    countryCode: area?.countryCode ?? null,
    source: area?.source ?? null,
    emergency: n ? (n.detail ?? n.primary) : null,
  };
}
