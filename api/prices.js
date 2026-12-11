// api/prices.js — every price the dashboard needs, in one request
//
// GET /api/prices?symbols=AAPL,MSFT,NVDA,...   (up to 600 symbols)
// → { quotes: { AAPL: { price, prev, change, changePercent } }, count, missing: [...], ts }
//
// Yahoo returns ~150 symbols per call, so 509 candidates = 4 calls run in parallel
// (about 1–2 seconds), instead of 509 one-at-a-time calls from the browser.
// Vercel's CDN caches the answer for 60 seconds, so repeat visits are instant and
// Yahoo sees at most one request per minute for the same list.

import { yahooQuotes } from './_yahoo.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');

  const symbols = [
    ...new Set(
      String(req.query.symbols || '')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter((s) => /^[A-Z0-9.\-^=]{1,15}$/.test(s))
    ),
  ].slice(0, 600);

  if (!symbols.length) return res.status(400).json({ error: 'symbols param required', quotes: {} });

  // Yahoo writes US share classes with a dash (BRK-B), the app uses a dot (BRK.B).
  // Exchange suffixes like .TO stay as they are.
  const toYahoo = (s) => (/^[A-Z]+\.[A-Z]$/.test(s) ? s.replace('.', '-') : s);
  const fromYahoo = Object.fromEntries(symbols.map((s) => [toYahoo(s), s]));

  try {
    const raw = await yahooQuotes(symbols.map(toYahoo));
    const quotes = {};
    for (const [ySym, q] of Object.entries(raw)) quotes[fromYahoo[ySym] || ySym] = q;
    const missing = symbols.filter((s) => !quotes[s]);
    const count = Object.keys(quotes).length;

    // Only let the CDN cache a useful answer; a failed one should be retried next time.
    res.setHeader(
      'Cache-Control',
      count > 0 ? 's-maxage=60, stale-while-revalidate=120' : 'no-store'
    );
    return res.status(200).json({ quotes, count, total: symbols.length, missing, source: 'yahoo', ts: Date.now() });
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ error: 'Bulk quote failed', detail: e.message, quotes: {} });
  }
}
