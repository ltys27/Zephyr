// ZEPHYR weather proxy (Cloudflare Worker).
// NOAA Aviation Weather Center sends no CORS headers, so a web page cannot
// call it directly. This Worker fetches METAR/TAF from NOAA on demand and
// returns the raw text with CORS for the ZEPHYR app only.
//   GET /?kind=metar&ids=WSSS,VVTS      GET /?kind=taf&ids=WSSS,VVTS
const ALLOWED_ORIGINS = ["https://ltys27.github.io"];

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
      const r = await fetch(upstream, { headers: { "User-Agent": "zephyr-wx-proxy" } });
      if (r.status !== 200 && r.status !== 204) return reply("NOAA returned HTTP " + r.status, 502);
      res = new Response(r.status === 204 ? "" : await r.text(), { headers: { "Cache-Control": "public, max-age=60" } });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
    }
    return reply(await res.text(), 200, { "Cache-Control": "no-store" });
  },
};
