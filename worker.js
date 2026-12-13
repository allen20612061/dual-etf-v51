/*
 * Optional free CORS proxy for 雙 ETF 投資紀律 V5.1 (Cloudflare Workers).
 *
 * Why: browsers block direct fetch() to TWSE/TAIFEX (no CORS headers).
 * Deploy this file as a Cloudflare Worker (free tier is enough for personal
 * use), then paste the Worker URL into the app: 策略設定 → CORS Proxy 網址.
 * The app calls:  https://your-worker.workers.dev/?url=<encoded target>
 *
 * Safety: only the allowlisted TWSE/TAIFEX hosts below can be proxied,
 * only GET, no credentials are forwarded. Do not add other hosts lightly —
 * an open proxy can be abused by third parties.
 */
const ALLOWED_HOSTS = new Set([
  'mis.twse.com.tw',
  'www.twse.com.tw',
  'openapi.twse.com.tw',
  'www.taifex.com.tw'
]);

export default {
  async fetch(request) {
    const reqUrl = new URL(request.url);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method !== 'GET')
      return new Response('Method not allowed', { status: 405, headers: cors });

    const target = reqUrl.searchParams.get('url');
    if (!target) return new Response('Missing ?url=', { status: 400, headers: cors });
    let t;
    try { t = new URL(target); } catch { return new Response('Bad url', { status: 400, headers: cors }); }
    if (t.protocol !== 'https:' || !ALLOWED_HOSTS.has(t.hostname))
      return new Response('Host not allowlisted', { status: 403, headers: cors });

    const upstream = await fetch(t.toString(), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; DualETF-V51 personal PWA)',
        'Accept': 'application/json,text/plain,*/*'
      },
      cf: { cacheTtl: 0, cacheEverything: false }
    });
    const headers = new Headers(cors);
    const ct = upstream.headers.get('content-type');
    if (ct) headers.set('Content-Type', ct);
    headers.set('Cache-Control', 'no-store');
    return new Response(upstream.body, { status: upstream.status, headers });
  }
};
