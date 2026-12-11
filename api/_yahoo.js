// api/_yahoo.js — shared Yahoo Finance helper (not a route: Vercel skips files starting with "_")
//
// Since 2023 Yahoo's quote and quoteSummary endpoints need a session cookie plus a
// "crumb" token. Without them they return 401, which is why fundamentals and futures broke.
// This helper gets the cookie + crumb once, keeps them in memory while the function
// instance is warm, and retries once with a fresh crumb if Yahoo rejects it.

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const CRUMB_TTL_MS = 30 * 60 * 1000;

let session = null; // { cookie, crumb, ts }
let pending = null; // shared in-flight refresh, so parallel batches fetch one crumb, not one each

function readSetCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
  const raw = res.headers.get('set-cookie');
  return raw ? raw.split(/,(?=[^;]+=)/) : [];
}

async function getSession(force = false, usedCrumb = null) {
  if (pending) return pending;
  // A forced refresh is skipped if another request already replaced the crumb that failed
  if (session && Date.now() - session.ts < CRUMB_TTL_MS && (!force || session.crumb !== usedCrumb)) return session;
  pending = refreshSession().finally(() => { pending = null; });
  return pending;
}

async function refreshSession() {
  // 1. Any Yahoo page that sets the A3 cookie. fc.yahoo.com answers 404 but still sets it.
  const r1 = await fetch('https://fc.yahoo.com/', {
    headers: { 'User-Agent': UA },
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  const cookie = r1
    ? readSetCookies(r1).map((c) => c.split(';')[0]).filter(Boolean).join('; ')
    : '';

  // 2. Exchange the cookie for a crumb.
  const r2 = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', {
    headers: { 'User-Agent': UA, Cookie: cookie },
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  const crumb = r2 && r2.ok ? (await r2.text()).trim() : '';

  session = { cookie, crumb: crumb && !crumb.includes('<') ? crumb : '', ts: Date.now() };
  return session;
}

/**
 * Fetch a Yahoo Finance JSON URL with cookie + crumb.
 * Returns parsed JSON, or null on failure.
 */
export async function yahooJson(url, { timeout = 8000 } = {}) {
  let used = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await getSession(attempt > 0, used);
    used = s.crumb;
    const sep = url.includes('?') ? '&' : '?';
    const full = s.crumb ? `${url}${sep}crumb=${encodeURIComponent(s.crumb)}` : url;
    try {
      const r = await fetch(full, {
        headers: { 'User-Agent': UA, Accept: 'application/json', Cookie: s.cookie },
        signal: AbortSignal.timeout(timeout),
      });
      if (r.status === 401 || r.status === 403) continue; // stale crumb → refresh once
      if (!r.ok) return null;
      return await r.json();
    } catch {
      if (attempt === 1) return null;
    }
  }
  return null;
}

/**
 * Quotes for many symbols using Yahoo's batch quote endpoint.
 * Splits into batches of `batchSize` and runs them in parallel.
 * Returns { SYMBOL: { price, prev, change, changePercent, name } }.
 */
export async function yahooQuotes(symbols, batchSize = 150) {
  const batches = [];
  for (let i = 0; i < symbols.length; i += batchSize) batches.push(symbols.slice(i, i + batchSize));

  const fields = [
    'regularMarketPrice',
    'regularMarketPreviousClose',
    'regularMarketChange',
    'regularMarketChangePercent',
    'shortName',
  ].join(',');

  const results = await Promise.all(
    batches.map((b) =>
      yahooJson(
        `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${b
          .map(encodeURIComponent)
          .join(',')}&fields=${fields}`,
        { timeout: 9000 }
      )
    )
  );

  const out = {};
  for (const data of results) {
    for (const q of data?.quoteResponse?.result || []) {
      const price = q.regularMarketPrice;
      if (!q.symbol || !price) continue;
      const prev = q.regularMarketPreviousClose ?? null;
      const change = q.regularMarketChange ?? (prev ? price - prev : 0);
      const changePercent =
        q.regularMarketChangePercent ?? (prev ? ((price - prev) / prev) * 100 : 0);
      out[q.symbol] = { price, prev, change, changePercent, name: q.shortName || q.symbol };
    }
  }
  return out;
}

/** Daily closes from the v8 chart endpoint (no crumb needed). */
export async function yahooDailyCloses(symbol, range = '6mo') {
  const data = await yahooJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=${range}`
  );
  const result = data?.chart?.result?.[0];
  if (!result) return null;
  const ts = result.timestamp || [];
  const closes = result.indicators?.quote?.[0]?.close || [];
  const points = ts
    .map((t, i) => ({ date: new Date(t * 1000).toISOString().split('T')[0], close: closes[i] }))
    .filter((p) => p.close != null);
  // Previous close = the second-to-last daily bar (meta.chartPreviousClose is the close
  // before the whole range, not yesterday's close).
  return {
    points,
    price: result.meta?.regularMarketPrice ?? points.at(-1)?.close ?? null,
    prev: points.length >= 2 ? points.at(-2).close : null,
  };
}
