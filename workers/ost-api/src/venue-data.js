// Polymarket price history, and server-side truth for wallet prediction tickets.
const HISTORY = 'https://data-api.polymarket.com/v2/prices-history';
const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';
const FIVE_MIN = 300000;
// BTC 5-min bets moved to the play ledger; on-chain stakes on those rounds only exist up to this date.
const BTC_ONCHAIN_UNTIL = Date.UTC(2026, 11, 16);
const num = (x) => { const n = Number(x); return x == null || x === '' || !Number.isFinite(n) ? null : n; };

async function getJson(url, ms = 6000) {
  const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { status: r.status });
  return r.json();
}

// The old CLOB query (market, interval, fidelity in minutes, startTs, endTs) was
// retired with HTTP 410. Every client already falls back to our /clob relay, so
// the relay answers the old query from the new API, in the old {history:[{t,p}]} shape.
export function historyQuery(params, now = Date.now()) {
  const token = String(params.get('market') || params.get('token_id') || '');
  if (!/^\d{10,90}$/.test(token)) return null;
  const q = new URLSearchParams({ token_id: token });
  const fid = Math.max(1, num(params.get('fidelity')) || 60) * 60;
  const interval = params.get('interval') || 'max';
  const start = num(params.get('startTs')), end = num(params.get('endTs')) || Math.floor(now / 1000);
  const bucket = (min, max = 86400) => q.set('bucket_seconds', String(Math.min(max, Math.max(min, Math.round(fid / 60) * 60))));
  if (start) { q.set('start', String(Math.max(Math.floor(start), Math.floor(end) - 15 * 86400))); q.set('end', String(Math.floor(end))); bucket(60); }
  else if (interval === '1h' || interval === '6h') { const e = Math.floor(now / 60000) * 60; q.set('start', String(e - (interval === '1h' ? 3600 : 21600))); q.set('end', String(e)); bucket(60); }
  else if (interval === '1d') { q.set('interval', '1d'); bucket(60); }
  else if (interval === '1w') { q.set('interval', '1w'); bucket(300); }
  else if (interval === '1m') { q.set('interval', '1m'); bucket(600); }
  else { q.set('interval', 'max'); q.set('bucket_seconds', fid <= 10800 ? '10800' : '43200'); }   // the widths kept for a market's whole life
  return q;
}
export async function priceHistory(params) {
  const q = historyQuery(params);
  if (!q) return null;
  const j = await getJson(HISTORY + '?' + q.toString());
  return { history: (Array.isArray(j.data) ? j.data : []).map(x => ({ t: Number(x.timestamp), p: Number(x.price) })).filter(x => x.t > 0 && Number.isFinite(x.p)) };
}

// What is this on-chain ticket worth, judged by the server alone?
//   null               the server cannot tell (the caller keeps its conservative caps)
//   { lost: true }     the market resolved against it
//   { maxOst, basis }  the most it can pay: shares at the checked entry price x the checked current price
// Throws when a source is down. `roundResult(openAt)` reads the settled BTC round.
export async function ticketTruth(stake, { roundResult, now = Date.now() } = {}) {
  const side = String(stake.side || '').toLowerCase(), memoPrice = num(stake.price);
  const at = num(stake.placedAt) || (num(stake.blockTime) || 0) * 1000;
  const amount = num(stake.amount);
  if (!/^(yes|no)$/.test(side) || !(memoPrice > 0 && memoPrice < 1) || !at || !(amount > 0)) return null;
  const btc = /^ost-btc5m-(\d{13})$/.exec(stake.market || '');
  if (btc) {
    const openAt = Number(btc[1]);
    if (at >= BTC_ONCHAIN_UNTIL || at < openAt || at >= openAt + FIVE_MIN || now < openAt + FIVE_MIN) return null;
    const r = await roundResult(openAt);
    const beat = num(r && (r.priceToBeat || r.openPrice)), close = num(r && r.closePrice);
    if (!(beat > 0 && close > 0) || close === beat) return null;
    if ((close > beat) !== (side === 'yes')) return { lost: true, basis: 'btc-round' };
    return { maxOst: amount / Math.max(1 / 3, memoPrice), basis: 'btc-round' };
  }
  if (!/^\d{1,10}$/.test(stake.market || '')) return null;
  const m = await getJson(GAMMA + '/markets/' + stake.market);
  const list = (v) => { try { return Array.isArray(v) ? v : JSON.parse(v || '[]'); } catch (_) { return []; } };
  const names = list(m.outcomes).map(x => String(x).toLowerCase()), prices = list(m.outcomePrices).map(Number), tokens = list(m.clobTokenIds);
  const i = names.indexOf(side);
  if (names.length !== 2 || i < 0 || !tokens[i]) return null;
  let current;
  if (m.closed) {
    current = prices[i];
    if (!(current >= 0 && current <= 1)) return null;
    if (current <= 0.01) return { lost: true, basis: 'polymarket' };
  } else {
    const mid = num((await getJson(CLOB + '/midpoint?token_id=' + tokens[i])).mid);
    if (mid == null) return null;
    current = Math.min(1, mid + 0.02);          // the sell was quoted a moment ago
  }
  // The memo price is written by the buyer; the market's own price at that moment is not.
  const h = await getJson(HISTORY + '?token_id=' + tokens[i] + '&as_of=' + Math.floor(at / 1000));
  const p = h.data && h.data[0];
  if (!p || !(Number(p.price) > 0) || at / 1000 - Number(p.timestamp) > 2 * 86400) return null;
  const entry = Math.max(0.005, memoPrice, Number(p.price) - 0.02);
  return { maxOst: amount / entry * current, basis: 'polymarket' };
}
export const serverCanVerify = (market) => /^\d{1,10}$/.test(String(market || ''));
// Has this Polymarket market stopped trading? Unknown counts as "no": a slow venue never blocks a buy.
export async function marketEnded(market) {
  if (!serverCanVerify(market)) return false;
  try { return (await getJson(GAMMA + '/markets/' + market, 3000)).closed === true; } catch (_) { return false; }
}
