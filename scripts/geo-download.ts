/**
 * Download the free DB-IP "IP to City Lite" database (CC BY 4.0, monthly
 * updates) used to detect a visitor's general area from their IP, offline.
 *   npm run geo:download
 * Attribution required by the licence is shown in the app ("IP geolocation by DB-IP").
 */
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

if (fs.existsSync(".env.local")) process.loadEnvFile(".env.local");

const target = path.resolve(process.env.GEO_DB_PATH || "data/geo/dbip-city-lite.mmdb");

function month(offset: number) {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - offset);
  return d.toISOString().slice(0, 7);
}

async function main() {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  for (const offset of [0, 1]) {
    const url = `https://download.db-ip.com/free/dbip-city-lite-${month(offset)}.mmdb.gz`;
    const res = await fetch(url);
    if (!res.ok || !res.body) {
      console.log(`${url}: HTTP ${res.status}`);
      continue;
    }
    const tmp = `${target}.download`;
    console.log(`Downloading ${url} …`);
    await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), createGunzip(), fs.createWriteStream(tmp));
    fs.renameSync(tmp, target);
    console.log(`Saved ${target} (${(fs.statSync(target).size / 1e6).toFixed(0)} MB). Restart the app to load it.`);
    return;
  }
  throw new Error("no DB-IP City Lite file available for this or last month");
}

main().catch((e) => {
  console.error(`✗ ${(e as Error).message}`);
  process.exit(1);
});
