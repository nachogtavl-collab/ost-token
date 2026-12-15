/* Shapes Polymarket events into board records. Used at deploy time by
 * scripts/fetch-prediction-market-snapshot.js and in the browser, where live()
 * rebuilds the list when the deployed snapshot is old: without it the board kept
 * selling markets that had already finished. */
(function (root) {
  'use strict';
  function polymarketFilter(item) {
    return item && item.active !== false && item.closed !== true;
  }

  function legPrice(m) {
    try {
      const prices = typeof m.outcomePrices === 'string' ? JSON.parse(m.outcomePrices) : m.outcomePrices;
      const p = Number(prices && prices[0]);
      return Number.isFinite(p) ? p : NaN;
    } catch (_) { return NaN; }
  }

  function legLabel(event, m) {
    const gi = String(m.groupItemTitle || '').trim();
    if (gi) return gi;
    let q = String(m.question || '').trim();
    const ev = String(event.title || '').trim();
    if (ev && q.toLowerCase().startsWith(ev.toLowerCase())) q = q.slice(ev.length).replace(/^[\s:—-]+/, '');
    return q || 'Option';
  }

  function flattenEventMarkets(events) {
    const out = [];
    (events || []).forEach(event => {
      const legs = (event.markets || []).filter(polymarketFilter);
      // Polymarket's signature: grouped events (Who wins? A/B/C/…) become ONE
      // record carrying the whole outcome ladder instead of N scattered cards.
      const priced = legs.map(m => ({ m, price: legPrice(m) })).filter(x => Number.isFinite(x.price) && x.price > 0.001 && x.price < 0.999);
      if (legs.length >= 3 && priced.length >= 3 && event.title) {
        priced.sort((a, b) => b.price - a.price);
        out.push({
          id: 'group:' + (event.id || event.slug || event.title),
          question: event.title,
          description: 'Multi-outcome event — ' + priced.length + ' options. Prices are live Polymarket consensus per outcome.',
          slug: event.slug || '',
          groupOutcomes: priced.slice(0, 10).map(x => ({
            label: legLabel(event, x.m).slice(0, 48),
            price: Number(x.price.toFixed(4)),
            marketId: x.m.id,
            conditionId: x.m.conditionId,
            clobTokenIds: x.m.clobTokenIds
          })),
          endDate: legs.reduce((mx, m) => (m.endDate && (!mx || m.endDate > mx)) ? m.endDate : mx, ''),
          volume24hr: legs.reduce((sv, m) => sv + (Number(m.volume24hr) || 0), 0),
          liquidityNum: legs.reduce((sv, m) => sv + (Number(m.liquidityNum) || 0), 0),
          active: true,
          closed: false
        });
        return; // group record replaces the scattered legs
      }
      legs.forEach(m => {
        if (event.title && m.question && m.question.length < 26) {
          m = Object.assign({}, m, { question: event.title + ': ' + m.question });
        }
        out.push(m);
      });
    });
    return out;
  }

  const TTL = 10 * 60 * 1000;
  let cached = null;
  // The busiest open events right now. One request per 10 minutes, shared by every caller.
  function live() {
    if (cached && (cached.p || Date.now() - cached.at < TTL)) return cached.p || Promise.resolve(cached.list);
    const small = typeof innerWidth === 'number' && innerWidth < 800;
    const path = '/events?limit=' + (small ? 100 : 200) + '&active=true&closed=false&order=volume24hr&ascending=false';
    const api = String(root.OST_API_BASE || 'https://ost-api.nachogtavl.workers.dev').replace(/\/$/, '');
    const get = (u) => fetch(u, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(9000) }).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });
    const p = get('https://gamma-api.polymarket.com' + path).catch(() => get(api + '/gamma' + path)).then((events) => {
      const list = flattenEventMarkets(Array.isArray(events) ? events : []);
      if (!list.length) throw new Error('no live events');
      cached = { at: Date.now(), list };
      return list;
    });
    cached = { p };
    p.catch(() => { cached = null; });
    return p;
  }
  const api = { polymarketFilter, flattenEventMarkets, live };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.OST_MARKET_CATALOG = api;
})(typeof window === 'undefined' ? globalThis : window);
