/**
 * Emergency numbers by country (ISO 3166-1 alpha-2). Only well-established
 * national numbers are listed; anything else falls back to generic guidance.
 * 112 also reaches emergency services from mobile phones across the EU/EEA and
 * in many other countries. Shown to people in danger, so: no guesses here.
 */
export type EmergencyNumbers = { primary: string; detail?: string; note?: string };

const EU_112: EmergencyNumbers = { primary: "112" };
const EU = ["AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE", "IS", "NO", "LI", "CH"];

const TABLE: Record<string, EmergencyNumbers> = {
  ...Object.fromEntries(EU.map((c) => [c, EU_112])),
  GB: { primary: "999", note: "112 also works" },
  US: { primary: "911" },
  CA: { primary: "911" },
  MX: { primary: "911" },
  AR: { primary: "911" },
  AU: { primary: "000", note: "112 also works from mobile phones" },
  NZ: { primary: "111" },
  JP: { primary: "119", detail: "119 fire/ambulance · 110 police" },
  KR: { primary: "119", detail: "119 fire/ambulance · 112 police" },
  TW: { primary: "119", detail: "119 fire/ambulance · 110 police" },
  CN: { primary: "120", detail: "120 ambulance · 119 fire · 110 police" },
  HK: { primary: "999" },
  IN: { primary: "112" },
  PH: { primary: "911" },
  ID: { primary: "112" },
  MY: { primary: "999" },
  SG: { primary: "995", detail: "995 fire/ambulance · 999 police" },
  BD: { primary: "999" },
  PK: { primary: "1122", detail: "1122 rescue/ambulance · 15 police" },
  TR: { primary: "112" },
  IL: { primary: "101", detail: "101 ambulance · 102 fire · 100 police" },
  SA: { primary: "911" },
  AE: { primary: "999", detail: "999 police · 998 ambulance · 997 fire" },
  EG: { primary: "123", detail: "123 ambulance · 180 fire · 122 police" },
  ZA: { primary: "112", detail: "112 from mobile phones · 10177 ambulance · 10111 police" },
  NG: { primary: "112" },
  KE: { primary: "999", note: "112 also works" },
  BR: { primary: "192", detail: "192 ambulance · 193 fire · 190 police" },
  RU: { primary: "112" },
  UA: { primary: "112" },
};

export function emergencyNumbersFor(countryCode: string | null | undefined): EmergencyNumbers | null {
  return countryCode ? (TABLE[countryCode.toUpperCase()] ?? null) : null;
}

/** Countries the area picker offers (those with known numbers), sorted by English name. */
export function knownCountries(): { code: string; name: string }[] {
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  return Object.keys(TABLE)
    .map((code) => ({ code, name: names.of(code) ?? code }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** "the Netherlands", "the United States", "Japan": for use mid-sentence. */
export const inCountry = (name: string) =>
  /^(Netherlands|United |Philippines|Bahamas|Gambia|Czech Republic|Dominican Republic|Central African Republic|Maldives|Marshall Islands|Solomon Islands|Comoros|Seychelles|Democratic Republic|Republic of)/.test(name) ? `the ${name}` : name;
