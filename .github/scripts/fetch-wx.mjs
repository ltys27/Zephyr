// Fetches the latest METAR and TAF for every station ZEPHYR knows about from
// NOAA Aviation Weather Center and writes wx.json. NOAA sends no CORS headers,
// so the app cannot call it from the browser; this job publishes the data on
// the wx-data branch, which the app reads as its NOAA fallback.
import { readFileSync, writeFileSync } from "node:fs";

const html = readFileSync("index.html", "utf8");
const block = html.slice(html.indexOf("var NAMES"), html.indexOf("/* ---------- state"));
const stations = [...new Set([...block.matchAll(/\b([A-Z]{4})(?=:")|"([A-Z]{4})"/g)].map((m) => m[1] || m[2]))].sort();
if (stations.length < 20) throw new Error("station list looks wrong: " + stations.length);

async function get(kind, ids) {
  const url = `https://aviationweather.gov/api/data/${kind}?ids=${ids.join(",")}&format=raw`;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "zephyr-wx-fetch" }, signal: AbortSignal.timeout(30000) });
      if (res.status === 204) return "";
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.text();
    } catch (e) {
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 5000 * attempt));
    }
  }
}

// One report per entry; continuation lines (indented) are folded into the report.
function parse(text) {
  const out = {};
  let cur = null;
  const flush = () => {
    if (!cur) return;
    const rep = cur.replace(/=\s*$/, "").replace(/\s+/g, " ").trim();
    const m = rep.match(/^(?:(?:METAR|SPECI|TAF)\s+)?(?:(?:AMD|COR)\s+)?([A-Z]{4})\s+\d{6}Z/);
    if (m && !out[m[1]]) out[m[1]] = rep;
    cur = null;
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (/^\s/.test(line) && cur) cur += " " + line.trim();
    else { flush(); cur = line.trim(); }
  }
  flush();
  return out;
}

const chunks = [];
for (let i = 0; i < stations.length; i += 40) chunks.push(stations.slice(i, i + 40));
const metar = {}, taf = {};
for (const c of chunks) {
  Object.assign(metar, parse(await get("metar", c)));
  Object.assign(taf, parse(await get("taf", c)));
}
if (Object.keys(metar).length < stations.length / 2) throw new Error("too few METARs: " + Object.keys(metar).length);

writeFileSync("wx.json", JSON.stringify({ generated: new Date().toISOString(), metar, taf }));
console.log(`${stations.length} stations: ${Object.keys(metar).length} METAR, ${Object.keys(taf).length} TAF`);
console.log("no METAR:", stations.filter((s) => !metar[s]).join(" ") || "-");
console.log("no TAF:", stations.filter((s) => !taf[s]).join(" ") || "-");
