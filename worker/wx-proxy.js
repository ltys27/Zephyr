// ZEPHYR weather proxy (Cloudflare Worker).
// NOAA Aviation Weather Center sends no CORS headers, so a web page cannot
// call it directly. This Worker fetches METAR/TAF from NOAA on demand and
// returns the raw text with CORS for the ZEPHYR app only.
//   GET /?kind=metar&ids=WSSS,VVTS      GET /?kind=taf&ids=WSSS,VVTS
// Indonesian stations NOAA has nothing for (e.g. the WIDD TAF) are looked up
// at BMKG, Indonesia's met service, and appended; the last line then reads
// "#BMKG WIDD ..." so the app can label the source.
const ALLOWED_ORIGINS = ["https://ltys27.github.io"];
const UA = "zephyr-wx-proxy";
const BMKG = {
  metar: "https://web-aviation.bmkg.go.id/web/metar_speci.php",
  taf: "https://web-aviation.bmkg.go.id/web/taf.php",
};
const BMKG_RE = {
  metar: /(?:METAR|SPECI) (?:COR )?([A-Z]{4}) \d{6}Z[^=<]*=/g,
  taf: /TAF (?:AMD |COR )?([A-Z]{4}) \d{6}Z[^=<]*=/g,
};

// BMKG's search is a web form: load the page for its form token and session
// cookie, then post the station list. Results come newest first.
async function bmkgLookup(kind, ids) {
  const page = await fetch(BMKG[kind], { headers: { "User-Agent": UA } });
  if (!page.ok) return {};
  const tok = (await page.text()).match(/name="_token" value="([^"]+)"/);
  if (!tok) return {};
  const cookie = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const iso = (ms) => new Date(ms).toISOString().slice(0, 16);
  const now = Date.now();
  const res = await fetch(BMKG[kind], {
    method: "POST",
    headers: { "User-Agent": UA, "Cookie": cookie, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      _token: tok[1],
      stasiun: ids.join(" "),
      from: iso(now - (kind === "taf" ? 36 : 12) * 3600e3),
      to: iso(now + 12 * 3600e3),
    }),
  });
  if (!res.ok) return {};
  const html = await res.text();
  const out = {};
  for (const m of html.matchAll(BMKG_RE[kind])) {
    if (ids.includes(m[1]) && !out[m[1]]) out[m[1]] = m[0].replace(/\s+/g, " ").replace(/\s*=$/, "");
  }
  return out;
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET",
      "Vary": "Origin",
    };
    const reply = (body, status, extra) =>
      new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...cors, ...extra } });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET") return reply("GET only", 405);

    const url = new URL(request.url);
    const kind = url.searchParams.get("kind");
    const ids = (url.searchParams.get("ids") || "").toUpperCase();
    if (kind !== "metar" && kind !== "taf") return reply("kind must be metar or taf", 400);
    if (!/^[A-Z]{4}(,[A-Z]{4}){0,59}$/.test(ids)) return reply("ids must be 1-60 ICAO codes", 400);

    // Same request within 60 s is served from Cloudflare's cache, so a burst
    // of refreshes costs NOAA one call.
    const upstream = `https://aviationweather.gov/api/data/${kind}?ids=${ids}&format=raw`;
    const cacheKey = new Request(upstream);
    const cache = caches.default;
    let res = await cache.match(cacheKey);
    if (!res) {
      const r = await fetch(upstream, { headers: { "User-Agent": UA } });
      if (r.status !== 200 && r.status !== 204) return reply("NOAA returned HTTP " + r.status, 502);
      res = new Response(r.status === 204 ? "" : await r.text(), { headers: { "Cache-Control": "public, max-age=60" } });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
    }
    let body = await res.text();

    // Indonesian stations (WA.., WI..) missing from NOAA: ask BMKG, cached
    // 5 min (METAR) or 10 min (TAF), including an empty answer.
    const have = new Set([...body.matchAll(/(?:^|\n)(?:METAR |SPECI |TAF )?(?:AMD |COR )?([A-Z]{4}) \d{6}Z/g)].map((m) => m[1]));
    const missing = ids.split(",").filter((id) => /^W[AI]/.test(id) && !have.has(id));
    if (missing.length) {
      const bKey = new Request(`https://zephyr-wx.invalid/bmkg/${kind}/${missing.join(",")}`);
      let bRes = await cache.match(bKey);
      let found = null;
      if (bRes) found = await bRes.json();
      else {
        try { found = await bmkgLookup(kind, missing); } catch (e) { found = null; }
        if (found) {
          const ttl = kind === "taf" ? 600 : 300;
          ctx.waitUntil(cache.put(bKey, new Response(JSON.stringify(found), { headers: { "Cache-Control": `public, max-age=${ttl}` } })));
        }
      }
      const got = Object.keys(found || {});
      if (got.length) {
        body = body.replace(/\s*$/, "") + "\n" + got.map((id) => found[id]).join("\n") + "\n#BMKG " + got.join(" ") + "\n";
      }
    }
    return reply(body, 200, { "Cache-Control": "no-store" });
  },
};
