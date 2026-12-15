// Ghost AI v2 — sovereign rebuild. Mounts at /ghost/v2/*
import { handleGhostV2Request } from './ghost/index.js';
import { handleMeshRequest }    from './mesh/index.js';
import { handleStudioRequest } from './studio/hub.js';
import { handleOstPriceRequest } from './ost-price.js';
import { handleRealtimeRequest, publishRealtimeEvent } from './realtime.js';
import { handleWalletPayoutsRequest } from './wallet-payouts.js';
import { handleGamesRngRequest } from './games-rng.js';
import { handleSettlementRequest } from './settlement.js';
import { handleAdRequest } from './ad-treasury.js';
import { handleAnchorRequest } from './ost-anchor.js';
import { handleBalanceTruth } from './balance-truth.js';
import { verifyWalletAuth, isProtectedPath, issueSession } from './wallet-auth.js';
import { priceHistory } from './venue-data.js';

// ── Phase 1: ONE wallet-auth choke point in front of every wallet-scoped mutation.
// WALLET_AUTH_MODE: 'log' (verify + tag response, never block) until the client
// ships; 'enforce' (401) after. Server-originated calls (x-ost-internal) bypass.
async function walletAuthGuard(request, env, path, method) {
  if (!isProtectedPath(path, method)) return { request, authTag: '' };
  const internalKey = env && env.INTERNAL_MUTATION_KEY;
  if (internalKey && request.headers.get('x-ost-internal') === internalKey) return { request, authTag: 'internal' };
  let bodyText = '';
  try { bodyText = await request.text(); } catch (_) { bodyText = ''; }
  const result = await verifyWalletAuth(request, env, bodyText, path, method);
  // POSITIONS_AUTH_MODE (optional var) can relax ONLY /positions to 'log' while
  // clients that sign it roll out; unset = the global WALLET_AUTH_MODE.
  // WALLET_EVENTS_AUTH_MODE does the same for POST /wallet/events (a rollback
  // knob only: the live client has signed that path since 2026-10-01).
  const pathMode = (path === '/positions' && env && env.POSITIONS_AUTH_MODE) ? env.POSITIONS_AUTH_MODE
    : (path === '/wallet/events' && env && env.WALLET_EVENTS_AUTH_MODE) ? env.WALLET_EVENTS_AUTH_MODE : '';
  const mode = String(pathMode || (env && env.WALLET_AUTH_MODE) || 'log');
  const fwd = new Request(request.url, { method, headers: request.headers, body: bodyText || undefined });
  if (!result.ok && mode === 'enforce') {
    // AUTH-1: the replay guard itself being down is an OUTAGE, not a bad
    // signature — say so (503, retryable) instead of a misleading 401.
    if (result.reason === 'auth_unavailable') {
      return { response: json({ ok: false, error: 'auth_unavailable', code: 'auth_unavailable', retryable: true, serverTime: Date.now(), message: authFailureMessage('auth_unavailable') }, 503) };
    }
    // AUTH-1 / contract C11: every 401 carries a readable message and the
    // server's clock, so a client whose clock is off can correct and retry.
    return { response: json({ ok: false, error: 'wallet_auth_required', code: 'wallet_auth_required', reason: result.reason, serverTime: Date.now(), skewMs: result.skewMs, message: authFailureMessage(result.reason, result.skewMs), note: 'Sign in with your wallet — this action must be authorized by the wallet it names.' }, 401) };
  }
  return { request: fwd, authTag: result.ok ? ('ok:' + result.via) : ('fail:' + result.reason) };
}
function authFailureMessage(reason, skewMs) {
  if (reason === 'stale_timestamp') {
    const mins = Math.max(1, Math.round(Math.abs(Number(skewMs) || 0) / 60000));
    return 'Your device clock is about ' + mins + ' minute' + (mins === 1 ? '' : 's') + ' off. Turn on automatic date & time, then try again.';
  }
  if (reason === 'replay') return 'This request was already used. Please try again.';
  if (reason === 'auth_unavailable') return 'Wallet sign-in is briefly unavailable. Nothing was done — try again in a moment.';
  if (reason === 'wallet_mismatch') return 'This request names a different wallet than the one that signed it.';
  if (reason === 'bad_signature' || reason === 'bad_session') return 'Your wallet signature could not be verified. Reconnect your wallet and try again.';
  return 'Connect and sign with your wallet to do this.';
}
function withAuthTag(res, tag) {
  if (!tag) return res;
  try {
    const out = new Response(res.body, res);
    out.headers.set('x-ost-auth', tag);
    if (!out.headers.get('x-ost-server-time')) out.headers.set('x-ost-server-time', String(Date.now()));
    out.headers.set('access-control-expose-headers', 'x-ost-auth, x-ost-server-time, date, retry-after');
    return out;
  } catch (_) { return res; }
}
// Every Durable Object stub call on a money path goes through this: a DO reset
// ("Durable Object reset because its code was updated.") must reach the browser
// as a readable, CORS-enabled 503 (contract C4), never an opaque platform error.
async function doStubFetch(stub, input, init, label) {
  try {
    return init === undefined ? await stub.fetch(input) : await stub.fetch(input, init);
  } catch (err) {
    return json({ ok: false, error: 'gate_reset', code: 'gate_reset', retryable: true, service: label || 'gate', message: 'The OST ' + (label || 'service') + ' restarted mid-request. Check your balance or the status before retrying — a retry never pays twice.', detail: String((err && err.message) || err).slice(0, 160) }, 503, { 'cache-control': 'no-store' });
  }
}
import { ensureRpcConfigured as poolEnsureRpc, withRpc as poolWithRpc, rpcEndpointList as poolRpcEndpointList, sendSerialized as poolSendSerialized } from './solana-pool.js';
import bs58 from 'bs58';

export { MeshHub } from './mesh/hub.js';
export { StudioHub } from './studio/hub.js';
export { RealtimeHub } from './realtime.js';
export { PayoutGate } from './wallet-payouts.js';
export { GameSeedHub } from './games-rng.js';
export { PurchaseLedger } from './purchase-ledger.js';
export { AdTreasury } from './ad-treasury.js';
export { LoanLedger } from './loan-ledger.js';
export { PredictionLedger } from './prediction-ledger.js';
export { PlayLedger } from './play-ledger.js';

/**
 * OST Prediction API Server — Cloudflare Worker
 * ============================================================
 * A real edge server that powers the OST prediction market UI.
 * Deployed at the edge (Cloudflare) so it's fast everywhere.
 *
 * ENDPOINTS
 * ---------
 *   GET /health                      → server status + BTC price
 *   GET /btc/price                   → live BTC-USD from multi-source waterfall
 *   GET /btc/history                 → 30-min tick history for the sparkline
 *   GET /markets                     → Polymarket active markets
 *   GET /markets/:id                 → single market with book + trades + history
 *   GET /markets/:id/book            → orderbook only
 *   GET /markets/:id/trades          → recent trades
 *   GET /rounds/current              → current 5-min BTC round metadata
 *   POST /rounds/open-price          → set open price for a round (from UI)
 *   GET /positions/:wallet           → positions for a wallet (KV-backed)
 *   POST /positions                  → record a new position  (KV-backed)
 *   GET /wallet/events/:wallet       -> wallet activity events for one address
 *   POST /wallet/events              -> record wallet activity for cross-device sync
 *   OPTIONS *                        → CORS preflight
 *
 * DEPLOY
 * ------
 *   cd workers/ost-api
 *   npx wrangler deploy
 *
 * Then set window.OST_API_BASE on the site:
 *   <script>window.OST_API_BASE = "https://ost-api-pages.pages.dev";</script>
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, accept, x-ost-wallet, x-ost-ts, x-ost-nonce, x-ost-sig, x-ost-session, x-ost-internal, x-mesh-addr, x-mesh-ts, x-mesh-nonce, x-mesh-sig',
  'Access-Control-Expose-Headers': 'x-ost-relay, x-ost-auth, x-ost-server-time, date, retry-after',
  'Access-Control-Max-Age': '86400'
};
const FIVE_MIN_MS = 5 * 60 * 1000;

// ── helpers ─────────────────────────────────────────────────────────────────

import { handlePush } from './push.js';

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // AUTH-1: the server clock on every JSON answer (exposed via CORS) so a
      // client can learn its clock offset without a dedicated call.
      'x-ost-server-time': String(Date.now()),
      'date': new Date().toUTCString(),
      ...CORS_HEADERS,
      ...extra
    }
  });
}

function currentRound() {
  const now = Date.now();
  const openAt = Math.floor(now / FIVE_MIN_MS) * FIVE_MIN_MS;
  return {
    id: `ost-btc5m-${openAt}`,
    openAt,
    closeAt: openAt + FIVE_MIN_MS,
    msLeft: openAt + FIVE_MIN_MS - now,
    description: '5-minute BTC-USDT direction market. Settles on Binance spot at close.'
  };
}

// ── BTC price: waterfall of public feeds ─────────────────────────────────────

// ORDER = real exchange TRADE tickers first. Coinbase's v2 "spot" endpoint was found
// (2026-09-25) returning one frozen price for minutes while the exchange traded ~$30
// away - and it was our de-facto settlement source (Binance 451s Cloudflare IPs), so
// rounds showed price == beat, a flat chart and 50/50 odds. It is now last resort.
const BTC_FEEDS = [
  { name: 'coinbase-exchange', url: 'https://api.exchange.coinbase.com/products/BTC-USD/ticker', pick: j => j?.price && Number(j.price) },
  { name: 'kraken', url: 'https://api.kraken.com/0/public/Ticker?pair=XBTUSD', pick: j => { const r = j && j.result && (j.result.XXBTZUSD || Object.values(j.result)[0]); return r && r.c && Number(r.c[0]); } },
  { name: 'binance-vision', url: 'https://data-api.binance.vision/api/v3/ticker/price?symbol=BTCUSDT', pick: j => j?.price && Number(j.price) },
  { name: 'binance', url: 'https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT', pick: j => j?.price && Number(j.price) },
  { name: 'coinbase', url: 'https://api.coinbase.com/v2/prices/BTC-USD/spot', pick: j => j?.data?.amount && Number(j.data.amount) },
  { name: 'coingecko', url: 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd', pick: j => j?.bitcoin?.usd && Number(j.bitcoin.usd) }
];

// FREEZE DETECTOR. A live BTC ticker never prints the identical price for 45s+. A
// source that does is serving a cached/stuck value - skip it rather than stamp a
// stale number with a fresh timestamp (the masking anti-pattern).
const BTC_FEED_LAST = new Map();   // name -> { price, since }
const BTC_FREEZE_MS = 45000;
function feedIsFrozen(name, price) {
  const now = Date.now(), last = BTC_FEED_LAST.get(name);
  if (!last || last.price !== price) { BTC_FEED_LAST.set(name, { price, since: now }); return false; }
  return now - last.since > BTC_FREEZE_MS;
}

const BTC_FETCH_OPTS = { headers: { accept: 'application/json', 'cache-control': 'no-cache, no-store, max-age=0', pragma: 'no-cache', 'user-agent': 'OST-API/1.0' }, cf: { cacheTtl: 0 } };

async function fetchBtcPrice() {
  for (const feed of BTC_FEEDS) {
    try {
      const r = await fetch(feed.url, BTC_FETCH_OPTS);
      if (!r.ok) continue;
      const price = feed.pick(await r.json());
      if (Number.isFinite(price) && price > 1000 && !feedIsFrozen(feed.name, price)) return { price, source: feed.name };
    } catch (_) { /* try next */ }
  }
  return null;
}

async function fetchBtcPriceFast(timeoutMs = 520) {
  const attempts = BTC_FEEDS.map(async feed => {
    const r = await fetchWithDeadline(feed.url, BTC_FETCH_OPTS, timeoutMs);
    if (!r.ok) throw new Error(feed.name + ' ' + r.status);
    const price = feed.pick(await r.json());
    if (!Number.isFinite(price) || price <= 1000) throw new Error(feed.name + ' empty price');
    return { price, source: feed.name };
  });
  const results = await Promise.allSettled(attempts);
  // Results keep BTC_FEEDS order, so the highest-priority live, non-frozen source wins.
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value && !feedIsFrozen(result.value.source, result.value.price)) return result.value;
  }
  return null;
}

// ── Canonical BTC round state ────────────────────────────────────────────────
// The worker is the SINGLE SOURCE OF TRUTH for the 5-min BTC round so that
// every browser sees the IDENTICAL openPrice, livePrice, and YES/NO odds.
// Without this, two users who happen to hit Coinbase / Binance / Kraken at
// slightly different ms can lock different open prices and get wildly
// different YES/NO numbers (~80¢ vs ~50¢ on the exact same round).
const BTC_TICK_RING_MAX = 600;          // ~10 min of 1Hz ticks per round bucket
const BTC_LIVE_TTL_S = 60 * 30;         // shared "latest tick" cache TTL
// Share-price bounds: a side can bottom at 0.1c and top at 99.9c (~100c).
// Was 2c/98c, which clipped deep in/out-of-the-money quotes on both ends.
const BTC_PROB_MIN = 0.001;
const BTC_PROB_MAX = 0.999;
const BTC_LIVE_REFRESH_MS = 650;        // keep Binance stream hot without stale 50/50 rounds
const BTC_DO_SNAPSHOT_CACHE_MS = 250;   // sub-second shared cache inside the Durable Object
const BTC_DO_TICK_MIN_GAP_MS = 550;
const BTC_ROUND_OPEN_MEMORY = new Map();
const BTC_PRIOR_DRIFT_MEMORY = new Map();
// Forward-projection blend factor — priceToBeat = openPrice * (1 + driftBlend * priorDrift).
// Half-mean-revert: assume the next 5 min will repeat ~50% of the last 5 min's drift.
const BTC_DRIFT_BLEND = 0.5;
// Cap projection so a one-off 5-min spike can't push priceToBeat absurdly far
// from the open price (locks the round into a guaranteed YES/NO).
const BTC_DRIFT_CAP_PCT = 0.30;

async function storeRoundOpenPrice(env, round, price, source, ts, priceToBeat) {
  if (!env.OST_KV || !Number.isFinite(price) || price <= 0) return null;
  const beat = Number.isFinite(priceToBeat) && priceToBeat > 0 ? priceToBeat : price;
  const record = {
    openAt: round.openAt,
    closeAt: round.closeAt,
    openPrice: price,
    priceToBeat: beat,
    priceToBeatSource: beat === price ? 'open' : 'projected-5m-drift',
    openPriceSource: source || '',
    openPriceTs: Number(ts) || Date.now(),
    lockedBy: 'worker'
  };
  await kvPut(env, `round:${round.openAt}`, record, 60 * 60 * 2);
  return record;
}

// Fetch the prior 5-min Binance kline so we can project a forward priceToBeat
// instead of using the raw open price (which leaves YES/NO pinned for users
// when BTC trends one way for several minutes). Returns drift fraction
// (priorClose - priorOpen)/priorOpen, or 0 if unavailable.
async function fetchBtcPrior5mDrift(round) {
  const cached = BTC_PRIOR_DRIFT_MEMORY.get(round.openAt);
  if (cached !== undefined) return cached;
  const priorOpenAt = round.openAt - 5 * 60 * 1000;
  const urls = [
    `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=5m&startTime=${priorOpenAt}&limit=1`,
    `https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=5m&startTime=${priorOpenAt}&limit=1`
  ];
  for (const url of urls) {
    try {
      const r = await fetch(url, {
        headers: {
          accept: 'application/json',
          'cache-control': 'no-cache, no-store, max-age=0',
          pragma: 'no-cache',
          'user-agent': 'OST-API/1.0'
        },
        cf: { cacheTtl: 0 }
      });
      if (!r.ok) continue;
      const rows = await r.json();
      const row = Array.isArray(rows) ? rows[0] : null;
      const openTime = Number(row && row[0]);
      const op = Number(row && row[1]);
      const cp = Number(row && row[4]);
      if (openTime === priorOpenAt && Number.isFinite(op) && op > 1000 && Number.isFinite(cp) && cp > 0) {
        const drift = (cp - op) / op;
        BTC_PRIOR_DRIFT_MEMORY.set(round.openAt, drift);
        if (BTC_PRIOR_DRIFT_MEMORY.size > 8) {
          const oldest = Array.from(BTC_PRIOR_DRIFT_MEMORY.keys()).sort((a, b) => a - b)[0];
          BTC_PRIOR_DRIFT_MEMORY.delete(oldest);
        }
        return drift;
      }
    } catch (_) { /* try next */ }
  }
  BTC_PRIOR_DRIFT_MEMORY.set(round.openAt, 0);
  return 0;
}

function projectPriceToBeat(openPrice, priorDrift) {
  if (!Number.isFinite(openPrice) || openPrice <= 0) return openPrice;
  if (!Number.isFinite(priorDrift) || priorDrift === 0) return openPrice;
  const blended = priorDrift * BTC_DRIFT_BLEND;
  const cap = BTC_DRIFT_CAP_PCT / 100; // 0.003 → ±0.3%
  const clamped = Math.max(-cap, Math.min(cap, blended));
  return openPrice * (1 + clamped);
}

async function fetchBtcRoundOpenPrice(round) {
  const cached = BTC_ROUND_OPEN_MEMORY.get(round.openAt);
  if (cached && Number.isFinite(Number(cached.price)) && Number(cached.price) > 0) return cached;
  const urls = [
    `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=5m&startTime=${round.openAt}&limit=1`,
    `https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=5m&startTime=${round.openAt}&limit=1`
  ];
  for (const url of urls) {
    try {
      const r = await fetch(url, {
        headers: {
          accept: 'application/json',
          'cache-control': 'no-cache, no-store, max-age=0',
          pragma: 'no-cache',
          'user-agent': 'OST-API/1.0'
        },
        cf: { cacheTtl: 0 }
      });
      if (!r.ok) continue;
      const rows = await r.json();
      const row = Array.isArray(rows) ? rows[0] : null;
      const openTime = Number(row && row[0]);
      const openPrice = Number(row && row[1]);
      if (openTime === round.openAt && Number.isFinite(openPrice) && openPrice > 1000) {
        const source = url.includes('binance.vision') ? 'binance-kline' : 'binance-kline-api';
        const record = { price: openPrice, source, t: openTime };
        BTC_ROUND_OPEN_MEMORY.set(round.openAt, record);
        if (BTC_ROUND_OPEN_MEMORY.size > 6) {
          const oldest = Array.from(BTC_ROUND_OPEN_MEMORY.keys()).sort((a, b) => a - b)[0];
          BTC_ROUND_OPEN_MEMORY.delete(oldest);
        }
        return record;
      }
    } catch (_) { /* try next */ }
  }
  return null;
}

async function fetchBtcPrior5mDriftFast(round, timeoutMs = 180) {
  return Promise.race([
    fetchBtcPrior5mDrift(round).catch(() => 0),
    new Promise(resolve => setTimeout(() => resolve(0), timeoutMs))
  ]);
}

async function fetchBtcRoundOpenPriceFast(round, timeoutMs = 520) {
  const cached = BTC_ROUND_OPEN_MEMORY.get(round.openAt);
  if (cached && Number.isFinite(Number(cached.price)) && Number(cached.price) > 0) return cached;
  const urls = [
    `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=5m&startTime=${round.openAt}&limit=1`,
    `https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=5m&startTime=${round.openAt}&limit=1`
  ];
  const attempts = urls.map(async url => {
    const r = await fetchWithDeadline(url, {
      headers: {
        accept: 'application/json',
        'cache-control': 'no-cache, no-store, max-age=0',
        pragma: 'no-cache',
        'user-agent': 'OST-API/1.0'
      },
      cf: { cacheTtl: 0 }
    }, timeoutMs);
    if (!r.ok) throw new Error('kline ' + r.status);
    const rows = await r.json();
    const row = Array.isArray(rows) ? rows[0] : null;
    const openTime = Number(row && row[0]);
    const openPrice = Number(row && row[1]);
    if (openTime !== round.openAt || !Number.isFinite(openPrice) || openPrice <= 1000) throw new Error('kline empty');
    const source = url.includes('binance.vision') ? 'binance-kline' : 'binance-kline-api';
    const record = { price: openPrice, source, t: openTime };
    BTC_ROUND_OPEN_MEMORY.set(round.openAt, record);
    if (BTC_ROUND_OPEN_MEMORY.size > 6) {
      const oldest = Array.from(BTC_ROUND_OPEN_MEMORY.keys()).sort((a, b) => a - b)[0];
      BTC_ROUND_OPEN_MEMORY.delete(oldest);
    }
    return record;
  });
  try {
    return Promise.any ? await Promise.any(attempts) : await attempts[0].catch(() => attempts[1]);
  } catch (_) {
    return null;
  }
}

// The DETERMINISTIC close price of a 5-min round = the CLOSE of the Binance 5m
// candle whose openTime === round openAt (its window is [openAt, openAt+5min), so
// its close is the price at the round's closeAt). Same value for everyone, always
// available once the candle finalizes — the settlement source of truth when the
// DO rollover snapshot is missing (which it usually is on sparse devnet traffic).
const BTC_ROUND_CLOSE_MEMORY = new Map();
async function fetchBtcCloseFromKline(openAt, timeoutMs = 2500) {
  const norm = Math.floor(Number(openAt) / FIVE_MIN_MS) * FIVE_MIN_MS;
  const cached = BTC_ROUND_CLOSE_MEMORY.get(norm);
  if (cached && Number(cached.close) > 0) return cached;
  // Coinbase, NOT Binance: Binance blocks Cloudflare datacenter IPs, so its klines
  // never resolve from the Worker (that is why every payout hung). Coinbase's
  // Exchange candles ARE reachable from CF and give the same deterministic 5m
  // close. Rows are [time(sec), low, high, open, close, vol], newest first.
  // Widen the window (-1 to +2 buckets) so the exact target bucket is always in
  // the returned set — a tight [norm, norm+5m] window sometimes excluded it.
  const startISO = new Date(norm - FIVE_MIN_MS).toISOString();
  const endISO = new Date(norm + 2 * FIVE_MIN_MS).toISOString();
  const url = `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=300&start=${startISO}&end=${endISO}`;
  try {
    const r = await fetchWithDeadline(url, { headers: { accept: 'application/json', 'user-agent': 'OST-API/1.0' }, cf: { cacheTtl: 0 } }, timeoutMs);
    if (!r.ok) throw new Error('cb ' + r.status);
    const rows = await r.json();
    const row = Array.isArray(rows) ? rows.find(x => Number(x[0]) === norm / 1000) : null;
    const close = Number(row && row[4]);
    if (!Number.isFinite(close) || close <= 1000) throw new Error('cb candle empty');
    const record = { close, source: 'coinbase-5m-candle', closeAt: norm + FIVE_MIN_MS };
    BTC_ROUND_CLOSE_MEMORY.set(norm, record);
    if (BTC_ROUND_CLOSE_MEMORY.size > 12) { const oldest = Array.from(BTC_ROUND_CLOSE_MEMORY.keys()).sort((a, b) => a - b)[0]; BTC_ROUND_CLOSE_MEMORY.delete(oldest); }
    return record;
  } catch (_) { return null; }
}

async function lockRoundOpenPrice(env, round, price, source) {
  if (!env.OST_KV || !Number.isFinite(price) || price <= 0) return null;
  const key = `round:${round.openAt}`;
  const existing = await kvGet(env, key, null);
  if (existing && Number.isFinite(Number(existing.openPrice)) && Number(existing.openPrice) > 0) {
    // Open price already locked for this round — never overwrite.
    // Backfill priceToBeat once if a previous worker version locked the
    // round before the projected target existed.
    if (!(Number.isFinite(Number(existing.priceToBeat)) && Number(existing.priceToBeat) > 0)) {
      const drift = await fetchBtcPrior5mDrift(round);
      const beat = projectPriceToBeat(Number(existing.openPrice), drift);
      const patched = {
        ...existing,
        priceToBeat: beat,
        priceToBeatSource: beat === Number(existing.openPrice) ? 'open' : 'projected-5m-drift'
      };
      await kvPut(env, key, patched, 60 * 60 * 2);
      return patched;
    }
    return existing;
  }
  // 2h TTL is long enough to cover settlement after close + late-arriving bots.
  const drift = await fetchBtcPrior5mDrift(round);
  const beat = projectPriceToBeat(price, drift);
  return storeRoundOpenPrice(env, round, price, source, Date.now(), beat);
}

async function appendBtcTick(env, round, price, source) {
  if (!Number.isFinite(price) || price <= 0) return;
  const now = Date.now();
  const latest = { t: now, p: price, s: source || '', round: round.openAt };
  // ALWAYS keep the freshest tick in isolate memory — free, instant, and totally
  // independent of KV. Reads prefer this, so the live price the prediction market
  // streams NEVER waits on (or is bottlenecked by) KV. This is the "work with the
  // bottleneck" path: the price keeps flowing even when KV is exhausted.
  memPut('btc:latest', latest, BTC_LIVE_TTL_S);
  // Under KV pressure (breaker tripped) OR no KV, do NOT touch the KV tick ring at
  // all — the ephemeral per-round display ring is the first thing to shed. The
  // client renders live ticks from Pyth (Solana's oracle) directly regardless, so
  // dropping the KV ring costs nothing user-visible and stops it burning the
  // ~1k/day KV write budget.
  if (!env.OST_KV || tierDown('kv')) return;
  const ringKey = `btc:ticks:${round.openAt}`;
  const ring = await kvGet(env, ringKey, []);
  const last = ring.length ? ring[ring.length - 1] : null;
  // Dedupe identical prints inside 800ms — same guard the client used to apply.
  if (last && last.p === price && now - last.t < 800) return;
  ring.push({ t: now, p: price, s: source || '' });
  if (ring.length > BTC_TICK_RING_MAX) ring.splice(0, ring.length - BTC_TICK_RING_MAX);
  await kvPut(env, ringKey, ring, 60 * 60 * 1);
  // "latest tick" pointer (KV_HOT_RE-throttled) so cross-isolate reads still work.
  await kvPut(env, 'btc:latest', latest, BTC_LIVE_TTL_S);
}

// Deterministic 5-min BTC YES/NO equation. SAME inputs => SAME outputs across
// every client and bot. No Math.random, no per-client volatility window.
//   openPrice  : USD locked at the start of the round
//   livePrice  : latest USD tick
//   msLeft     : ms until round close (clamped 0 .. 5 min)
function serverComputeBtcOdds(openPrice, livePrice, msLeft, priceToBeat) {
  const FIVE = 5 * 60 * 1000;
  if (!Number.isFinite(openPrice) || !Number.isFinite(livePrice) || openPrice <= 0 || livePrice <= 0) {
    return { yes: 0.5, no: 0.5, deltaPct: 0, delta: 0, scale: 0 };
  }
  const beat = Number.isFinite(priceToBeat) && priceToBeat > 0 ? priceToBeat : openPrice;
  const left = Math.max(0, Math.min(FIVE, Number(msLeft) || 0));
  const elapsedRatio = 1 - (left / FIVE);
  const remainingRatio = left / FIVE;
  const delta = livePrice - beat;
  const deltaPct = (delta / beat) * 100;
  // Reference 5-min realised vol on BTC ~ 0.10% (tightened from 0.22 so the
  // probability actually reacts to small intra-round moves instead of
  // hugging 50/50). Sqrt-time scaling still shrinks the band as the round
  // progresses so late ticks decide harder than early ones.
  const scale = 0.15 * Math.sqrt(Math.max(remainingRatio, 0.04));
  const z = Math.max(-8, Math.min(8, deltaPct / Math.max(scale, 0.001)));
  let yes = 1 / (1 + Math.exp(-z));
  // NO confidence damping. The ramp (0.65 -> 0.97) pulled every quote toward
  // 50/50 — worst at the START of a round — which is why prices read slow and
  // disagreed with the equation. sqrt-time in `scale` already encodes time decay,
  // so the quote is now exactly the model probability. Client (fast-markets,
  // prediction-pro, prediction-modal) uses the identical form, so canonical and
  // client odds agree tick-for-tick.
  yes = Math.max(BTC_PROB_MIN, Math.min(BTC_PROB_MAX, yes));
  return { yes, no: 1 - yes, deltaPct, delta, scale };
}

function btcRoundHasHotLivePrice(round) {
  const live = Number(round?.livePrice);
  if (!Number.isFinite(live) || live <= 1000) return false;
  const source = String(round?.livePriceSource || round?.source || '');
  if (/binance/i.test(source)) return true;
  const ts = Number(round?.livePriceTs || 0);
  if (!ts || Date.now() - ts > 2500) return false;
  const open = Number(round?.priceToBeat || round?.openPrice);
  if (Number.isFinite(open) && open > 1000 && Math.abs(live - open) < 0.000001) return false;
  return true;
}

async function buildCanonicalBtcRound(env, opts) {
  const round = currentRound();
  const wantFresh = opts && opts.refresh !== false;
  // Prefer the isolate-memory tick (free, instant) over a KV read — the price
  // stream never blocks on KV. KV is only consulted when memory is cold.
  let latest = memGet('btc:latest') || await kvGet(env, 'btc:latest', null);
  const latestIsCurrentRound = latest && Number(latest.round) === round.openAt;
  const stale = !latest || !latestIsCurrentRound || (Date.now() - Number(latest.t || 0) > BTC_LIVE_REFRESH_MS);
  if (wantFresh && stale) {
    const live = await fetchBtcPrice();
    if (live) {
      latest = { t: Date.now(), p: live.price, s: live.source, round: round.openAt };
      await lockRoundOpenPrice(env, round, live.price, live.source);
      await appendBtcTick(env, round, live.price, live.source);
    }
  }
  const currentLatest = latest && Number(latest.round) === round.openAt ? latest : null;
  let stored = await kvGet(env, `round:${round.openAt}`, null);
  const roundOpen = await fetchBtcRoundOpenPrice(round);
  if (roundOpen && Number.isFinite(Number(roundOpen.price)) && Number(roundOpen.price) > 0) {
    const storedOpen = Number(stored && stored.openPrice);
    if (!Number.isFinite(storedOpen) || Math.abs(storedOpen - Number(roundOpen.price)) > 0.000001 || stored.openPriceSource !== roundOpen.source) {
      let beat = Number(stored && stored.priceToBeat);
      if (!Number.isFinite(beat) || beat <= 0) {
        const drift = await fetchBtcPrior5mDrift(round);
        beat = projectPriceToBeat(Number(roundOpen.price), drift);
      }
      stored = await storeRoundOpenPrice(env, round, Number(roundOpen.price), roundOpen.source, roundOpen.t, beat) || stored;
    }
  }
  const openPrice = (roundOpen && Number(roundOpen.price)) || Number(stored && stored.openPrice) || (currentLatest && Number(currentLatest.p)) || 0;
  // First call of a fresh round and we just got the live price — that price IS
  // the open price by definition.
  if (currentLatest && openPrice && !stored) {
    stored = await lockRoundOpenPrice(env, round, openPrice, currentLatest.s || '') || stored;
  }
  // Forward-projected price-to-beat (locked at round open). Falls back to
  // openPrice if the prior-kline fetch failed or the round was locked by an
  // older worker version with no projection field.
  const storedBeat = Number(stored && stored.priceToBeat);
  const priceToBeat = Number.isFinite(storedBeat) && storedBeat > 0 ? storedBeat : openPrice;
  const livePrice = (currentLatest && Number(currentLatest.p)) || openPrice;
  const odds = serverComputeBtcOdds(openPrice, livePrice, round.msLeft, priceToBeat);
  const openPriceSource = (roundOpen && roundOpen.source) || stored && stored.openPriceSource || '';
  const openPriceTs = (roundOpen && Number(roundOpen.t)) || stored && stored.openPriceTs || null;
  return {
    id: round.id,
    openAt: round.openAt,
    closeAt: round.closeAt,
    msLeft: round.msLeft,
    openPrice: openPrice || null,
    priceToBeat: priceToBeat || openPrice || null,
    priceToBeatSource: (stored && stored.priceToBeatSource) || (priceToBeat && priceToBeat !== openPrice ? 'projected-5m-drift' : 'open'),
    openPriceSource,
    openPriceTs,
    livePrice: livePrice || null,
    livePriceSource: currentLatest && currentLatest.s || '',
    livePriceTs: currentLatest && Number(currentLatest.t) || null,
    source: currentLatest && currentLatest.s || stored && stored.openPriceSource || '',
    yesPriceNumber: odds.yes,
    noPriceNumber: odds.no,
    deltaPct: odds.deltaPct,
    delta: odds.delta,
    scale: odds.scale,
    canonical: true
  };
}

// ── Polymarket helpers ────────────────────────────────────────────────────────

async function polyGamma(env, path, query = '') {
  const url = `${env.GAMMA_BASE}${path}${query ? '?' + query : ''}`;
  const r = await fetchWithDeadline(url, {
    headers: { accept: 'application/json', 'user-agent': 'OST-API/1.0' },
    cf: { cacheTtl: 5, cacheEverything: true }
  }, 4500);
  return r.ok ? r.json() : null;
}

async function polyClob(env, path, query = '') {
  const url = `${env.CLOB_BASE}${path}${query ? '?' + query : ''}`;
  const r = await fetchWithDeadline(url, {
    headers: { accept: 'application/json', 'user-agent': 'OST-API/1.0' },
    cf: { cacheTtl: 2, cacheEverything: true }
  }, 4000);
  return r.ok ? r.json() : null;
}

async function polyData(env, path, query = '') {
  const url = `${env.DATA_BASE}${path}${query ? '?' + query : ''}`;
  const r = await fetchWithDeadline(url, {
    headers: { accept: 'application/json', 'user-agent': 'OST-API/1.0' },
    cf: { cacheTtl: 30, cacheEverything: true }
  }, 5000);
  return r.ok ? r.json() : null;
}

async function fetchWithDeadline(url, init, timeoutMs = 4500) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetch(url, {
      ...(init || {}),
      signal: controller ? controller.signal : undefined
    });
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

// Normalise a raw Polymarket market record into our schema.
// Now supports multi-outcome markets (Trump/Harris/RFK, scalar ranges, etc.)
// instead of forcing every market into binary YES/NO.
function normaliseMarket(raw) {
  let outcomePrices = raw.outcomePrices;
  if (typeof outcomePrices === 'string') { try { outcomePrices = JSON.parse(outcomePrices); } catch (_) { outcomePrices = null; } }
  let outcomes = raw.outcomes;
  if (typeof outcomes === 'string') { try { outcomes = JSON.parse(outcomes); } catch (_) { outcomes = null; } }
  let clobTokenIds = raw.clobTokenIds;
  if (typeof clobTokenIds === 'string') { try { clobTokenIds = JSON.parse(clobTokenIds); } catch (_) {} }

  // Build a normalised outcomes[] array: each entry has label + price + tokenId.
  const outcomeList = [];
  if (Array.isArray(outcomes) && outcomes.length) {
    outcomes.forEach((label, i) => {
      const price = Number(outcomePrices && outcomePrices[i]);
      const tokenId = Array.isArray(clobTokenIds) ? String(clobTokenIds[i] || '') : '';
      outcomeList.push({
        label: String(label),
        price: Number.isFinite(price) ? Math.max(0, Math.min(1, price)) : null,
        tokenId
      });
    });
  }

  // Pick a canonical YES price for back-compat (binary path uses this).
  // For multi-outcome, the first outcome is the "primary".
  const yesPrice = Math.max(0, Math.min(1, Number(
    (outcomeList[0] && outcomeList[0].price) ?? raw.bestBid ?? raw.lastTradePrice ?? 0.5
  )));

  return {
    id:             String(raw.id),
    source:         'polymarket',
    title:          raw.question || raw.title || '',
    detail:         raw.description || '',
    slug:           raw.slug || null,
    yesPriceNumber: yesPrice,
    noPriceNumber:  outcomeList.length > 1 && Number.isFinite(outcomeList[1] && outcomeList[1].price)
                    ? outcomeList[1].price : 1 - yesPrice,
    volumeNumber:   Number(raw.volume24hr || raw.volume || 0),
    liquidityNumber:Number(raw.liquidityNum || raw.liquidity || raw.liquidityClob || 0),
    closeAtMs:      raw.endDate ? new Date(raw.endDate).getTime() : null,
    conditionId:    raw.conditionId || raw.condition_id || null,
    clobTokenIds:   Array.isArray(clobTokenIds) ? clobTokenIds.map(String) : null,
    outcomes:       outcomeList,                       // ← NEW: full outcomes list for multi-outcome markets
    isBinary:       outcomeList.length <= 2,
    primaryUrl:     raw.slug ? `https://polymarket.com/event/${encodeURIComponent(raw.slug)}` : 'https://polymarket.com/',
    bestBid:        Number(raw.bestBid ?? NaN),
    bestAsk:        Number(raw.bestAsk ?? NaN),
    lastTradePrice: Number(raw.lastTradePrice ?? NaN),
    image:          raw.image || raw.icon || null
  };
}

// ── Storage with a real backup chain ─────────────────────────────────────────
//
//   memory  ->  Cache API (edge)  ->  KV  ->  D1  ->  R2 (if bound)
//
// WHY NOT "more KV namespaces": Cloudflare KV limits (~1k writes/day free) are
// PER ACCOUNT, not per namespace. A second/third KV would run out at the exact
// same instant as the first, so it is not a backup at all. The tiers below are
// DIFFERENT products, each with its own separate quota — that is what actually
// keeps the app alive when one runs dry.
//
// Reads try each tier in order and BACKFILL the faster tiers on a hit.
// Writes go to every healthy tier, so no single store holds the only copy.
// A circuit breaker trips a tier that is erroring/exhausted so we stop hammering
// it (and stop burning quota on calls that will fail) until it is retried.

const MEM = new Map();                       // isolate-local, fastest, free
const MEM_MAX = 500;
const BREAKER = Object.create(null);          // tier -> retry-after timestamp
const BREAK_MS = 60_000;
let D1_TROUBLE_AT = 0;                               // last time this isolate tripped the D1 breaker

function tierDown(tier) { return (BREAKER[tier] || 0) > Date.now(); }
function tripTier(tier) { BREAKER[tier] = Date.now() + BREAK_MS; if (tier === 'd1') D1_TROUBLE_AT = Date.now(); }
function healTier(tier) { BREAKER[tier] = 0; }

function memGet(key) {
  const e = MEM.get(key);
  if (!e) return undefined;
  if (e.exp && Date.now() > e.exp) { MEM.delete(key); return undefined; }
  return e.v;
}
// MK-RECORD-SERVER: an isolate's memory copy is never unbounded. kvPut used to
// store it with NO expiry when the key had no KV TTL, so that isolate served
// (and built its next read-modify-write on) its own old version for as long as
// it lived. Every memory copy now expires within MEM_TTL_MAX_S, whatever the
// key's durable TTL; per-wallet record buckets skip this tier entirely.
const MEM_TTL_MAX_S = 60;
function memPut(key, value, ttlS) {
  if (MEM.size >= MEM_MAX) MEM.delete(MEM.keys().next().value);   // simple LRU-ish
  const ttl = Number(ttlS) > 0 ? Math.min(Number(ttlS), MEM_TTL_MAX_S) : MEM_TTL_MAX_S;
  MEM.set(key, { v: value, exp: Date.now() + ttl * 1000 });
}

const CACHE_ORIGIN = 'https://ost-store.internal/';
function cacheReq(key) { return new Request(CACHE_ORIGIN + encodeURIComponent(key)); }

async function cacheGet(key) {
  if (tierDown('cache')) return undefined;
  try {
    const r = await caches.default.match(cacheReq(key));
    if (!r) return undefined;
    return await r.json();
  } catch (_) { tripTier('cache'); return undefined; }
}
async function cachePut(key, value, ttlS) {
  if (tierDown('cache')) return false;
  try {
    await caches.default.put(cacheReq(key), new Response(JSON.stringify(value), {
      headers: { 'content-type': 'application/json', 'cache-control': 'max-age=' + (ttlS && ttlS > 0 ? ttlS : 300) }
    }));
    return true;
  } catch (_) { tripTier('cache'); return false; }
}

// The D1 backup writes into a `kv` table — but nothing ever created it (no
// migration, no CREATE). So the moment KV hit its daily quota and the store fell
// through to D1, every query threw "no such table: kv", D1 tripped too, and the
// app was left with only ephemeral memory/cache. That is exactly why trades and
// rounds stopped persisting on a heavy day.
//
// Create it lazily and idempotently, once per isolate. This makes D1 a genuine
// backup with NO manual migration step — it self-heals on first use.
let D1_READY = false;
async function d1Ensure(env) {
  if (D1_READY || !env.DB) return D1_READY;
  try {
    await env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER, updated_at INTEGER)'
    ).run();
    D1_READY = true;
  } catch (_) { /* leave false; the caller trips the tier and D1/R2 or cache carry on */ }
  return D1_READY;
}

async function d1Get(env, key) {
  if (!env.DB || tierDown('d1')) return undefined;
  try {
    if (!(await d1Ensure(env))) throw new Error('d1 schema unavailable');
    const row = await env.DB.prepare('SELECT v, exp FROM kv WHERE k = ?').bind(key).first();
    if (!row) { healTier('d1'); return undefined; }   // a working empty read still proves D1 is up
    if (row.exp && Date.now() > Number(row.exp)) return undefined;
    healTier('d1');
    return JSON.parse(row.v);
  } catch (_) { tripTier('d1'); return undefined; }
}
async function d1Put(env, key, value, ttlS) {
  if (!env.DB || tierDown('d1')) return false;
  try {
    if (!(await d1Ensure(env))) throw new Error('d1 schema unavailable');
    const exp = ttlS && ttlS > 0 ? Date.now() + ttlS * 1000 : null;
    await env.DB.prepare(
      'INSERT INTO kv (k, v, exp, updated_at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp, updated_at = excluded.updated_at'
    ).bind(key, JSON.stringify(value), exp, Date.now()).run();
    healTier('d1');
    return true;
  } catch (_) { tripTier('d1'); return false; }
}

async function r2Get(env, key) {
  if (!env.BACKUP_R2 || tierDown('r2')) return undefined;
  try {
    const o = await env.BACKUP_R2.get('kv/' + key);
    if (!o) return undefined;
    healTier('r2');
    return await o.json();
  } catch (_) { tripTier('r2'); return undefined; }
}
async function r2Put(env, key, value) {
  if (!env.BACKUP_R2 || tierDown('r2')) return false;
  try {
    await env.BACKUP_R2.put('kv/' + key, JSON.stringify(value), { httpMetadata: { contentType: 'application/json' } });
    healTier('r2');
    return true;
  } catch (_) { tripTier('r2'); return false; }
}

async function kvNativeGet(env, key) {
  if (!env.OST_KV || tierDown('kv')) return undefined;
  try {
    const v = await env.OST_KV.get(key, { type: 'json' });
    healTier('kv');
    return v ?? undefined;
  } catch (_) { tripTier('kv'); return undefined; }   // quota exhausted / erroring -> stop hammering
}
async function kvNativePut(env, key, value, ttlS) {
  if (!env.OST_KV || tierDown('kv')) return false;
  try {
    const opts = ttlS && ttlS > 0 ? { expirationTtl: ttlS } : undefined;
    await env.OST_KV.put(key, JSON.stringify(value), opts);
    healTier('kv');
    return true;
  } catch (_) { tripTier('kv'); return false; }       // KV is out -> D1/R2 carry the write
}

// Same signatures as before, so every existing call site gets failover for free.
async function kvGet(env, key, fallback = null) {
  // Per-wallet record buckets never come from a memory or edge copy.
  if (isRecordBucketKey(key)) return recordBucketGet(env, key, fallback);
  const m = memGet(key);
  if (m !== undefined) return m;

  const c = await cacheGet(key);
  if (c !== undefined) { memPut(key, c, 60); return c; }

  const k = await kvNativeGet(env, key);
  if (k !== undefined) { memPut(key, k, 60); await cachePut(key, k, 300); return k; }

  const d = await d1Get(env, key);
  if (d !== undefined) { memPut(key, d, 60); await cachePut(key, d, 300); return d; }

  const r = await r2Get(env, key);
  if (r !== undefined) { memPut(key, r, 60); await cachePut(key, r, 300); return r; }

  return fallback;
}

// Per-key KV-write throttle for HOT, EPHEMERAL keys only. Cloudflare KV free tier
// is ~1,000 writes/DAY, and the live price/tick keys (btc:latest, the per-round
// tick ring, launchpad tick rings, the OST price counters) are rewritten every
// few seconds — they alone burn the whole daily budget. We write those to KV at
// most once per window; D1 still gets EVERY write and memory+cache keep reads
// fresh, so nothing is lost.
//
// Scoped ON PURPOSE to reconstructable price data. Durable/position/round keys
// are NEVER throttled — kvGet reads KV before D1, so throttling a durable key
// could let a stale KV copy shadow a fresh D1 write on a cross-colo read. Live
// prices don't care about 25s of staleness (they recompute); a position does.
const KV_LAST_WRITE = new Map();
const KV_MIN_GAP_MS = 25_000;
const KV_HOT_RE = /^(btc:latest$|btc:ticks:|launchpad:ticks:|ost:counters$|ost:history$)/;
// True when `key` is a hot, reconstructable price key that has ALREADY been
// persisted within the throttle window — in which case we skip the durable
// tiers (memory + cache already hold the fresh value). Non-hot keys are never
// throttled. Live prices don't care about ≤25s of staleness; a position would,
// which is why only price/tick keys match KV_HOT_RE.
function hotThrottled(key) {
  if (!KV_HOT_RE.test(key)) return false;
  const last = KV_LAST_WRITE.get(key) || 0;
  if (Date.now() - last < KV_MIN_GAP_MS) return true;      // within window → skip durable write
  if (KV_LAST_WRITE.size > 2000) KV_LAST_WRITE.delete(KV_LAST_WRITE.keys().next().value);
  KV_LAST_WRITE.set(key, Date.now());
  return false;                                            // persist this one
}

async function kvPut(env, key, value, expirationTtl = null) {
  // A per-wallet record bucket is only ever written through its revisioned path
  // (every call site uses recordBucketUpdate; this is the safety net).
  if (isRecordBucketKey(key)) return !!(await recordBucketUpdate(env, key, () => ({ value }))).stored;
  const ttlS = Number.isFinite(Number(expirationTtl)) && Number(expirationTtl) > 0 ? Number(expirationTtl) : null;
  memPut(key, value, ttlS);
  await cachePut(key, value, ttlS);
  // A hot price key already persisted this window: memory + cache have the fresh
  // value, so skip the durable tiers and protect BOTH the KV and D1 daily quotas.
  // This is the change that keeps the app on its fast path all day instead of
  // burning the whole KV budget on live ticks before noon.
  if (hotThrottled(key)) return true;
  // Otherwise write every healthy durable tier — no single store is the only
  // copy, and if KV is exhausted the data still lands in D1 (and R2 when bound).
  const [kv, d1, r2] = await Promise.all([
    kvNativePut(env, key, value, ttlS),
    d1Put(env, key, value, ttlS),
    r2Put(env, key, value)
  ]);
  return kv || d1 || r2;
}

// ── Per-wallet record buckets: ONE source of truth (MK-RECORD-SERVER, SRV-A1) ─
//
// positions:<wallet> and wallet:events:<wallet> are read-modify-written by
// several isolates (POST /positions, POST /wallet/events, the FaucetGate, the
// stock / launchpad writers, the bot API). Through the tiers above that LOST
// data: an isolate kept its own memory copy (no expiry) and a 300 s edge copy,
// served it, built its next write on it, and that write erased what other
// isolates had stored — in KV and D1 alike. Sold tickets read 'open' again and
// activity rows vanished for good.
//
// These keys never touch the memory or Cache API tiers. D1 (one primary,
// strongly consistent) is the source of truth, and every write is a
// compare-and-swap on the row's revision (updated_at), re-run on a conflict, so
// two writers can never overwrite each other. KV keeps a backup copy with the
// same revision in its metadata: a write made while D1 was unreachable (KV
// only) carries a newer revision, so the next D1 write starts from it instead
// of dropping it. Values stay plain arrays (unchanged format for any reader).
// The per-wallet payout audit log and stock-order list have the same
// read-modify-write shape, so they get the same guarantee; the global feeds
// (positions:recent, payouts:tail, stocks:orders:recent) stay on the tiers.
const RECORD_BUCKET_RE = /^(?:positions:(?!recent$)|wallet:events:|payouts:(?!tail$)|stocks:orders:(?!recent$))/;
function isRecordBucketKey(key) { return RECORD_BUCKET_RE.test(String(key == null ? '' : key)); }
const RECORD_BUCKET_ATTEMPTS = 8;

// A record bucket does not give up on D1 after ONE error. That used to trip
// the isolate-wide breaker, and for the next 60 s every record write in the
// isolate went to KV only — where no read looked for it once D1 was back. A
// call is retried (3 tries when D1 looks healthy; 1 when the breaker is
// already tripped, so a real outage is not hammered) before the KV fallback.
// → { ok: true, v } | { ok: false }
async function d1RecordCall(env, fn) {
  if (!env.DB) return { ok: false };
  const tries = tierDown('d1') ? 1 : 3;
  for (let i = 0; i < tries; i++) {
    try {
      if (!(await d1Ensure(env))) throw new Error('d1 schema unavailable');
      const v = await fn();
      healTier('d1');
      return { ok: true, v };
    } catch (_) {
      if (i < tries - 1) await new Promise(resolve => setTimeout(resolve, 40 * (i + 1) + Math.floor(Math.random() * 40)));
    }
  }
  tripTier('d1');
  return { ok: false };
}

// undefined = D1 unavailable · null = no row · { v, rev } (v undefined if expired/unreadable)
async function d1Row(env, key) {
  const r = await d1RecordCall(env, () => env.DB.prepare('SELECT v, exp, updated_at FROM kv WHERE k = ?').bind(key).first());
  if (!r.ok) return undefined;
  const row = r.v;
  if (!row) return null;
  let v;
  if (!(row.exp && Date.now() > Number(row.exp))) { try { v = JSON.parse(row.v); } catch (_) { v = undefined; } }
  return { v, rev: Number(row.updated_at) || 0 };
}

// true = swapped · false = another writer got there first (or a retried call
// whose first try already applied — the caller re-reads and re-runs its pure
// mutation, so nothing is lost or doubled) · undefined = D1 unavailable
async function d1Swap(env, key, value, expectRev, nextRev) {
  const text = JSON.stringify(value);
  const r = await d1RecordCall(env, () => (expectRev == null
    ? env.DB.prepare('INSERT INTO kv (k, v, exp, updated_at) VALUES (?, ?, NULL, ?) ON CONFLICT(k) DO NOTHING').bind(key, text, nextRev).run()
    : env.DB.prepare('UPDATE kv SET v = ?, exp = NULL, updated_at = ? WHERE k = ? AND IFNULL(updated_at, 0) = ?').bind(text, nextRev, key, expectRev).run()));
  if (!r.ok) return undefined;
  return Number(r.v && r.v.meta && r.v.meta.changes) === 1;
}

// undefined = KV unavailable · null = no value · { v, rev } (rev 0 = written before revisions)
async function kvNativeGetRev(env, key) {
  if (!env.OST_KV || tierDown('kv')) return undefined;
  try {
    let value = null, rev = 0;
    if (typeof env.OST_KV.getWithMetadata === 'function') {
      const r = await env.OST_KV.getWithMetadata(key, { type: 'json' });
      value = r ? r.value : null;
      rev = Number(r && r.metadata && r.metadata.rev) || 0;
    } else {
      value = await env.OST_KV.get(key, { type: 'json' });
    }
    healTier('kv');
    return value == null ? null : { v: value, rev };
  } catch (_) { tripTier('kv'); return undefined; }
}
async function kvNativePutRev(env, key, value, rev) {
  if (!env.OST_KV || tierDown('kv')) return false;
  try {
    await env.OST_KV.put(key, JSON.stringify(value), { metadata: { rev } });
    healTier('kv');
    return true;
  } catch (_) { tripTier('kv'); return false; }
}

// Union of two copies of one record bucket (newest first). A record present in
// both keeps its winning version (recordVersionWins); records only one copy
// has are kept. Two records are ONE record by the rules the write path uses:
//  · wallet events: sameWalletEvent — same (kind, signature); same id when
//    unsigned; same (kind, id) when one is the unsigned first post of the other
//    (POST /wallet/events' mergeWalletEvent);
//  · tickets / stock orders / payout rows: same id OR same signature
//    (POST /positions' findPrior + mergeNewest).
// So the FaucetGate's legacy copy of a claim (id = reservation id, sig = the
// payout signature) and the client's copy (id = sig) are one record, as they
// always were inside one bucket.
function isWalletEventsKey(key) { return String(key == null ? '' : key).indexOf('wallet:events:') === 0; }
function recordIdentityKeys(x, isEvent) {
  if (!x || typeof x !== 'object') return [];
  const keys = [];
  if (isEvent) {
    const idn = walletEventIdentity(x);
    if (idn) keys.push('ev:' + idn);
    if (x.id) keys.push('kid:' + String(x.kind || '') + '|' + String(x.id));
  } else {
    if (x.id) keys.push('id:' + String(x.id));
    const sig = x.signature || x.sig;
    if (sig) keys.push('sg:' + String(sig));
  }
  if (!keys.length) { try { keys.push('raw:' + JSON.stringify(x)); } catch (_) { /* unidentifiable: kept as is */ } }
  return keys;
}
function sameRecord(a, b, isEvent) {
  if (isEvent) return sameWalletEvent(a, b);
  const sa = a.signature || a.sig, sb = b.signature || b.sig;
  return !!((a.id && a.id === b.id) || (sa && sa === sb));
}
// Index: identity key -> position of the first record indexed under it.
function indexRecordAt(index, x, i, isEvent) { for (const k of recordIdentityKeys(x, isEvent)) if (!index.has(k)) index.set(k, i); }
function findRecord(index, list, x, isEvent) {
  for (const key of recordIdentityKeys(x, isEvent)) {
    const i = index.get(key);
    if (i === undefined) continue;
    if (key.indexOf('raw:') === 0 || sameRecord(x, list[i], isEvent)) return i;
  }
  return -1;
}
function recordBucketAt(x) {
  if (!x || typeof x !== 'object') return 0;
  return Math.max(Number(x.syncedAt) || 0, Number(x.cashoutAt) || 0, Number(x.resolvedAt) || 0, Number(x.ts) || 0, Number(x.createdAt) || 0);
}
// Should version `a` of one record replace version `b`? Status first: a ticket
// never re-opens, so a closed version (sold / cashed out / settled / won /
// lost) beats an open one WHATEVER their timestamps — a stale legacy KV copy
// of an open ticket must never re-open the one D1 shows as sold (and a sale
// the pre-revision store wrote to KV only is never lost to a newer open copy).
// Then a paid version (cash-out signature) beats an unpaid one — the amount
// actually paid is kept, as POST /positions keeps it. Then the more recent one.
function recordVersionWins(a, b) {
  const ca = positionIsClosed(a), cb = positionIsClosed(b);
  if (ca !== cb) return ca;
  const pa = !!(a && a.cashoutSig), pb = !!(b && b.cashoutSig);
  if (pa !== pb) return pa;
  return recordBucketAt(a) > recordBucketAt(b);
}
// A FaucetGate row written under its reservation id, keyed by its signature
// (one row per claim on every device — SRV-A1); the reservation id is kept.
function gateRekey(e) {
  const sig = e && (e.sig || e.signature);
  if (!e || e.source !== 'faucet-gate' || !sig || e.id === sig) return e;
  return Object.assign({}, e, { id: sig, reservationId: e.reservationId || e.id });
}
// Does wallet-event version `x` carry a field the current version lacks?
function addsFields(x, cur) {
  for (const k of Object.keys(x)) {
    const v = x[k];
    if (v === undefined || v === null || v === '') continue;
    const c = cur[k];
    if (c === undefined || c === null || c === '') return true;
  }
  return false;
}
// The most records one bucket keeps (its writers' own caps: wallet events 300;
// tickets 100 via POST /positions and 200 via the bot API; payouts and stock
// orders 200).
function recordBucketCap(key) { return isWalletEventsKey(key) ? 300 : 200; }
const WALLET_EVENTS_SERVE_MAX = 300;   // GET /wallet/events/:wallet serves at most this many (newest first)
// `primary` is the copy that wins ties (D1, the source of truth).
function unionRecordBuckets(primary, secondary, key) {
  if (!Array.isArray(primary) || !Array.isArray(secondary)) return Array.isArray(primary) ? primary : secondary;
  const isEvent = isWalletEventsKey(key);
  const out = primary.filter(x => x && typeof x === 'object');
  const index = new Map();
  out.forEach((x, i) => indexRecordAt(index, x, i, isEvent));
  for (const x of secondary) {
    if (!x || typeof x !== 'object') continue;
    const i = findRecord(index, out, x, isEvent);
    if (i < 0) { indexRecordAt(index, x, out.length, isEvent); out.push(x); continue; }
    const cur = out[i];
    const win = recordVersionWins(x, cur);
    // A wallet event keeps every field either copy had (what mergeWalletEvent
    // does on a re-post: the gate's label next to the client's balances); a
    // ticket is one version — the winning one. A legacy FaucetGate row is
    // keyed by its reservation id (today's gate keys claims by signature, as
    // the client does): re-keyed first, as publicWalletEvents serves it, so the
    // merged row keeps the reservation id instead of losing it to the other
    // copy's id.
    out[i] = isEvent ? Object.assign({}, definedFields(gateRekey(win ? cur : x)), definedFields(gateRekey(win ? x : cur))) : (win ? x : cur);
    if (out[i] !== cur) indexRecordAt(index, out[i], i, isEvent);
  }
  // Capped at the bucket's own cap (never shorter than either copy), oldest
  // records dropped first. Capping at the longer copy's LENGTH lost records:
  // D1 [b, a] + a KV-only [c, a] is [c, b, a], not [c, b].
  return out
    .map((x, i) => ({ x, i, at: recordBucketAt(x) }))
    .sort((a, b) => (b.at - a.at) || (a.i - b.i))
    .map(e => e.x)
    .slice(0, Math.max(recordBucketCap(key), primary.length, secondary.length));
}

// Does the KV copy hold a record the D1 copy lacks, a winning version of one,
// or (wallet events) a field of one the D1 copy lacks?
function kvAddsRecords(kvList, d1List, key) {
  if (!Array.isArray(kvList) || !Array.isArray(d1List)) return false;
  const isEvent = isWalletEventsKey(key);
  const list = d1List.filter(x => x && typeof x === 'object');
  const index = new Map();
  list.forEach((x, i) => indexRecordAt(index, x, i, isEvent));
  for (const x of kvList) {
    if (!x || typeof x !== 'object') continue;
    const i = findRecord(index, list, x, isEvent);
    if (i < 0 || recordVersionWins(x, list[i]) || (isEvent && addsFields(x, list[i]))) return true;
  }
  return false;
}
// D1 is the source of truth, but the KV copy wins records back when it may
// hold writes D1 never got:
//  · its revision is NEWER than D1's — written while D1 was unreachable;
//  · it has NO revision — written by the pre-revision store (every deploy
//    before this one), whose kvPut skipped D1 whenever that isolate's D1
//    breaker was tripped, and whose reads served KV first, so that copy is
//    what users saw — possibly newer than the D1 row.
// A KV copy at the same or an older revision is just the backup of a D1 write.
// → { value, adds }
function mergeKvIntoBucket(d1Value, d1Rev, k, key) {
  if (!k || k.v == null || !Array.isArray(k.v) || !Array.isArray(d1Value)) return { value: d1Value, adds: false };
  if (k.rev > 0 && k.rev <= d1Rev) return { value: d1Value, adds: false };
  if (!kvAddsRecords(k.v, d1Value, key)) return { value: d1Value, adds: false };
  const value = unionRecordBuckets(d1Value, k.v, key);
  // KV records the cap drops again (older than everything a full D1 bucket
  // keeps) add nothing: no heal write for them, on this read or any later one.
  if (!kvAddsRecords(value, d1Value, key)) return { value: d1Value, adds: false };
  return { value, adds: true };
}

// This isolate checked the KV copy of `key` against D1 revision `rev` at `at`.
// A read re-checks KV when D1's revision moved, on the first read of a bucket
// in this isolate (a pre-revision copy is merged then), and otherwise at most
// once a minute while D1 has had trouble in the last 15 minutes in this
// isolate (a KV-only write shows up within about a minute of D1 coming back,
// not only after the next write) — every 10 minutes when D1 has been healthy
// (another isolate's outage write still shows up; KV reads stay well inside
// the free plan's daily read quota on buckets that are polled every few s).
const RECORD_KV_CHECKED = new Map();
const RECORD_KV_RECHECK_MS = 60_000;
const RECORD_KV_RECHECK_CALM_MS = 10 * 60_000;
const D1_TROUBLE_WINDOW_MS = 15 * 60_000;
function kvCheckFresh(key, rev) {
  const m = RECORD_KV_CHECKED.get(key);
  const every = Date.now() - D1_TROUBLE_AT < D1_TROUBLE_WINDOW_MS ? RECORD_KV_RECHECK_MS : RECORD_KV_RECHECK_CALM_MS;
  return !!(m && m.rev === rev && Date.now() - m.at < every);
}
function kvCheckMark(key, rev) {
  RECORD_KV_CHECKED.delete(key);
  if (RECORD_KV_CHECKED.size >= 2000) RECORD_KV_CHECKED.delete(RECORD_KV_CHECKED.keys().next().value);
  RECORD_KV_CHECKED.set(key, { rev, at: Date.now() });
}

async function recordBucketGet(env, key, fallback = []) {
  const row = await d1Row(env, key);
  if (row && row.v !== undefined && row.v !== null) {
    if (kvCheckFresh(key, row.rev)) return row.v;
    const k = await kvNativeGetRev(env, key);
    const m = mergeKvIntoBucket(row.v, row.rev, k, key);
    if (!m.adds) { if (k !== undefined) kvCheckMark(key, row.rev); return row.v; }
    // KV holds records D1 lacks (a write made while D1 was unreachable, or the
    // pre-revision store's copy): persist the union to D1 FIRST (compare-and-
    // swap, so it can never erase a concurrent write), mirror it to KV at the
    // new revision, then serve what was stored.
    const healed = await recordBucketUpdate(env, key, bucket => ({ value: bucket }), fallback).catch(() => null);
    // At most one heal per bucket per re-check window in this isolate, even
    // when the KV backup cannot be rewritten (e.g. KV quota): a GET is not a
    // write loop.
    if (healed && healed.stored && healed.rev) kvCheckMark(key, healed.rev);
    return healed && healed.stored && Array.isArray(healed.value) ? healed.value : m.value;
  }
  // No readable D1 copy: the durable backups — never a memory copy. KV, then
  // R2, then (last resort) an edge copy the pre-revision store may have left
  // in this colo's cache for up to 300 s (it wrote buckets there; this store
  // never does, so after that nothing is ever read from the cache).
  const k = await kvNativeGetRev(env, key);
  let backup = k && k.v != null ? k.v : undefined;
  if (backup === undefined) { const r = await r2Get(env, key); if (r !== undefined && r !== null) backup = r; }
  if (backup === undefined) { const c = await cacheGet(key); if (c !== undefined && c !== null) backup = c; }
  if (backup === undefined) return fallback;
  // D1 is reachable but holds no row — a bucket the pre-revision store wrote
  // to KV only while that isolate's D1 breaker was tripped (KV holds the ONLY
  // copy), or an expired row. Adopt the backup into D1 on this first read: a
  // compare-and-swap insert (a concurrent first write is neither overwritten
  // nor dropped — the update merges both), mirrored to KV at the new
  // revision, and serve what was stored. When it cannot be stored, the backup
  // is served and the next attempt waits for the re-check window (no loop).
  if (row === undefined || !Array.isArray(backup) || kvCheckFresh(key, 0)) return backup;
  const healed = await recordBucketUpdate(env, key, bucket => ({ value: bucket }), fallback).catch(() => null);
  kvCheckMark(key, healed && healed.stored && healed.rev && !healed.degraded ? healed.rev : 0);
  return healed && healed.stored && Array.isArray(healed.value) ? healed.value : backup;
}

// mutate(bucket) returns { value, ...extra } to write `value`, or
// { write: false, ...extra } to leave the bucket as it is. It can run more than
// once (a lost compare-and-swap re-runs it on the fresh bucket), so it must be
// pure: it gets its own copy and returns the new value. Resolves to
// { stored, rev, ...extra }; { stored: false, busy: true } after repeated
// conflicts (the caller answers 503, retryable — nothing half-written).
// Same-key writes inside ONE isolate take turns (a burst from one device never
// races itself); across isolates the compare-and-swap decides. Each writer does
// its own I/O in its own request — only a plain promise is shared — and a
// writer never waits more than RECORD_BUCKET_LOCK_WAIT_MS for the one before it
// (correctness never depends on the lock, only contention does).
const RECORD_BUCKET_LOCKS = new Map();
const RECORD_BUCKET_LOCK_WAIT_MS = 4000;
async function recordBucketUpdate(env, key, mutate, fallback = []) {
  const prev = RECORD_BUCKET_LOCKS.get(key) || Promise.resolve();
  let release;
  const mine = new Promise(resolve => { release = resolve; });
  const tail = prev.then(() => mine);
  RECORD_BUCKET_LOCKS.set(key, tail);
  try {
    let timer;
    await Promise.race([prev, new Promise(resolve => { timer = setTimeout(resolve, RECORD_BUCKET_LOCK_WAIT_MS); })]);
    clearTimeout(timer);
    return await recordBucketUpdateOnce(env, key, mutate, fallback);
  } finally {
    release();
    if (RECORD_BUCKET_LOCKS.get(key) === tail) RECORD_BUCKET_LOCKS.delete(key);
  }
}
async function recordBucketUpdateOnce(env, key, mutate, fallback) {
  const run = (base) => mutate(clonePlain(base === undefined || base === null ? fallback : base)) || { write: false };
  let contended = false;
  for (let attempt = 0; attempt < RECORD_BUCKET_ATTEMPTS; attempt++) {
    const row = await d1Row(env, key);
    if (row === undefined) { contended = false; break; }            // D1 unreachable → KV path below
    const k = await kvNativeGetRev(env, key);
    const rowRev = row ? row.rev : 0;
    const kvRev = k ? k.rev : 0;
    let base = row ? row.v : undefined;
    // A KV copy that may hold writes D1 never got (newer revision: written
    // while D1 was unreachable; no revision: the pre-revision store) is merged
    // in record by record — D1 may also hold records that copy missed (KV
    // writes can fail, e.g. on quota), so it is never swapped in wholesale.
    if (k && k.v != null && (base === undefined || base === null)) base = k.v;
    else if (k && k.v != null) base = mergeKvIntoBucket(base, rowRev, k, key).value;
    if (base === undefined || base === null) { const r = await r2Get(env, key); if (r !== undefined && r !== null) base = r; }
    if (base === undefined || base === null) { const c = await cacheGet(key); if (c !== undefined && c !== null) base = c; }   // pre-revision edge copy (≤ 300 s)
    const out = run(base);
    if (out.write === false) return Object.assign({ stored: false }, out);
    const rev = Math.max(Date.now(), rowRev + 1, kvRev + 1);
    const swapped = await d1Swap(env, key, out.value, row ? row.rev : null, rev);
    if (swapped === undefined) { contended = false; break; }
    if (swapped === false) {
      // Another isolate wrote first: back off (exponential, jittered) and
      // re-run the mutation on the bucket it left.
      contended = true;
      const cap = Math.min(400, 20 * Math.pow(2, attempt));
      await new Promise(resolve => setTimeout(resolve, Math.floor(cap / 2 + Math.random() * cap)));
      continue;
    }
    const [kvSaved] = await Promise.all([kvNativePutRev(env, key, out.value, rev), r2Put(env, key, out.value)]);
    if (kvSaved) kvCheckMark(key, rev);   // KV now holds this same revision
    MEM.delete(key);
    return Object.assign({ stored: true, rev }, out);
  }
  if (contended) return { stored: false, busy: true };
  // D1 unavailable: read-modify-write the durable KV copy directly (never a
  // cached one). Its revision lets the next D1 write pick this change up.
  const k = await kvNativeGetRev(env, key);
  let base = k && k.v != null ? k.v : undefined;
  if (base === undefined) { const r = await r2Get(env, key); if (r !== undefined && r !== null) base = r; }
  if (base === undefined) { const c = await cacheGet(key); if (c !== undefined && c !== null) base = c; }   // pre-revision edge copy (≤ 300 s)
  const out = run(base);
  if (out.write === false) return Object.assign({ stored: false }, out);
  const rev = Math.max(Date.now(), (k ? k.rev : 0) + 1);
  const [kv, r2] = await Promise.all([kvNativePutRev(env, key, out.value, rev), r2Put(env, key, out.value)]);
  MEM.delete(key);
  return Object.assign({ stored: !!(kv || r2), rev, degraded: true }, out);
}

// One wallet-activity event = one (kind, signature) pair; an event without a
// signature is identified by its id. So the FaucetGate's and the client's copy
// of the same claim are ONE event (SRV-A1), while a loss-making sell's
// 'prediction-sell' and 'vault-retained-loss' — two facts that share one
// payout signature (and, from today's client, one id) — stay two events.
function walletEventIdentity(e) {
  if (!e || typeof e !== 'object') return '';
  const sig = String(e.sig || e.signature || '');
  if (sig) return 'sig:' + String(e.kind || '') + '|' + sig;
  return e.id ? 'id:' + String(e.id) : '';
}
function sameWalletEvent(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ia = walletEventIdentity(a);
  if (ia && ia === walletEventIdentity(b)) return true;
  // The same event re-posted once its signature became known (same id + kind).
  const aSig = a.sig || a.signature, bSig = b.sig || b.signature;
  return !!(a.id && a.id === b.id && String(a.kind || '') === String(b.kind || '') && (!aSig || !bSig));
}
function definedFields(obj) {
  const out = {};
  for (const k of Object.keys(obj || {})) {
    const v = obj[k];
    if (v === undefined || v === null || v === '') continue;
    out[k] = v;
  }
  return out;
}
// A balance going up with no transaction signature is a guess, not activity:
// the client's balance-diff detector logged rounding noise and its own claims /
// conversions as 'recv-ost' / 'recv-sol' (SRV-A1 b, MK-PHANTOM-RECV), and the
// realtime echo of each one refreshed every wallet module (MK-NET3).
function isUnsignedReceive(e) {
  return !!(e && /^recv-/i.test(String(e.kind || '')) && !(e.sig || e.signature));
}
// Newest first, one row per event; a re-post fills gaps but never blanks a field.
function mergeWalletEvent(bucket, record, limit = 300) {
  const current = Array.isArray(bucket) ? bucket : [];
  const same = current.filter(item => sameWalletEvent(item, record));
  const rest = current.filter(item => !sameWalletEvent(item, record));
  const merged = Object.assign({}, ...same.slice().reverse().map(definedFields), definedFields(record));
  rest.unshift(merged);
  return rest.slice(0, limit);
}
// What GET /wallet/events serves: no unsigned receives, faucet claims under
// their signature (they used to be keyed by the reservation id, so a device
// held the same claim twice), and one row per event.
// O(n): runs on every GET of a bucket of up to 300 rows. The first version
// compared every row with every earlier row (findIndex + sameWalletEvent, which
// rebuilt two 88-character identity strings per comparison): ~45k comparisons
// and 4–20 ms of CPU per GET on a full bucket, against a 10 ms request budget.
// The same three sameWalletEvent rules, as lookups:
//   (kind, sig)            both signed, same kind + signature
//   id                     both unsigned, same id
//   (kind, id)             same id + kind, at least one of them unsigned
// The earliest matching row absorbs the new one (as findIndex did).
function publicWalletEvents(events) {
  const out = [];
  const bySig = new Map();        // kind|sig -> index of a signed row
  const byUnsignedId = new Map(); // id -> index of an unsigned row
  const byKindId = new Map();     // kind|id -> { any, unsigned } indexes
  const setMin = (map, key, i) => { const cur = map.get(key); if (cur === undefined || i < cur) map.set(key, i); };
  const register = (row, i) => {
    const kind = String(row.kind || '');
    const sig = String(row.sig || row.signature || '');
    const id = row.id ? String(row.id) : '';
    if (sig) setMin(bySig, kind + '|' + sig, i);
    else if (id) setMin(byUnsignedId, id, i);
    if (id) {
      const k = kind + '|' + id;
      const cur = byKindId.get(k) || { any: Infinity, unsigned: Infinity };
      cur.any = Math.min(cur.any, i);
      if (!sig) cur.unsigned = Math.min(cur.unsigned, i);
      byKindId.set(k, cur);
    }
  };
  for (const raw of Array.isArray(events) ? events : []) {
    if (!raw || typeof raw !== 'object' || !raw.kind || isUnsignedReceive(raw)) continue;
    let e = raw;
    if (e.source === 'faucet-gate' && e.sig && e.id !== e.sig) e = Object.assign({}, e, { id: e.sig, reservationId: e.reservationId || e.id });
    const kind = String(e.kind || '');
    const sig = String(e.sig || e.signature || '');
    const id = e.id ? String(e.id) : '';
    let dup = Infinity;
    if (sig) { const i = bySig.get(kind + '|' + sig); if (i !== undefined) dup = Math.min(dup, i); }
    else if (id) { const i = byUnsignedId.get(id); if (i !== undefined) dup = Math.min(dup, i); }
    if (id) {
      const m = byKindId.get(kind + '|' + id);
      if (m) dup = Math.min(dup, sig ? m.unsigned : m.any);
    }
    if (dup !== Infinity) {
      const wasSigned = !!(out[dup].sig || out[dup].signature);
      out[dup] = Object.assign({}, definedFields(e), definedFields(out[dup]));
      // A row that just gained its signature is no longer an unsigned row
      // (rules 2/3 stop matching it as one). At most one unsigned row per id
      // exists — unsigned rows with the same id always merge — so the entry
      // to drop is the one pointing at this row.
      if (!wasSigned && (out[dup].sig || out[dup].signature) && out[dup].id) {
        const id0 = String(out[dup].id);
        if (byUnsignedId.get(id0) === dup) byUnsignedId.delete(id0);
        const m0 = byKindId.get(String(out[dup].kind || '') + '|' + id0);
        if (m0 && m0.unsigned === dup) m0.unsigned = Infinity;
      }
      register(out[dup], dup);   // a merged row may have gained a signature or an id
      continue;
    }
    register(e, out.length);
    out.push(e);
  }
  return out;
}

function storeHealth(env) {
  const now = Date.now();
  const tier = (name, bound) => ({
    bound: !!bound,
    healthy: !!bound && !tierDown(name),
    retryInMs: Math.max(0, (BREAKER[name] || 0) - now)
  });
  return {
    memory: { bound: true, healthy: true, entries: MEM.size },
    cache: tier('cache', true),
    kv: tier('kv', env.OST_KV),
    d1: tier('d1', env.DB),
    r2: tier('r2', env.BACKUP_R2)
  };
}

const ACTIVE_MARKETS_MEMORY = new Map();
const MARKET_DETAIL_MEMORY = new Map();

const ACTIVE_MARKETS_KV_PUT_AT = new Map();
async function fetchActiveMarkets(env, limit) {
  const cleanLimit = Math.max(1, Math.min(200, Number(limit) || 60));
  const cacheKey = `markets:active:${cleanLimit}`;
  try {
    const raw = await polyGamma(env, '/markets', `limit=${cleanLimit}&closed=false`);
    const rows = Array.isArray(raw) ? raw : raw && raw.markets || [];
    if (Array.isArray(rows) && rows.length) {
      const payload = { raw, ts: Date.now() };
      ACTIVE_MARKETS_MEMORY.set(cacheKey, payload);
      if (ACTIVE_MARKETS_MEMORY.size > 12) {
        const firstKey = ACTIVE_MARKETS_MEMORY.keys().next().value;
        if (firstKey) ACTIVE_MARKETS_MEMORY.delete(firstKey);
      }
      // KV is only the cold-start fallback. This used to write on EVERY /markets call -
      // the free plan allows 1,000 KV writes/DAY, which a handful of open tabs exhausted
      // (after which every KV write in the app fails). Refresh it at most every 10 min
      // per isolate; TTL 1h so the fallback outlives the refresh gap.
      const lastPut = ACTIVE_MARKETS_KV_PUT_AT.get(cacheKey) || 0;
      if (Date.now() - lastPut > 10 * 60 * 1000) { ACTIVE_MARKETS_KV_PUT_AT.set(cacheKey, Date.now()); await kvPut(env, cacheKey, payload, 60 * 60); }
      return { raw, stale: false, source: 'gamma' };
    }
  } catch (_) {}

  const hot = ACTIVE_MARKETS_MEMORY.get(cacheKey);
  if (hot && hot.raw) return { raw: hot.raw, stale: true, source: 'memory', cachedAt: hot.ts || 0 };

  const cached = await kvGet(env, cacheKey, null);
  if (cached && cached.raw) return { raw: cached.raw, stale: true, source: 'kv', cachedAt: cached.ts || 0 };

  return { raw: null, stale: false, source: 'none' };
}

async function fetchMarketDetail(env, id) {
  const cleanId = cleanText(id, 128);
  if (!cleanId) return { raw: null, stale: false, source: 'none' };
  const cacheKey = `markets:detail:${cleanId}`;
  try {
    const raw = await polyGamma(env, `/markets/${encodeURIComponent(cleanId)}`);
    if (raw && typeof raw === 'object') {
      const payload = { raw, ts: Date.now() };
      MARKET_DETAIL_MEMORY.set(cacheKey, payload);
      if (MARKET_DETAIL_MEMORY.size > 160) {
        const firstKey = MARKET_DETAIL_MEMORY.keys().next().value;
        if (firstKey) MARKET_DETAIL_MEMORY.delete(firstKey);
      }
      { const lp = ACTIVE_MARKETS_KV_PUT_AT.get(cacheKey) || 0; if (Date.now() - lp > 10 * 60 * 1000) { if (ACTIVE_MARKETS_KV_PUT_AT.size > 400) ACTIVE_MARKETS_KV_PUT_AT.clear(); ACTIVE_MARKETS_KV_PUT_AT.set(cacheKey, Date.now()); await kvPut(env, cacheKey, payload, 60 * 60); } }   // same 1,000-writes/day reason as above
      return { raw, stale: false, source: 'gamma' };
    }
  } catch (_) {}

  const hot = MARKET_DETAIL_MEMORY.get(cacheKey);
  if (hot && hot.raw) return { raw: hot.raw, stale: true, source: 'memory', cachedAt: hot.ts || 0 };

  const cached = await kvGet(env, cacheKey, null);
  if (cached && cached.raw) return { raw: cached.raw, stale: true, source: 'kv', cachedAt: cached.ts || 0 };

  return { raw: null, stale: false, source: 'none' };
}

function toMs(value) {
  if (!value) return Date.now();
  const n = Number(value);
  if (Number.isFinite(n)) return n < 100000000000 ? n * 1000 : n;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function cleanText(value, max = 200) {
  return String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').slice(0, max);
}

function walletChannelForRealtime(wallet) {
  const clean = cleanText(wallet || '', 80);
  return clean ? 'wallet:' + clean : '';
}

function channelForRealtime(prefix, value) {
  const clean = cleanText(value || '', 160)
    .toLowerCase()
    .replace(/[^a-z0-9:_./-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return clean ? prefix + ':' + clean : '';
}

function publishPositionRealtime(env, record, marketState, flowRecord) {
  if (!record) return;
  const walletChannel = walletChannelForRealtime(record.wallet);
  const marketChannel = channelForRealtime('market', record.marketId);
  const closed = positionIsClosed(record);
  const amount = closed
    ? cleanNumber(record.cashoutOst != null ? record.cashoutOst : record.sellValue, 0) || 0
    : cleanNumber(record.stake, 0) || 0;
  const channels = ['all', 'prediction', 'orderbook'];
  if (marketChannel) channels.push(marketChannel);
  if (walletChannel) channels.push(walletChannel);
  // A resolution is reported as what it is (won / lost / settled), never as a
  // "cash-out settled for 0 OST".
  const resolution = closed && positionIsResolution(record)
    ? String(record.status || record.outcome || '').toLowerCase() : '';
  const resolutionText = resolution === 'lost' ? 'Ticket lost'
    : resolution === 'won' ? 'Ticket won · ' + amount + ' OST'
    : resolution === 'refunded' ? 'Ticket refunded · ' + amount + ' OST'
    : 'Ticket settled' + (amount > 0 ? ' · ' + amount + ' OST' : '');
  publishRealtimeEvent(env, {
    type: closed ? 'prediction.cashout' : 'prediction.order',
    public: true,
    channels,
    wallet: record.wallet || '',
    marketId: record.marketId || '',
    amount,
    token: 'OST',
    title: resolution ? 'Prediction settled' : closed ? 'Prediction cash-out' : 'Prediction order live',
    message: resolution ? resolutionText : closed
      ? 'Prediction cash-out settled for ' + amount + ' OST'
      : String(record.side || 'YES').toUpperCase() + ' order opened for ' + amount + ' OST',
    payload: { record, marketState: marketState || null, flowRecord: flowRecord || null }
  }).catch(() => {});
  if (marketState) {
    publishRealtimeEvent(env, {
      type: 'orderbook.update',
      public: true,
      channels: ['all', 'orderbook', 'prediction', marketChannel].filter(Boolean),
      marketId: record.marketId || '',
      title: 'Market book updated',
      message: record.marketTitle || record.title || record.marketId || 'OST market update',
      silent: true,
      payload: { marketState, record: flowRecord || record }
    }).catch(() => {});
  }
  if (walletChannel) {
    publishRealtimeEvent(env, {
      type: 'transaction.alert',
      private: true,
      channels: [walletChannel],
      wallet: record.wallet || '',
      marketId: record.marketId || '',
      amount,
      token: 'OST',
      title: resolution ? 'Prediction settled' : closed ? 'Cash-out confirmed' : 'Prediction order confirmed',
      message: resolution ? resolutionText : closed ? '+' + amount + ' OST cash-out' : '-' + amount + ' OST stake locked',
      payload: { record, marketState: marketState || null }
    }).catch(() => {});
  }
}

function publishWalletRealtime(env, record, overrides = {}) {
  if (!record || !record.wallet) return;
  const walletChannel = walletChannelForRealtime(record.wallet);
  if (!walletChannel) return;
  const amount = cleanNumber(record.amount != null ? record.amount : record.ostAmount, 0) || 0;
  publishRealtimeEvent(env, Object.assign({
    type: 'wallet.event',
    private: true,
    channels: [walletChannel],
    wallet: record.wallet,
    marketId: record.marketId || '',
    gameId: record.game || '',
    amount,
    token: record.token || 'OST',
    title: record.label || record.kind || 'Wallet activity',
    message: amount ? String(record.kind || 'Activity') + ' ' + amount + ' ' + (record.token || 'OST') : String(record.kind || 'Wallet activity'),
    payload: { record }
  }, overrides)).catch(() => {});
}

function cleanNumber(value, fallback = null) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

// ── LAUNCHPAD bonding curve (REAL) ─────────────────────────────────────────
// A linear bonding curve priced in OST, identical math to the client engine
// so server and client agree. price(r) = BASE*(1 + r*STEEP), r = sold/supply.
// Buying integrates the curve (costs more as supply sells); selling refunds
// the same integral. This replaces the old fake `mcap += amt*10` random bump.
const LP_BASE_PRICE = 0.00003;      // OST per token at zero supply
const LP_CURVE_STEEPNESS = 199;     // price multiplier at full supply
const LP_DEFAULT_SUPPLY = 1_000_000_000;
const LP_GRADUATION_MCAP = 69000;   // OST mcap that locks the curve (DEX migration)

function lpPriceAt(soldRatio) {
  const r = Math.max(0, Math.min(1, soldRatio));
  return LP_BASE_PRICE * (1 + r * LP_CURVE_STEEPNESS);
}
// Integral of price from s0..s1 tokens sold = OST cost to move the curve.
function lpCurveCost(s0, s1, supply) {
  const ds = s1 - s0;
  const ds2 = s1 * s1 - s0 * s0;
  return LP_BASE_PRICE * ds + (LP_BASE_PRICE * LP_CURVE_STEEPNESS / (2 * supply)) * ds2;
}
// Inverse: tokens minted for a given OST input, starting at sold s0.
function lpTokensForOst(ostIn, s0, supply) {
  const A = LP_BASE_PRICE * LP_CURVE_STEEPNESS / (2 * supply);
  const B = LP_BASE_PRICE * (1 + LP_CURVE_STEEPNESS * s0 / supply);
  if (A <= 0) return ostIn / Math.max(1e-12, B);
  const disc = B * B + 4 * A * ostIn;
  return (-B + Math.sqrt(disc)) / (2 * A);
}
// Recompute a coin's public fields from its authoritative tokensSold.
function lpRecompute(coin) {
  const supply = Number(coin.supply) || LP_DEFAULT_SUPPLY;
  let sold = Number(coin.tokensSold);
  if (!Number.isFinite(sold) || sold < 0) sold = 0;
  sold = Math.min(sold, supply);
  const price = lpPriceAt(sold / supply);
  const mcap = sold * price;
  coin.supply = supply;
  coin.tokensSold = sold;
  coin.price = price;
  coin.mcap = Math.round(mcap);
  coin.curve = Math.max(0, Math.min(100, Math.floor((mcap / LP_GRADUATION_MCAP) * 100)));
  return coin;
}
// Honest starter coins seeded with ZERO trades — their mcap grows only from
// real trades, never invented. Gives the launchpad life without fake numbers.
function lpStarterCoins() {
  const now = Date.now();
  const mk = (name, symbol, desc) => lpRecompute({
    id: 'seed-' + symbol.toLowerCase(),
    mint: 'ost' + symbol.toLowerCase() + 'seed0000000000000000000000000000',
    name, symbol, desc,
    image: null, twitter: null, telegram: null, website: null,
    creator: 'ost-genesis', createdAt: now, trades: 0,
    supply: LP_DEFAULT_SUPPLY, tokensSold: 0, holders: {}
  });
  return [
    mk('Ancients', 'ANKH', 'Genesis meme of the OST realm. Zero trades — the curve starts here.'),
    mk('Scarab', 'SCRB', 'The lucky beetle. Real bonding curve, priced in OST.'),
    mk('Pyramid', 'PYRA', 'Build it block by block. Every buy moves the curve for real.'),
    mk('Nile', 'NILE', 'Liquidity flows downstream. Fair launch, no presale.')
  ];
}

function cleanProbability(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  let normalized = number;
  if (number > 1) {
    if (number <= 100) normalized = number / 100;
  }
  return Math.max(0, Math.min(1, normalized));
}

function inferBinaryPrices(side, price, yesPrice, noPrice) {
  const sideUp = String(side || '').toUpperCase() === 'NO' ? 'NO' : 'YES';
  let selected = cleanProbability(price);
  let yes = cleanProbability(yesPrice);
  let no = cleanProbability(noPrice);
  if (yes == null && selected != null) yes = sideUp === 'NO' ? 1 - selected : selected;
  if (no == null && selected != null) no = sideUp === 'NO' ? selected : 1 - selected;
  if (selected == null) selected = sideUp === 'NO' ? no : yes;
  return { price: selected, yesPrice: yes, noPrice: no };
}

const NATIVE_MARKET_STATE_TTL_S = 60 * 60 * 6;
const NATIVE_MARKET_LIQUIDITY_SHARES = 750;
const NATIVE_MARKET_LIQUIDITY_OST = 500;
const NATIVE_MARKET_MAX_SHARE_IMPACT = 0.32;
const NATIVE_MARKET_MAX_STAKE_IMPACT = 0.08;
const NATIVE_MARKET_BASE_SPREAD = 0.06;
const NATIVE_MARKET_MAX_SPREAD = 0.16;
const NATIVE_MARKET_IMBALANCE_SPREAD = 0.07;
const NATIVE_MARKET_ACTIVITY_SPREAD = 0.03;
const NATIVE_MARKET_CROWDED_SIDE_PENALTY = 0.05;
const NATIVE_MARKET_SELL_HAIRCUT = 0.015;
const NATIVE_MARKET_STATE_MEMORY = new Map();
const POSITION_RECENT_MEMORY = [];
const POSITION_RECENT_MEMORY_LIMIT = 300;

function clampNativeProbability(value) {
  const probability = cleanProbability(value);
  return probability == null ? null : Math.max(BTC_PROB_MIN, Math.min(BTC_PROB_MAX, probability));
}

function clampNativeTradeProbability(value) {
  const probability = cleanProbability(value);
  return probability == null ? null : Math.max(BTC_PROB_MIN, Math.min(BTC_PROB_MAX, probability));
}

function clampNativeSpread(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return NATIVE_MARKET_BASE_SPREAD;
  return Math.max(NATIVE_MARKET_BASE_SPREAD, Math.min(NATIVE_MARKET_MAX_SPREAD, number));
}

function isOstNativeMarketId(marketId, source) {
  const marketText = String(marketId == null ? '' : marketId);
  const sourceText = String(source == null ? '' : source).toLowerCase();
  if (marketText.indexOf('ost-btc5m-') === 0) return true;
  if (marketText.indexOf('native-') === 0) return true;
  if (sourceText === 'ost') return true;
  return sourceText === 'ost-native';
}

function nativeMarketStateKey(marketId) {
  return 'market:state:' + cleanText(marketId, 128);
}

function clonePlain(value) {
  if (!value || typeof value !== 'object') return value;
  try { return JSON.parse(JSON.stringify(value)); } catch (_) { return Object.assign({}, value); }
}

function rememberNativeMarketStateHot(state) {
  if (!state || !state.marketId) return null;
  const marketId = cleanText(state.marketId, 128);
  const copy = clonePlain(Object.assign({}, state, { marketId, hotAt: Date.now() }));
  NATIVE_MARKET_STATE_MEMORY.set(marketId, copy);
  if (NATIVE_MARKET_STATE_MEMORY.size > 250) {
    const firstKey = NATIVE_MARKET_STATE_MEMORY.keys().next().value;
    if (firstKey) NATIVE_MARKET_STATE_MEMORY.delete(firstKey);
  }
  return clonePlain(copy);
}

function readNativeMarketStateHot(marketId) {
  const cleanMarketId = cleanText(marketId, 128);
  const state = NATIVE_MARKET_STATE_MEMORY.get(cleanMarketId);
  if (!state) return null;
  const hotAt = cleanNumber(state.hotAt, state.updatedAt || 0) || 0;
  if (hotAt && Date.now() - hotAt > NATIVE_MARKET_STATE_TTL_S * 1000) {
    NATIVE_MARKET_STATE_MEMORY.delete(cleanMarketId);
    return null;
  }
  return clonePlain(state);
}

function recentPositionKey(record) {
  return cleanText(record && (record.signature || record.sig || record.id || [record.wallet, record.marketId, record.side, record.createdAt, record.ts].join(':')), 180);
}

function rememberRecentPositionHot(record) {
  if (!record) return;
  const key = recentPositionKey(record);
  for (let i = POSITION_RECENT_MEMORY.length - 1; i >= 0; i--) {
    if (recentPositionKey(POSITION_RECENT_MEMORY[i]) === key) POSITION_RECENT_MEMORY.splice(i, 1);
  }
  POSITION_RECENT_MEMORY.unshift(clonePlain(Object.assign({}, record, { hotAt: Date.now() })));
  if (POSITION_RECENT_MEMORY.length > POSITION_RECENT_MEMORY_LIMIT) POSITION_RECENT_MEMORY.length = POSITION_RECENT_MEMORY_LIMIT;
}

function publicRecentPositionRecord(record) {
  if (!record) return record;
  const copy = clonePlain(record);
  const cashoutSig = cleanText(copy.cashoutSig || '', 128);
  const fallbackSignature = cashoutSig || cleanText(copy.relatedPositionId || copy.id || copy.signature || copy.sig || copy.txid || copy.txHash || [copy.wallet, copy.marketId, copy.side, copy.createdAt, copy.ts].join(':'), 128);
  if (!copy.signature && fallbackSignature) copy.signature = fallbackSignature;
  if (!copy.sig && fallbackSignature) copy.sig = fallbackSignature;
  // Feed rows stored before the fix carry sellValue/stake/amount 0 next to
  // the real paid amount in cashoutOst (MK-LABELS-MINOR): show what was paid.
  const paidOst = cleanNumber(copy.cashoutOst, 0) || 0;
  if (paidOst > 0 && String(copy.flowAction || copy.action || '') === 'sell' && !(cleanNumber(copy.sellValue, 0) > 0)) {
    copy.sellValue = paidOst;
    if (!(cleanNumber(copy.stake, 0) > 0)) copy.stake = paidOst;
    if (!(cleanNumber(copy.amount, 0) > 0)) copy.amount = paidOst;
  }
  if (positionIsSellCashout(copy)) {
    const cashoutPending = !cashoutSig && (copy.cashoutPending === true || cleanNumber(copy.cashoutOst, 0) > 0 || cleanNumber(copy.sellValue, 0) > 0);
    copy.cashoutSig = cashoutSig;
    copy.cashoutPending = cashoutPending;
    copy.cashoutVerified = copy.cashoutVerified === true;
    copy.verificationState = copy.cashoutVerified ? 'verified' : cashoutSig ? 'submitted' : cashoutPending ? 'pending' : (copy.verificationState || 'closed');
  }
  return copy;
}

function recentPositionMatchesMarket(record, marketIdFilter) {
  const filter = cleanText(marketIdFilter || '', 128);
  if (!filter) return true;
  const recordMarketId = cleanText(record && record.marketId || '', 128);
  if (recordMarketId === filter) return true;
  if (filter === 'ost-btc5m' && recordMarketId.indexOf('ost-btc5m-') === 0) return true;
  if (recordMarketId === 'ost-btc5m' && filter.indexOf('ost-btc5m-') === 0) return true;
  return false;
}

function mergeRecentPositionRows(kvRows) {
  const seen = new Set();
  const rows = [];
  POSITION_RECENT_MEMORY.concat(Array.isArray(kvRows) ? kvRows : []).forEach(record => {
    const normalized = publicRecentPositionRecord(record);
    if (!normalized) return;
    const key = recentPositionKey(normalized);
    if (key && seen.has(key)) return;
    if (key) seen.add(key);
    rows.push(normalized);
  });
  rows.sort((left, right) => (cleanNumber(right?.createdAt, 0) || toMs(right?.ts) || cleanNumber(right?.hotAt, 0) || 0) - (cleanNumber(left?.createdAt, 0) || toMs(left?.ts) || cleanNumber(left?.hotAt, 0) || 0));
  return rows;
}

function defaultNativeMarketState(marketId) {
  return {
    marketId: cleanText(marketId, 128),
    openYesShares: 0,
    openNoShares: 0,
    openYesStake: 0,
    openNoStake: 0,
    baseYesPrice: 0.5,
    liquidityShares: NATIVE_MARKET_LIQUIDITY_SHARES,
    liquidityOst: NATIVE_MARKET_LIQUIDITY_OST,
    orders: {},
    updatedAt: 0
  };
}

function normalizeNativeMarketState(state, marketId) {
  let raw = {};
  if (state) {
    if (typeof state === 'object') raw = state;
  }
  const normalized = Object.assign(defaultNativeMarketState(marketId), raw);
  normalized.marketId = cleanText(normalized.marketId ? normalized.marketId : marketId, 128);
  normalized.openYesShares = Math.max(0, cleanNumber(normalized.openYesShares, 0));
  normalized.openNoShares = Math.max(0, cleanNumber(normalized.openNoShares, 0));
  normalized.openYesStake = Math.max(0, cleanNumber(normalized.openYesStake, 0));
  normalized.openNoStake = Math.max(0, cleanNumber(normalized.openNoStake, 0));
  const baseYes = clampNativeProbability(normalized.baseYesPrice);
  normalized.baseYesPrice = baseYes == null ? 0.5 : baseYes;
  normalized.liquidityShares = Math.max(100, cleanNumber(normalized.liquidityShares, NATIVE_MARKET_LIQUIDITY_SHARES));
  normalized.liquidityOst = Math.max(100, cleanNumber(normalized.liquidityOst, NATIVE_MARKET_LIQUIDITY_OST));
  let orders = {};
  if (normalized.orders) {
    if (typeof normalized.orders === 'object') {
      if (!Array.isArray(normalized.orders)) orders = normalized.orders;
    }
  }
  normalized.orders = orders;
  normalized.updatedAt = cleanNumber(normalized.updatedAt, 0);
  return normalized;
}

function nativePositionKey(positionRecord) {
  if (positionRecord) {
    const keys = ['id', 'signature', 'sig', 'txid', 'txHash'];
    for (const key of keys) {
      if (positionRecord[key]) return cleanText(positionRecord[key], 180);
    }
  }
  const fallbackParts = [
    positionRecord ? positionRecord.wallet : '',
    positionRecord ? positionRecord.marketId : '',
    positionRecord ? positionRecord.side : '',
    positionRecord ? positionRecord.createdAt : '',
    positionRecord ? positionRecord.ts : ''
  ];
  return cleanText(fallbackParts.join(':'), 180);
}

function positionIsClosed(positionRecord) {
  if (!positionRecord) return false;
  const status = String(positionRecord.status ? positionRecord.status : (positionRecord.outcome ? positionRecord.outcome : '')).toLowerCase();
  if (positionRecord.cashedOut) return true;
  if (positionRecord.resolved) return true;
  if (Number(positionRecord.cashoutAt ? positionRecord.cashoutAt : 0) > 0) return true;
  return ['sold', 'cashed-out', 'settled', 'won', 'lost', 'closed', 'resolved'].indexOf(status) >= 0;
}
function nativePositionImpact(positionRecord) {
  const side = String(positionRecord ? positionRecord.side : '').toUpperCase() === 'NO' ? 'NO' : 'YES';
  const stake = Math.max(0, cleanNumber(positionRecord ? positionRecord.stake : 0, 0));
  const selectedPrice = cleanProbability(positionRecord ? positionRecord.price : null);
  const yesPrice = cleanProbability(positionRecord ? positionRecord.yesPrice : null);
  const noPrice = cleanProbability(positionRecord ? positionRecord.noPrice : null);
  let sidePrice = selectedPrice == null ? 0 : selectedPrice;
  if (side === 'NO') {
    if (noPrice != null) sidePrice = noPrice;
  } else if (yesPrice != null) {
    sidePrice = yesPrice;
  }
  let shares = Math.max(0, cleanNumber(positionRecord ? positionRecord.shares : 0, 0));
  if (!(shares > 0)) {
    if (stake > 0) {
      if (sidePrice > 0) shares = stake / sidePrice;
    }
  }
  const isOpen = !positionIsClosed(positionRecord);
  return {
    side,
    stake,
    shares,
    price: sidePrice,
    status: cleanText(positionRecord ? positionRecord.status : (isOpen ? 'open' : 'closed'), 32),
    openYesShares: isOpen ? (side === 'YES' ? shares : 0) : 0,
    openNoShares: isOpen ? (side === 'NO' ? shares : 0) : 0,
    openYesStake: isOpen ? (side === 'YES' ? stake : 0) : 0,
    openNoStake: isOpen ? (side === 'NO' ? stake : 0) : 0,
    updatedAt: Date.now()
  };
}

function applyNativeStateDelta(state, impact, direction) {
  state.openYesShares = Math.max(0, cleanNumber(state.openYesShares, 0) + direction * cleanNumber(impact ? impact.openYesShares : 0, 0));
  state.openNoShares = Math.max(0, cleanNumber(state.openNoShares, 0) + direction * cleanNumber(impact ? impact.openNoShares : 0, 0));
  state.openYesStake = Math.max(0, cleanNumber(state.openYesStake, 0) + direction * cleanNumber(impact ? impact.openYesStake : 0, 0));
  state.openNoStake = Math.max(0, cleanNumber(state.openNoStake, 0) + direction * cleanNumber(impact ? impact.openNoStake : 0, 0));
}

function quoteNativeMarketState(state, baseYesPrice) {
  const baseInput = baseYesPrice != null ? baseYesPrice : state.baseYesPrice;
  const clampedBase = clampNativeProbability(baseInput);
  const baseYes = clampedBase == null ? 0.5 : clampedBase;
  const openYesShares = cleanNumber(state.openYesShares, 0);
  const openNoShares = cleanNumber(state.openNoShares, 0);
  const openYesStake = cleanNumber(state.openYesStake, 0);
  const openNoStake = cleanNumber(state.openNoStake, 0);
  const liquidityShares = Math.max(100, cleanNumber(state.liquidityShares, NATIVE_MARKET_LIQUIDITY_SHARES));
  const liquidityOst = Math.max(100, cleanNumber(state.liquidityOst, NATIVE_MARKET_LIQUIDITY_OST));
  const netShares = openYesShares - openNoShares;
  const netStake = openYesStake - openNoStake;
  const shareImpact = Math.tanh(netShares / liquidityShares) * NATIVE_MARKET_MAX_SHARE_IMPACT;
  const stakeImpact = Math.tanh(netStake / liquidityOst) * NATIVE_MARKET_MAX_STAKE_IMPACT;
  const clampedYes = clampNativeProbability(baseYes + shareImpact + stakeImpact);
  const midYesPriceNumber = clampedYes == null ? 0.5 : clampedYes;
  const midNoPriceNumber = 1 - midYesPriceNumber;
  const shareImbalance = liquidityShares > 0 ? netShares / liquidityShares : 0;
  const stakeImbalance = liquidityOst > 0 ? netStake / liquidityOst : 0;
  const imbalanceSignal = Math.tanh((shareImbalance + stakeImbalance) / 2);
  const imbalancePressure = Math.tanh(Math.max(Math.abs(shareImbalance), Math.abs(stakeImbalance)));
  const activityPressure = Math.tanh((openYesStake + openNoStake) / Math.max(1, liquidityOst * 2));
  const vaultSpread = clampNativeSpread(
    NATIVE_MARKET_BASE_SPREAD +
    imbalancePressure * NATIVE_MARKET_IMBALANCE_SPREAD +
    activityPressure * NATIVE_MARKET_ACTIVITY_SPREAD
  );
  const halfSpread = vaultSpread / 2;
  const yesCrowdPenalty = Math.max(0, imbalanceSignal) * NATIVE_MARKET_CROWDED_SIDE_PENALTY;
  const noCrowdPenalty = Math.max(0, -imbalanceSignal) * NATIVE_MARKET_CROWDED_SIDE_PENALTY;
  const sellHaircut = NATIVE_MARKET_SELL_HAIRCUT + vaultSpread * 0.25;
  const yesAskPriceNumber = clampNativeTradeProbability(midYesPriceNumber + halfSpread + yesCrowdPenalty) ?? 0.5;
  const noAskPriceNumber = clampNativeTradeProbability(midNoPriceNumber + halfSpread + noCrowdPenalty) ?? 0.5;
  const rawYesBid = clampNativeTradeProbability(midYesPriceNumber - halfSpread - sellHaircut - yesCrowdPenalty) ?? 0.01;
  const rawNoBid = clampNativeTradeProbability(midNoPriceNumber - halfSpread - sellHaircut - noCrowdPenalty) ?? 0.01;
  const yesBidPriceNumber = Math.max(0.01, Math.min(rawYesBid, yesAskPriceNumber - 0.01));
  const noBidPriceNumber = Math.max(0.01, Math.min(rawNoBid, noAskPriceNumber - 0.01));
  const orderSource = state.orders ? state.orders : {};
  return {
    baseYesPrice: baseYes,
    baseNoPrice: 1 - baseYes,
    fairYesPriceNumber: midYesPriceNumber,
    fairNoPriceNumber: midNoPriceNumber,
    yesPriceNumber: yesAskPriceNumber,
    noPriceNumber: noAskPriceNumber,
    yesAskPriceNumber,
    noAskPriceNumber,
    yesBidPriceNumber,
    noBidPriceNumber,
    yesMidPriceNumber: midYesPriceNumber,
    noMidPriceNumber: midNoPriceNumber,
    openYesShares,
    openNoShares,
    openYesStake,
    openNoStake,
    netShares,
    netStake,
    liquidityShares,
    liquidityOst,
    shareImpact,
    stakeImpact,
    totalImpact: midYesPriceNumber - baseYes,
    quoteImpact: yesAskPriceNumber - baseYes,
    vaultSpread,
    vaultEdge: vaultSpread,
    sellHaircut,
    imbalanceSignal,
    imbalancePressure,
    activityPressure,
    yesCrowdPenalty,
    noCrowdPenalty,
    orderCount: Object.keys(orderSource).length,
    updatedAt: state.updatedAt ? state.updatedAt : Date.now()
  };
}

function nativeTradePriceFromState(state, side, action) {
  if (!state) return null;
  const sideKey = String(side || '').toUpperCase() === 'NO' ? 'NO' : 'YES';
  const actionKey = String(action || 'buy').toLowerCase();
  let value = null;
  if (actionKey === 'sell' || actionKey === 'cashout') {
    value = sideKey === 'NO' ? state.noBidPriceNumber : state.yesBidPriceNumber;
  } else if (actionKey === 'mid' || actionKey === 'fair') {
    value = sideKey === 'NO' ? state.noMidPriceNumber : state.yesMidPriceNumber;
  } else {
    value = sideKey === 'NO'
      ? (state.noAskPriceNumber != null ? state.noAskPriceNumber : state.noPriceNumber)
      : (state.yesAskPriceNumber != null ? state.yesAskPriceNumber : state.yesPriceNumber);
  }
  const price = cleanProbability(value);
  return price == null ? null : Math.max(0.01, Math.min(0.99, price));
}

// Closed by the market's outcome (not sold): won / lost / settled / resolved /
// refunded, with no sell or cash-out marker.
function positionIsResolution(positionRecord) {
  if (!positionRecord || !positionIsClosed(positionRecord)) return false;
  const status = String(positionRecord.status || positionRecord.outcome || '').toLowerCase();
  if (['won', 'lost', 'settled', 'resolved', 'refunded'].indexOf(status) < 0) return false;
  const kind = String(positionRecord.cashoutKind || positionRecord.flowAction || positionRecord.tradeAction || positionRecord.action || '').toLowerCase();
  return kind.indexOf('sell') < 0;
}

function positionIsSellCashout(positionRecord) {
  if (!positionRecord || !positionIsClosed(positionRecord)) return false;
  const status = String(positionRecord.status || positionRecord.outcome || '').toLowerCase();
  const kind = String(positionRecord.cashoutKind || positionRecord.flowAction || positionRecord.tradeAction || positionRecord.action || '').toLowerCase();
  if (status === 'won' || status === 'lost' || status === 'settled' || status === 'resolved') return false;
  return status === 'sold' || status === 'cashed-out' || kind.indexOf('sell') >= 0 || kind.indexOf('cashout') >= 0;
}

function pruneNativeMarketOrders(state) {
  const orders = state.orders ? state.orders : {};
  const keys = Object.keys(orders);
  if (keys.length <= 500) return;
  keys.sort((leftKey, rightKey) => cleanNumber(orders[rightKey] ? orders[rightKey].updatedAt : 0, 0) - cleanNumber(orders[leftKey] ? orders[leftKey].updatedAt : 0, 0));
  keys.slice(500).forEach(key => { delete orders[key]; });
}
async function nativeBaseYesForMarket(env, marketId, fallbackBaseYes) {
  let baseYes = clampNativeProbability(fallbackBaseYes);
  const marketText = String(marketId == null ? '' : marketId);
  if (marketText.indexOf('ost-btc5m-') === 0) {
    const openAt = Number(marketText.replace('ost-btc5m-', ''));
    const current = currentRound();
    if (Number.isFinite(openAt)) {
      if (openAt === current.openAt) {
        const round = await getCanonicalBtcRound(env, { refresh: true });
        const roundYes = clampNativeProbability(round ? round.yesPriceNumber : null);
        if (roundYes != null && btcRoundHasHotLivePrice(round)) baseYes = roundYes;
      }
    }
  }
  return baseYes == null ? 0.5 : baseYes;
}

async function loadNativeMarketState(env, marketId) {
  const cleanMarketId = cleanText(marketId, 128);
  const hot = readNativeMarketStateHot(cleanMarketId);
  if (hot) return normalizeNativeMarketState(hot, cleanMarketId);
  if (!env.OST_KV) return defaultNativeMarketState(cleanMarketId);
  return normalizeNativeMarketState(await kvGet(env, nativeMarketStateKey(cleanMarketId), null), cleanMarketId);
}

function publicNativeMarketState(state) {
  const quoted = quoteNativeMarketState(state, state.baseYesPrice);
  return Object.assign({ marketId: state.marketId }, quoted);
}

async function getNativeMarketState(env, marketId, fallbackBaseYes) {
  const hubState = await getNativeMarketStateFromHub(env, marketId, fallbackBaseYes);
  // The hub (a Durable Object) is a SINGLE global instance, which is precisely
  // what makes it the authority: every reader on Earth sees the same numbers.
  if (hubState) return Object.assign({}, hubState, { authoritative: true, degraded: false });

  // ── DEGRADED PATH — READ THIS BEFORE CHANGING IT ─────────────────────────
  // We are here because the hub failed. What follows is per-colo cached state:
  // `caches.default` is scoped to ONE data centre and pinned for 300s, over KV
  // that takes ~60s to propagate. So this value is whatever this colo happened to
  // see last — a tester in Mexico and one in China get different numbers for the
  // same market, which is exactly the "no correlation between same markets"
  // report, and it has been happening since day one of prediction markets.
  //
  // Previously this was returned bare, indistinguishable from hub state. That
  // silence is the entire bug: the Durable Object was added to fix the desync and
  // then quietly bypassed on every hiccup, so it looked like the DO "didn't work".
  //
  // It is still better to answer with a stale price than to fail the request —
  // but it must never again PRETEND to be authoritative. Flag it, and let the UI
  // say "reconnecting" instead of showing a confidently wrong number.
  const state = await loadNativeMarketState(env, marketId);
  state.baseYesPrice = await nativeBaseYesForMarket(env, state.marketId, fallbackBaseYes != null ? fallbackBaseYes : state.baseYesPrice);
  state.updatedAt = state.updatedAt ? state.updatedAt : Date.now();
  const quoted = quoteNativeMarketState(state, state.baseYesPrice);
  Object.assign(state, quoted);
  rememberNativeMarketStateHot(state);
  // DO NOT write KV here — this is the DEGRADED READ path (hub unreachable). It
  // runs on every poll while degraded; writing KV on a read wastes the quota and
  // accelerates exhaustion. The in-memory hot cache above already serves it.
  return Object.assign({}, publicNativeMarketState(state), {
    authoritative: false,
    degraded: true,
    degradedReason: HUB_HEALTH.lastError || 'market hub unreachable',
    staleAsOf: state.updatedAt || null
  });
}

async function applyNativePositionToMarketState(env, positionRecord, fallbackBaseYes) {
  if (!positionRecord) return null;
  if (!isOstNativeMarketId(positionRecord.marketId, positionRecord.source)) return null;
  const hubState = await applyNativePositionToMarketStateHub(env, positionRecord, fallbackBaseYes);
  if (hubState) return hubState;
  if (!env.OST_KV) return null;
  const state = await loadNativeMarketState(env, positionRecord.marketId);
  const positionKey = nativePositionKey(positionRecord);
  const previousImpact = state.orders[positionKey] ? state.orders[positionKey] : null;
  if (previousImpact) applyNativeStateDelta(state, previousImpact, -1);
  const nextImpact = nativePositionImpact(positionRecord);
  applyNativeStateDelta(state, nextImpact, 1);
  state.orders[positionKey] = nextImpact;
  state.baseYesPrice = await nativeBaseYesForMarket(env, state.marketId, fallbackBaseYes != null ? fallbackBaseYes : state.baseYesPrice);
  state.updatedAt = Date.now();
  const quoted = quoteNativeMarketState(state, state.baseYesPrice);
  Object.assign(state, quoted);
  pruneNativeMarketOrders(state);
  rememberNativeMarketStateHot(state);
  await kvPut(env, nativeMarketStateKey(state.marketId), state, NATIVE_MARKET_STATE_TTL_S);
  return publicNativeMarketState(state);
}

// NET-3: a stable fingerprint of the fields that make a position record
// materially different. A re-post with the same fingerprint is a no-op.
function positionFingerprint(body) {
  const b = body || {};
  const keys = ['id', 'signature', 'marketId', 'side', 'stake', 'price', 'shares', 'status', 'outcome', 'cashoutSig',
    'cashoutOst', 'cashoutAt', 'cashoutKind', 'resolvedAt', 'sellPrice', 'sellValue', 'potentialReturn',
    'finalYesPrice', 'finalNoPrice', 'closeAtMs', 'source', 'fundedBy', 'unit', 'rail'];
  const text = keys.map(k => k + '=' + (b[k] == null ? '' : String(b[k]).slice(0, 160))).join('|');
  let h1 = 2166136261, h2 = 5381;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c; h1 = Math.imul(h1, 16777619);
    h2 = (Math.imul(h2, 33) ^ c) >>> 0;
  }
  return ('00000000' + (h1 >>> 0).toString(16)).slice(-8) + ('00000000' + h2.toString(16)).slice(-8);
}
// Markets whose price the SERVER makes (the BTC 5-min desk, native-*), as
// opposed to client-quoted fast markets and server-ledger tickets (p_…).
function isServerQuotedMarket(marketId, id) {
  const m = String(marketId == null ? '' : marketId);
  if (/^p_/.test(String(id || ''))) return false;
  return m.indexOf('ost-btc5m-') === 0 || m.indexOf('native-') === 0;
}

function mergeNewest(bucket, record, limit = 100) {
  const key = record.signature || record.sig || record.id;
  const current = Array.isArray(bucket) ? bucket : [];
  const next = key
    ? current.filter(item => (item?.signature || item?.sig || item?.id) !== key)
    : current;
  next.unshift(record);
  return next.slice(0, limit);
}

function nativeMarketHubStub(env) {
  if (!env || !env.NATIVE_MARKET_HUB) return null;
  try {
    const id = env.NATIVE_MARKET_HUB.idFromName('ost-native-market-hub-v1');
    return env.NATIVE_MARKET_HUB.get(id);
  } catch (_) {
    return null;
  }
}

// Why the hub last failed, and how often. This exists because the silent `null`
// below hid a year-long bug: the Durable Object IS the authority for market
// state, but every failure mode returned a bare null, and the caller read null as
// "quietly serve the per-colo cache instead". Testers in different regions were
// therefore served different prices for the same market, and NOTHING anywhere
// said the authority had been bypassed. A fallback you cannot see is a fallback
// you cannot fix.
const HUB_HEALTH = { fails: 0, lastError: '', lastFailAt: 0, lastOkAt: 0 };

function hubFailed(reason) {
  HUB_HEALTH.fails++;
  HUB_HEALTH.lastError = String(reason || 'unknown').slice(0, 160);
  HUB_HEALTH.lastFailAt = Date.now();
  // Loud on purpose. This is the line that would have caught the desync.
  console.error('[NativeMarketHub] UNREACHABLE — falling back to per-colo cache, prices may diverge:', HUB_HEALTH.lastError);
  return null;
}

async function nativeMarketHubJson(env, path, init) {
  const stub = nativeMarketHubStub(env);
  if (!stub) return hubFailed('no DO binding (NATIVE_MARKET_HUB missing from wrangler.toml)');
  try {
    const response = await stub.fetch('https://ost-native-market-hub.local' + path, init || {});
    if (!response) return hubFailed('empty response');
    if (!response.ok) return hubFailed('HTTP ' + response.status + ' from hub' + path);
    const body = await response.json();
    HUB_HEALTH.lastOkAt = Date.now();
    return body;
  } catch (e) {
    return hubFailed((e && e.message) || 'threw');
  }
}

function normalizeHubBtcRound(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const source = payload.round && Number.isFinite(Number(payload.round.openAt))
    ? Object.assign({}, payload, payload.round)
    : payload;
  if (!Number.isFinite(Number(source.openAt))) return null;
  const openAt = Number(source.openAt);
  const closeAt = Number(source.closeAt) || openAt + FIVE_MIN_MS;
  const openPrice = cleanNumber(source.openPrice, null);
  const priceToBeat = cleanNumber(source.priceToBeat, openPrice);
  const livePrice = cleanNumber(source.livePrice, openPrice);
  return Object.assign({}, source, {
    id: cleanText(source.id || source.marketId || `ost-btc5m-${openAt}`, 128),
    marketId: cleanText(source.marketId || source.id || `ost-btc5m-${openAt}`, 128),
    openAt,
    closeAt,
    msLeft: Math.max(0, closeAt - Date.now()),
    openPrice,
    priceToBeat,
    openPriceSource: cleanText(source.openPriceSource || source.openSource || '', 64),
    openPriceTs: cleanNumber(source.openPriceTs, null),
    livePrice,
    livePriceSource: cleanText(source.livePriceSource || source.liveSource || source.source || '', 64),
    livePriceTs: cleanNumber(source.livePriceTs || source.liveTs, null),
    source: cleanText(source.source || source.livePriceSource || source.liveSource || source.openPriceSource || source.openSource || '', 64),
    yesPriceNumber: clampNativeProbability(source.yesPriceNumber) ?? 0.5,
    noPriceNumber: clampNativeProbability(source.noPriceNumber) ?? 0.5,
    canonical: true
  });
}

async function getCanonicalBtcRound(env, opts = {}) {
  const refresh = opts.refresh !== false;
  const hubPath = '/btc/round' + (refresh ? '' : '?refresh=0');
  const hubRound = normalizeHubBtcRound(await nativeMarketHubJson(env, hubPath));
  if (hubRound) return hubRound;
  return buildCanonicalBtcRound(env, opts);
}

async function getCanonicalBtcTicks(env, openAt, since, opts = {}) {
  const params = new URLSearchParams();
  if (Number.isFinite(Number(openAt)) && Number(openAt) > 0) params.set('openAt', String(Math.floor(Number(openAt) / FIVE_MIN_MS) * FIVE_MIN_MS));
  if (Number.isFinite(Number(since)) && Number(since) > 0) params.set('since', String(Number(since)));
  if (opts.refresh === false) params.set('refresh', '0');
  const payload = await nativeMarketHubJson(env, '/btc/ticks' + (params.toString() ? '?' + params.toString() : ''));
  if (!payload || !Array.isArray(payload.ticks)) return null;
  return payload;
}

// The authoritative close snapshot for a settled round, from the DO. Returns
// null unless the round has actually rolled over (i.e. a real close price
// exists). Callers must treat null as "not settled yet", never guess.
export async function getBtcRoundResult(env, openAt) {
  const norm = Math.floor(Number(openAt) / FIVE_MIN_MS) * FIVE_MIN_MS;
  if (!(norm > 0)) return null;
  // 1) The authoritative DO snapshot captured at rollover — if it exists AND has a
  //    real close price, trust it.
  const payload = await nativeMarketHubJson(env, '/btc/round-result?openAt=' + norm);
  if (payload && payload.found === true && Number(payload.closePrice) > 0) return payload;
  // 2) FALLBACK — the deterministic Binance 5m kline close. Rollover only fires on
  //    live traffic, so on quiet devnet most rounds had NO recorded close, which
  //    made every OSTG payout hang on settle_price_unavailable. The kline close is
  //    identical for all users and always available once the candle finalizes.
  const closeAt = norm + FIVE_MIN_MS;
  if (Date.now() < closeAt + 8000) return (payload && payload.found === true) ? payload : null;   // candle not final yet
  const k = await fetchBtcCloseFromKline(norm);
  if (k && Number(k.close) > 0) {
    return { found: true, openAt: norm, closeAt, closePrice: Number(k.close), closeSource: k.source, settledAt: Date.now(), fallback: true };
  }
  return (payload && payload.found === true) ? payload : null;
}

async function getNativeMarketStateFromHub(env, marketId, fallbackBaseYes) {
  const cleanMarketId = cleanText(marketId, 128);
  if (!cleanMarketId) return null;
  const params = new URLSearchParams();
  if (fallbackBaseYes != null) params.set('baseYes', String(fallbackBaseYes));
  const payload = await nativeMarketHubJson(env, '/state/' + encodeURIComponent(cleanMarketId) + (params.toString() ? '?' + params.toString() : ''));
  const state = payload && payload.state;
  if (!state) return null;
  rememberNativeMarketStateHot(state);
  return state;
}

async function applyNativePositionToMarketStateHub(env, positionRecord, fallbackBaseYes) {
  if (!positionRecord || !isOstNativeMarketId(positionRecord.marketId, positionRecord.source)) return null;
  const payload = await nativeMarketHubJson(env, '/position', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ record: positionRecord, fallbackBaseYes })
  });
  const state = payload && payload.marketState;
  if (!state) return null;
  rememberNativeMarketStateHot(state);
  if (payload.flowRecord) rememberRecentPositionHot(payload.flowRecord);
  return state;
}

async function getNativeRecentPositionsFromHub(env, marketId, limit) {
  const params = new URLSearchParams();
  if (marketId) params.set('marketId', marketId);
  if (limit) params.set('limit', String(limit));
  const payload = await nativeMarketHubJson(env, '/recent' + (params.toString() ? '?' + params.toString() : ''));
  return payload && Array.isArray(payload.recent) ? payload.recent : null;
}

export class NativeMarketHub {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.btcSnapshotCache = null;
    this.btcSnapshotCacheAt = 0;
  }

  async fetch(request) {
    return this.state.blockConcurrencyWhile(() => this.handle(request));
  }

  // Phase 2.2 tick alarm: publish a fresh snapshot every 5s while a realtime
  // client asked for it in the last 90s. O(1) for everyone connected; when
  // nobody is listening the alarm simply stops rescheduling itself.
  async alarm() {
    const now = Date.now();
    let demandAt = 0;
    try { demandAt = Number(await this.state.storage.get('tickDemandAt')) || 0; } catch (_) {}
    if (!demandAt || now - demandAt > 90000) return;
    try { await this.btcSnapshot({ force: true, refresh: true }); }
    catch (e) { console.warn('[tick-alarm]', String((e && e.message) || e).slice(0, 120)); }
    try { await this.state.storage.setAlarm(Date.now() + 5000); } catch (_) {}
  }

  async readMarket(marketId) {
    const cleanMarketId = cleanText(marketId, 128);
    const raw = await this.state.storage.get(nativeMarketStateKey(cleanMarketId));
    return normalizeNativeMarketState(raw, cleanMarketId);
  }

  async writeMarket(state) {
    const cleanMarketId = cleanText(state && state.marketId, 128);
    if (!cleanMarketId) return;
    await this.state.storage.put(nativeMarketStateKey(cleanMarketId), state);
  }

  emptyBtcState(round) {
    return {
      roundOpenAt: round.openAt,
      roundCloseAt: round.closeAt,
      openPrice: 0,
      priceToBeat: 0,
      priceToBeatSource: '',
      openPriceSource: '',
      openPriceTs: 0,
      livePrice: 0,
      livePriceSource: '',
      livePriceTs: 0,
      ticks: []
    };
  }

  async readBtcState(round) {
    const stored = await this.state.storage.get('btc:state');
    const base = this.emptyBtcState(round);
    return Object.assign(base, stored || {}, {
      roundOpenAt: cleanNumber(stored && stored.roundOpenAt, base.roundOpenAt) || base.roundOpenAt,
      roundCloseAt: cleanNumber(stored && stored.roundCloseAt, base.roundCloseAt) || base.roundCloseAt,
      ticks: Array.isArray(stored && stored.ticks) ? stored.ticks : []
    });
  }

  async writeBtcState(state) {
    await this.state.storage.put('btc:state', state);
  }

  appendBtcStateTick(state, price, source, ts) {
    const p = Number(price);
    if (!Number.isFinite(p) || p <= 1000) return;
    const tickTs = Number(ts) || Date.now();
    const ticks = Array.isArray(state.ticks) ? state.ticks : [];
    const last = ticks.length ? ticks[ticks.length - 1] : null;
    if (last && Number(last.p) === p && tickTs - Number(last.t || 0) < BTC_DO_TICK_MIN_GAP_MS) return;
    ticks.push({ t: tickTs, p, s: source || '' });
    if (ticks.length > BTC_TICK_RING_MAX) ticks.splice(0, ticks.length - BTC_TICK_RING_MAX);
    state.ticks = ticks;
  }

  async rolloverBtcStateIfNeeded(state, round) {
    if (state.roundOpenAt === round.openAt) return state;
    if (state.roundOpenAt && Number(state.openPrice) > 1000) {
      const beat = Number(state.priceToBeat) > 1000 ? Number(state.priceToBeat) : Number(state.openPrice);
      const closePrice = Number(state.livePrice) > 1000 ? Number(state.livePrice) : 0;
      await this.state.storage.put(`btc:round:${state.roundOpenAt}`, {
        openAt: state.roundOpenAt,
        closeAt: state.roundCloseAt,
        openPrice: state.openPrice,
        priceToBeat: beat,
        openPriceSource: state.openPriceSource || '',
        openPriceTs: state.openPriceTs || 0,
        closePrice: closePrice || null,
        closeSource: state.livePriceSource || '',
        settledAt: Date.now(),
        yesWon: closePrice ? closePrice > beat : null,
        tied: closePrice ? closePrice === beat : null
      });
      await this.state.storage.put(`btc:ticks:${state.roundOpenAt}`, Array.isArray(state.ticks) ? state.ticks.slice(-BTC_TICK_RING_MAX) : []);
    }
    return this.emptyBtcState(round);
  }

  async refreshBtcState(force) {
    const round = currentRound();
    let state = await this.readBtcState(round);
    state = await this.rolloverBtcStateIfNeeded(state, round);
    const now = Date.now();

    const hasKlineOpen = /kline/i.test(String(state.openPriceSource || ''));
    const liveStale = !Number(state.livePrice) || Number(state.livePrice) <= 1000 || now - Number(state.livePriceTs || 0) > BTC_LIVE_REFRESH_MS;
    const needsOpen = !Number(state.openPrice) || Number(state.openPrice) <= 1000 || !hasKlineOpen;
    const [roundOpen, live] = await Promise.all([
      needsOpen ? fetchBtcRoundOpenPriceFast(round) : Promise.resolve(null),
      (force || liveStale) ? fetchBtcPriceFast() : Promise.resolve(null)
    ]);
    if (roundOpen && Number(roundOpen.price) > 1000) {
      const drift = await fetchBtcPrior5mDriftFast(round);
      state.openPrice = Number(roundOpen.price);
      state.openPriceSource = roundOpen.source || 'binance-kline';
      state.openPriceTs = Number(roundOpen.t) || round.openAt;
      state.priceToBeat = projectPriceToBeat(state.openPrice, drift);
      state.priceToBeatSource = state.priceToBeat === state.openPrice ? 'open' : 'projected-5m-drift';
    }
    if (live && Number(live.price) > 1000) {
      state.livePrice = Number(live.price);
      state.livePriceSource = live.source || 'binance';
      state.livePriceTs = now;
      this.appendBtcStateTick(state, state.livePrice, state.livePriceSource, state.livePriceTs);
    }

    if ((!Number(state.openPrice) || Number(state.openPrice) <= 1000) && Number(state.livePrice) > 1000) {
      const drift = await fetchBtcPrior5mDriftFast(round);
      state.openPrice = Number(state.livePrice);
      state.openPriceSource = `${state.livePriceSource || 'live'}-provisional-open`;
      state.openPriceTs = state.livePriceTs || now;
      state.priceToBeat = projectPriceToBeat(state.openPrice, drift);
      state.priceToBeatSource = state.priceToBeat === state.openPrice ? 'open-provisional' : 'projected-5m-drift-provisional';
    }

    if (Number(state.openPrice) > 1000 && (!Number(state.priceToBeat) || Number(state.priceToBeat) <= 1000)) {
      const drift = await fetchBtcPrior5mDriftFast(round);
      state.priceToBeat = projectPriceToBeat(Number(state.openPrice), drift);
      state.priceToBeatSource = state.priceToBeat === Number(state.openPrice) ? 'open' : 'projected-5m-drift';
    }
    if ((!Number(state.livePrice) || Number(state.livePrice) <= 1000) && Number(state.openPrice) > 1000) {
      state.livePrice = Number(state.openPrice);
      state.livePriceSource = state.openPriceSource || 'open-price';
      state.livePriceTs = state.openPriceTs || now;
      this.appendBtcStateTick(state, state.livePrice, state.livePriceSource, state.livePriceTs);
    }

    state.roundOpenAt = round.openAt;
    state.roundCloseAt = round.closeAt;
    await this.writeBtcState(state);
    return state;
  }

  async btcSnapshot(opts = {}) {
    const refresh = opts.refresh !== false;
    const now = Date.now();
    if (!opts.force && this.btcSnapshotCache && now - this.btcSnapshotCacheAt < BTC_DO_SNAPSHOT_CACHE_MS) {
      return this.btcSnapshotCache;
    }
    const state = await this.refreshBtcState(!!opts.force || refresh);
    const round = currentRound();
    const openPrice = Number(state.openPrice) > 1000 ? Number(state.openPrice) : null;
    const priceToBeat = Number(state.priceToBeat) > 1000 ? Number(state.priceToBeat) : openPrice;
    const livePrice = Number(state.livePrice) > 1000 ? Number(state.livePrice) : openPrice;
    const odds = serverComputeBtcOdds(openPrice || 0, livePrice || 0, round.msLeft, priceToBeat || openPrice || 0);
    const payload = {
      ok: true,
      id: round.id,
      marketId: round.id,
      openAt: round.openAt,
      closeAt: round.closeAt,
      msLeft: round.msLeft,
      openPrice,
      priceToBeat,
      priceToBeatSource: state.priceToBeatSource || (priceToBeat && priceToBeat !== openPrice ? 'projected-5m-drift' : 'open'),
      openPriceSource: state.openPriceSource || '',
      openPriceTs: state.openPriceTs || null,
      livePrice,
      livePriceSource: state.livePriceSource || '',
      livePriceTs: state.livePriceTs || null,
      source: state.livePriceSource || state.openPriceSource || '',
      yesPriceNumber: odds.yes,
      noPriceNumber: odds.no,
      deltaPct: odds.deltaPct,
      delta: odds.delta,
      scale: odds.scale,
      ticks: Array.isArray(state.ticks) ? state.ticks.slice(-120) : [],
      canonical: true,
      hub: 'native-market-hub'
    };
    if (Number(payload.livePrice) > 1000) {
      const shouldPublish = !this.lastRealtimeBtcAt
        || now - this.lastRealtimeBtcAt > 1200
        || Math.abs(Number(payload.livePrice) - Number(this.lastRealtimeBtcPrice || 0)) >= 0.5;
      if (shouldPublish) {
        this.lastRealtimeBtcAt = now;
        this.lastRealtimeBtcPrice = Number(payload.livePrice);
        // The push carries the round's pool/quote STATE too, so clients stop polling
        // /markets/state every 60s (one storage read here vs one request per user).
        // Ticks are trimmed for the push - full history comes from GET /btc/round.
        let pushState = null;
        try { pushState = await this.quoteMarket(payload.marketId, cleanProbability(payload.yesPriceNumber)); } catch (_) {}
        const pushPayload = Object.assign({}, payload, { ticks: payload.ticks.slice(-12), marketState: pushState });
        publishRealtimeEvent(this.env, {
          type: 'price.tick',
          public: true,
          channels: ['all', 'price', 'price:btc', 'prediction', 'market:' + payload.marketId],
          marketId: payload.marketId,
          amount: payload.livePrice,
          token: 'BTC',
          title: 'BTC price update',
          message: 'BTC ' + Number(payload.livePrice).toFixed(2) + ' USD',
          silent: true,
          payload: pushPayload
        }).catch(() => {});
      }
    }
    this.btcSnapshotCache = payload;
    this.btcSnapshotCacheAt = Date.now();
    return payload;
  }

  async btcTicks(openAt, since, refresh) {
    const current = currentRound();
    const cleanOpenAt = Number.isFinite(Number(openAt)) && Number(openAt) > 0
      ? Math.floor(Number(openAt) / FIVE_MIN_MS) * FIVE_MIN_MS
      : current.openAt;
    let ticks = [];
    if (cleanOpenAt === current.openAt) {
      const snap = await this.btcSnapshot({ refresh: refresh !== false });
      ticks = Array.isArray(snap.ticks) ? snap.ticks.slice() : [];
    } else {
      ticks = await this.state.storage.get(`btc:ticks:${cleanOpenAt}`) || [];
    }
    const filtered = Number(since) > 0 ? ticks.filter(t => Number(t && t.t) > Number(since)) : ticks;
    return {
      ok: true,
      openAt: cleanOpenAt,
      closeAt: cleanOpenAt + FIVE_MIN_MS,
      ticks: filtered,
      count: filtered.length,
      ts: new Date().toISOString(),
      hub: 'native-market-hub'
    };
  }

  async nativeBaseYesForMarket(marketId, fallbackBaseYes) {
    let baseYes = clampNativeProbability(fallbackBaseYes);
    const marketText = String(marketId == null ? '' : marketId);
    if (marketText.indexOf('ost-btc5m-') === 0) {
      const openAt = Number(marketText.replace('ost-btc5m-', ''));
      const current = currentRound();
      if (Number.isFinite(openAt) && openAt === current.openAt) {
        const round = await this.btcSnapshot({ refresh: true });
        const roundYes = clampNativeProbability(round && round.yesPriceNumber);
        if (roundYes != null && btcRoundHasHotLivePrice(round)) baseYes = roundYes;
      }
    }
    return baseYes == null ? 0.5 : baseYes;
  }

  async quoteMarket(marketId, fallbackBaseYes) {
    const state = await this.readMarket(marketId);
    state.baseYesPrice = await this.nativeBaseYesForMarket(state.marketId, fallbackBaseYes != null ? fallbackBaseYes : state.baseYesPrice);
    state.updatedAt = state.updatedAt ? state.updatedAt : Date.now();
    const quoted = quoteNativeMarketState(state, state.baseYesPrice);
    Object.assign(state, quoted);
    await this.writeMarket(state);
    return publicNativeMarketState(state);
  }

  async recordRecent(record) {
    if (!record) return;
    const bucket = await this.state.storage.get('positions:recent') || [];
    await this.state.storage.put('positions:recent', mergeNewest(bucket, record, POSITION_RECENT_MEMORY_LIMIT));
  }

  async applyPosition(record, fallbackBaseYes) {
    if (!record || !isOstNativeMarketId(record.marketId, record.source)) return null;
    const state = await this.readMarket(record.marketId);
    const positionKey = nativePositionKey(record);
    const previousImpact = state.orders[positionKey] ? state.orders[positionKey] : null;
    if (previousImpact) applyNativeStateDelta(state, previousImpact, -1);
    const nextImpact = nativePositionImpact(record);
    applyNativeStateDelta(state, nextImpact, 1);
    state.orders[positionKey] = nextImpact;
    state.baseYesPrice = await this.nativeBaseYesForMarket(state.marketId, fallbackBaseYes != null ? fallbackBaseYes : state.baseYesPrice);
    state.updatedAt = Date.now();
    const quoted = quoteNativeMarketState(state, state.baseYesPrice);
    Object.assign(state, quoted);
    pruneNativeMarketOrders(state);
    await this.writeMarket(state);
    const flowRecord = recentFlowRecordForPosition(record);
    await this.recordRecent(flowRecord);
    return { marketState: publicNativeMarketState(state), flowRecord: flowRecord !== record ? flowRecord : null };
  }

  async readRecent(marketId, limit) {
    const cleanMarketId = cleanText(marketId || '', 128);
    const rows = await this.state.storage.get('positions:recent') || [];
    const filtered = cleanMarketId ? rows.filter(record => cleanText(record?.marketId || '', 128) === cleanMarketId) : rows;
    return filtered.slice(0, Math.min(200, cleanNumber(limit, 60) || 60));
  }

  async handle(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '') || '/';
    const method = request.method;
    if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

    // Phase 2.2: DEMAND from the realtime hub. While any socket is connected the
    // hub pings this (throttled ~60s); the alarm keeps ticking + publishing only
    // while demand is fresh — server-driven ticks, zero client polling.
    if (path === '/hub/demand' && method === 'POST') {
      await this.state.storage.put('tickDemandAt', Date.now());
      const cur = await this.state.storage.getAlarm();
      if (!cur) await this.state.storage.setAlarm(Date.now() + 500);
      return json({ ok: true, alarm: cur ? 'running' : 'started' });
    }
    if ((path === '/btc/round' || path === '/snapshot') && method === 'GET') {
      const refresh = url.searchParams.get('refresh') !== '0';
      return json(await this.btcSnapshot({ refresh }), 200, { 'cache-control': 'no-store' });
    }

    if (path === '/btc/ticks' && method === 'GET') {
      const refresh = url.searchParams.get('refresh') !== '0';
      return json(await this.btcTicks(url.searchParams.get('openAt'), url.searchParams.get('since'), refresh), 200, { 'cache-control': 'no-store' });
    }

    // The authoritative settled snapshot for one closed round — the REAL close
    // price captured at rollover (see rolloverBtcStateIfNeeded). This is what
    // OSTG prediction settlement reads, so a position settles against the price
    // the market actually closed at, not whatever the price is when resolve runs.
    if (path === '/btc/round-result' && method === 'GET') {
      const openAt = Math.floor(Number(url.searchParams.get('openAt') || 0) / FIVE_MIN_MS) * FIVE_MIN_MS;
      if (!(openAt > 0)) return json({ found: false, error: 'openAt_required' }, 400);
      const rec = await this.state.storage.get(`btc:round:${openAt}`);
      if (rec && Number(rec.closePrice) > 0) return json(Object.assign({ found: true }, rec), 200, { 'cache-control': 'no-store' });
      // FALLBACK (runs in the DO, where Binance fetches are proven to work): if the
      // rollover snapshot is missing/priceless, settle from the deterministic 5m
      // kline close and MEMOIZE it so every later read (and payout) is instant.
      const closeAt = openAt + FIVE_MIN_MS;
      if (Date.now() >= closeAt + 8000) {
        const k = await fetchBtcCloseFromKline(openAt);
        if (k && Number(k.close) > 0) {
          const snap = { openAt, closeAt, closePrice: Number(k.close), closeSource: k.source, settledAt: Date.now(), fallback: true };
          try { await this.state.storage.put(`btc:round:${openAt}`, snap); } catch (_) {}
          return json(Object.assign({ found: true }, snap), 200, { 'cache-control': 'no-store' });
        }
      }
      return json({ found: false, openAt }, 200, { 'cache-control': 'no-store' });
    }

    if (path === '/poke' && method === 'POST') {
      return json(await this.btcSnapshot({ refresh: true, force: true }), 200, { 'cache-control': 'no-store' });
    }

    const stateMatch = path.match(/^\/state\/([^/]+)$/);
    if (stateMatch && method === 'GET') {
      const marketId = decodeURIComponent(stateMatch[1]);
      const baseYes = cleanProbability(url.searchParams.get('baseYes'));
      const state = await this.quoteMarket(marketId, baseYes);
      return json({ ok: true, marketId, state, ts: new Date().toISOString() }, 200, { 'cache-control': 'no-store' });
    }

    if (path === '/position' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json' }, 400); }
      const result = await this.applyPosition(body && body.record, body && body.fallbackBaseYes);
      if (!result) return json({ ok: false, error: 'not_native' }, 400);
      return json(Object.assign({ ok: true }, result), 200, { 'cache-control': 'no-store' });
    }

    if (path === '/recent' && method === 'GET') {
      const marketId = cleanText(url.searchParams.get('marketId') || '', 128);
      const limit = Math.min(200, cleanNumber(url.searchParams.get('limit'), 60) || 60);
      const recent = await this.readRecent(marketId, limit);
      return json({ ok: true, recent, marketId: marketId || null, ts: new Date().toISOString() }, 200, { 'cache-control': 'no-store' });
    }

    return json({ error: 'not_found' }, 404);
  }
}

// The public trade feed row for a ticket write: the ticket itself while it is
// open (a buy), a 'sell' row when it was sold / cashed out — and NOTHING (null)
// when it closed by RESOLUTION (won / lost / settled / refunded). A resolution
// is not a trade: it used to be published as a 'sell' with status 'sold', so
// the Live trades rail showed every lost ticket as a 0-size sell (and, keyed
// by the ticket's own signature, it replaced the ticket's real buy row).
function recentFlowRecordForPosition(record) {
  if (!record || !positionIsClosed(record)) return record;
  if (positionIsResolution(record)) return null;
  const positionKey = nativePositionKey(record);
  const closedAt = cleanNumber(record.cashoutAt, 0) || cleanNumber(record.resolvedAt, 0) || cleanNumber(record.syncedAt, 0) || Date.now();
  const side = String(record.side || '').toUpperCase() === 'NO' ? 'NO' : 'YES';
  const sellPrice = clampNativeProbability(record.sellPrice != null ? record.sellPrice : record.price);
  let yesPrice = clampNativeProbability(record.finalYesPrice != null ? record.finalYesPrice : record.yesPrice);
  let noPrice = clampNativeProbability(record.finalNoPrice != null ? record.finalNoPrice : record.noPrice);
  if (sellPrice != null) {
    if (side === 'NO') {
      noPrice = sellPrice;
      if (yesPrice == null) yesPrice = 1 - sellPrice;
    } else {
      yesPrice = sellPrice;
      if (noPrice == null) noPrice = 1 - sellPrice;
    }
  }
  const selectedPrice = side === 'NO' ? noPrice : yesPrice;
  // A native sell used to post sellValue 0 next to the real payout in
  // cashoutOst: 0 is "missing" when another field holds the paid amount
  // (MK-LABELS-MINOR). A lost ticket (both 0) stays 0, never its stake.
  const positiveOrNull = v => { const n = cleanNumber(v, null); return n != null && n > 0 ? n : null; };
  const lostTicket = String(record.status || record.outcome || '').toLowerCase() === 'lost';
  const sellValue = positiveOrNull(record.sellValue) ?? positiveOrNull(record.cashoutOst)
    ?? (lostTicket ? 0 : null)
    ?? cleanNumber(record.sellValue, null) ?? cleanNumber(record.cashoutOst, null)
    ?? cleanNumber(record.potentialReturn, null) ?? cleanNumber(record.stake, 0);
  const cashoutSig = cleanText(record.cashoutSig || '', 128);
  const relatedPositionId = cleanText(record.id || record.signature || record.sig || positionKey, 128);
  const flowSignature = cashoutSig || relatedPositionId;
  const cashoutPending = !cashoutSig && (record.cashoutPending === true || cleanNumber(record.cashoutOst, 0) > 0 || cleanNumber(record.sellValue, 0) > 0);
  const cashoutVerified = record.cashoutVerified === true;
  return Object.assign({}, record, {
    id: cleanText(`sell:${positionKey}:${closedAt}`, 180),
    signature: flowSignature || null,
    sig: flowSignature || null,
    relatedPositionId,
    flowAction: 'sell',
    tradeAction: 'sell',
    action: 'sell',
    status: 'sold',
    cashoutSig,
    cashoutPending,
    cashoutVerified,
    verificationState: cashoutVerified ? 'verified' : cashoutSig ? 'submitted' : cashoutPending ? 'pending' : 'closed',
    side,
    price: selectedPrice != null ? selectedPrice : record.price,
    yesPrice: yesPrice != null ? yesPrice : record.yesPrice,
    noPrice: noPrice != null ? noPrice : record.noPrice,
    stake: sellValue,
    amount: sellValue,
    sellValue,
    shares: cleanNumber(record.shares, 0),
    ts: new Date(closedAt).toISOString(),
    createdAt: closedAt,
    syncedAt: Date.now()
  });
}

const FAUCET_WELCOME_AMOUNT = 100;
const FAUCET_DAILY_AMOUNT = 1;
const FAUCET_DAILY_MS = 24 * 60 * 60 * 1000;
const FAUCET_RESERVATION_MS = 2 * 60 * 1000;

const STOCK_UNIVERSE = [
  { symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ', sector: 'Technology', currency: 'USD' },
  { symbol: 'MSFT', name: 'Microsoft Corp.', exchange: 'NASDAQ', sector: 'Technology', currency: 'USD' },
  { symbol: 'NVDA', name: 'NVIDIA Corp.', exchange: 'NASDAQ', sector: 'Semiconductors', currency: 'USD' },
  { symbol: 'TSLA', name: 'Tesla Inc.', exchange: 'NASDAQ', sector: 'Automotive', currency: 'USD' },
  { symbol: 'AMZN', name: 'Amazon.com Inc.', exchange: 'NASDAQ', sector: 'Consumer', currency: 'USD' },
  { symbol: 'META', name: 'Meta Platforms Inc.', exchange: 'NASDAQ', sector: 'Technology', currency: 'USD' },
  { symbol: 'GOOGL', name: 'Alphabet Inc.', exchange: 'NASDAQ', sector: 'Technology', currency: 'USD' },
  { symbol: 'AMD', name: 'Advanced Micro Devices', exchange: 'NASDAQ', sector: 'Semiconductors', currency: 'USD' },
  { symbol: 'JPM', name: 'JPMorgan Chase & Co.', exchange: 'NYSE', sector: 'Financials', currency: 'USD' },
  { symbol: 'V', name: 'Visa Inc.', exchange: 'NYSE', sector: 'Payments', currency: 'USD' },
  { symbol: 'KO', name: 'Coca-Cola Co.', exchange: 'NYSE', sector: 'Consumer staples', currency: 'USD' },
  { symbol: 'SPY', name: 'SPDR S&P 500 ETF', exchange: 'NYSE Arca', sector: 'Index ETF', currency: 'USD' },
  { symbol: 'QQQ', name: 'Invesco QQQ Trust', exchange: 'NASDAQ', sector: 'Index ETF', currency: 'USD' },
  { symbol: 'DIA', name: 'SPDR Dow Jones Industrial Average ETF', exchange: 'NYSE Arca', sector: 'Index ETF', currency: 'USD' },
  { symbol: 'NFLX', name: 'Netflix Inc.', exchange: 'NASDAQ', sector: 'Media', currency: 'USD' },
  { symbol: 'ORCL', name: 'Oracle Corp.', exchange: 'NYSE', sector: 'Technology', currency: 'USD' },
  { symbol: 'CRM', name: 'Salesforce Inc.', exchange: 'NYSE', sector: 'Technology', currency: 'USD' },
  { symbol: 'PLTR', name: 'Palantir Technologies', exchange: 'NASDAQ', sector: 'Technology', currency: 'USD' },
  { symbol: 'UBER', name: 'Uber Technologies', exchange: 'NYSE', sector: 'Technology', currency: 'USD' },
  { symbol: 'TSM', name: 'Taiwan Semiconductor ADR', exchange: 'NYSE', sector: 'Semiconductors', currency: 'USD' },
  { symbol: 'ASML', name: 'ASML Holding ADR', exchange: 'NASDAQ', sector: 'Semiconductors', currency: 'USD' },
  { symbol: 'AVGO', name: 'Broadcom Inc.', exchange: 'NASDAQ', sector: 'Semiconductors', currency: 'USD' },
  { symbol: 'MA', name: 'Mastercard Inc.', exchange: 'NYSE', sector: 'Payments', currency: 'USD' },
  { symbol: 'BAC', name: 'Bank of America', exchange: 'NYSE', sector: 'Financials', currency: 'USD' },
  { symbol: 'GS', name: 'Goldman Sachs Group', exchange: 'NYSE', sector: 'Financials', currency: 'USD' },
  { symbol: 'PEP', name: 'PepsiCo Inc.', exchange: 'NASDAQ', sector: 'Consumer staples', currency: 'USD' },
  { symbol: 'MCD', name: 'McDonald’s Corp.', exchange: 'NYSE', sector: 'Consumer', currency: 'USD' },
  { symbol: 'NKE', name: 'Nike Inc.', exchange: 'NYSE', sector: 'Consumer', currency: 'USD' },
  { symbol: 'WMT', name: 'Walmart Inc.', exchange: 'NYSE', sector: 'Retail', currency: 'USD' },
  { symbol: 'DIS', name: 'Walt Disney Co.', exchange: 'NYSE', sector: 'Media', currency: 'USD' },
  { symbol: 'JNJ', name: 'Johnson & Johnson', exchange: 'NYSE', sector: 'Healthcare', currency: 'USD' },
  { symbol: 'PFE', name: 'Pfizer Inc.', exchange: 'NYSE', sector: 'Healthcare', currency: 'USD' },
  { symbol: 'UNH', name: 'UnitedHealth Group', exchange: 'NYSE', sector: 'Healthcare', currency: 'USD' },
  { symbol: 'LLY', name: 'Eli Lilly & Co.', exchange: 'NYSE', sector: 'Healthcare', currency: 'USD' },
  { symbol: 'XOM', name: 'Exxon Mobil Corp.', exchange: 'NYSE', sector: 'Energy', currency: 'USD' },
  { symbol: 'CVX', name: 'Chevron Corp.', exchange: 'NYSE', sector: 'Energy', currency: 'USD' },
  { symbol: 'BA', name: 'Boeing Co.', exchange: 'NYSE', sector: 'Industrials', currency: 'USD' },
  { symbol: 'CAT', name: 'Caterpillar Inc.', exchange: 'NYSE', sector: 'Industrials', currency: 'USD' },
  { symbol: 'COIN', name: 'Coinbase Global', exchange: 'NASDAQ', sector: 'Crypto equities', currency: 'USD' },
  { symbol: 'MSTR', name: 'MicroStrategy Inc.', exchange: 'NASDAQ', sector: 'Crypto equities', currency: 'USD' },
  { symbol: 'HOOD', name: 'Robinhood Markets', exchange: 'NASDAQ', sector: 'Crypto equities', currency: 'USD' },
  { symbol: 'GLD', name: 'SPDR Gold Shares', exchange: 'NYSE Arca', sector: 'Commodity ETF', currency: 'USD' }
];

function normalizeStockSymbol(value) {
  return cleanText(value || '', 16).replace(/[^a-z0-9.-]/gi, '').toUpperCase();
}

function stockMeta(symbol) {
  return STOCK_UNIVERSE.find(item => item.symbol === symbol) || { symbol, name: symbol, exchange: 'US', sector: 'Equity', currency: 'USD' };
}

function stooqSymbol(symbol) {
  return normalizeStockSymbol(symbol).replace(/\./g, '-').toLowerCase() + '.us';
}

function yahooSymbol(symbol) {
  return normalizeStockSymbol(symbol).replace(/\./g, '-');
}

function parseCsvRows(text) {
  return String(text || '').trim().split(/\r?\n/).filter(Boolean).map(line => line.split(',').map(cell => cell.trim()));
}

function parseStockQuoteCsv(text, symbol) {
  const rows = parseCsvRows(text);
  if (rows.length < 2) return null;
  const headers = rows[0].map(h => h.toLowerCase());
  const row = rows[1];
  const get = name => row[headers.indexOf(name)] || '';
  const close = cleanNumber(get('close'));
  const open = cleanNumber(get('open'));
  const high = cleanNumber(get('high'));
  const low = cleanNumber(get('low'));
  if (!Number.isFinite(close) || close <= 0) return null;
  const previous = Number.isFinite(open) && open > 0 ? open : close;
  const change = close - previous;
  const meta = stockMeta(symbol);
  return {
    symbol,
    name: meta.name,
    exchange: meta.exchange,
    sector: meta.sector,
    currency: meta.currency || 'USD',
    price: close,
    open: Number.isFinite(open) ? open : null,
    high: Number.isFinite(high) ? high : null,
    low: Number.isFinite(low) ? low : null,
    volume: cleanNumber(get('volume'), 0) || 0,
    change,
    changePct: previous ? change / previous * 100 : 0,
    asOf: [get('date'), get('time')].filter(Boolean).join(' '),
    source: 'stooq-public'
  };
}

async function fetchYahooStockQuote(clean) {
  const response = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(clean))}?range=1d&interval=5m&includePrePost=false`, {
    headers: { accept: 'application/json', 'user-agent': 'OST-Stock-Mirror/1.0' },
    cf: { cacheTtl: 20, cacheEverything: true }
  });
  if (!response.ok) return null;
  let payload = null;
  try { payload = await response.json(); } catch (_) { return null; }
  const result = payload && payload.chart && Array.isArray(payload.chart.result) ? payload.chart.result[0] : null;
  const yahooMeta = result && result.meta ? result.meta : null;
  const price = cleanNumber(yahooMeta && yahooMeta.regularMarketPrice);
  if (!Number.isFinite(price) || price <= 0) return null;
  const previous = cleanNumber(yahooMeta.chartPreviousClose != null ? yahooMeta.chartPreviousClose : yahooMeta.previousClose) || price;
  const change = price - previous;
  const meta = stockMeta(clean);
  return {
    symbol: clean,
    name: meta.name,
    exchange: meta.exchange,
    sector: meta.sector,
    currency: (yahooMeta && yahooMeta.currency) || meta.currency || 'USD',
    price,
    open: cleanNumber(yahooMeta.regularMarketOpen) || null,
    high: cleanNumber(yahooMeta.regularMarketDayHigh) || null,
    low: cleanNumber(yahooMeta.regularMarketDayLow) || null,
    volume: cleanNumber(yahooMeta.regularMarketVolume, 0) || 0,
    change,
    changePct: previous ? change / previous * 100 : 0,
    asOf: yahooMeta.regularMarketTime ? new Date(Number(yahooMeta.regularMarketTime) * 1000).toISOString() : new Date().toISOString(),
    source: 'yahoo-chart-public'
  };
}

async function fetchStockQuote(symbol) {
  const clean = normalizeStockSymbol(symbol);
  if (!clean) return null;
  // Yahoo first — Stooq started blocking Cloudflare egress (empty CSV/451),
  // which left the whole stock mirror without live prices.
  try {
    const yahoo = await fetchYahooStockQuote(clean);
    if (yahoo) return yahoo;
  } catch (_) {}
  const response = await fetch(`https://stooq.com/q/l/?s=${encodeURIComponent(stooqSymbol(clean))}&f=sd2t2ohlcv&h&e=csv`, {
    headers: { accept: 'text/csv', 'user-agent': 'OST-Stock-Mirror/1.0' },
    cf: { cacheTtl: 20, cacheEverything: true }
  });
  if (!response.ok) return null;
  return parseStockQuoteCsv(await response.text(), clean);
}

async function fetchStockHistory(symbol) {
  const clean = normalizeStockSymbol(symbol);
  if (!clean) return { history: [], source: 'none' };

  const chartResponse = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(clean))}?range=1y&interval=1d&includePrePost=false`, {
    headers: { accept: 'application/json', 'user-agent': 'OST-Stock-Mirror/1.0' },
    cf: { cacheTtl: 60 * 15, cacheEverything: true }
  });
  if (chartResponse.ok) {
    try {
      const payload = await chartResponse.json();
      const result = payload && payload.chart && Array.isArray(payload.chart.result) ? payload.chart.result[0] : null;
      const timestamps = result && Array.isArray(result.timestamp) ? result.timestamp : [];
      const quote = result && result.indicators && Array.isArray(result.indicators.quote) ? result.indicators.quote[0] : null;
      const history = timestamps.map((timestamp, index) => ({
        date: new Date(Number(timestamp) * 1000).toISOString().slice(0, 10),
        open: cleanNumber(quote && quote.open && quote.open[index]),
        high: cleanNumber(quote && quote.high && quote.high[index]),
        low: cleanNumber(quote && quote.low && quote.low[index]),
        close: cleanNumber(quote && quote.close && quote.close[index]),
        volume: cleanNumber(quote && quote.volume && quote.volume[index], 0) || 0
      })).filter(point => point.date && Number.isFinite(point.close)).slice(-260);
      if (history.length) return { history, source: 'yahoo-chart-public' };
    } catch (_) {}
  }

  const csvResponse = await fetch(`https://stooq.com/q/d/l/?s=${encodeURIComponent(stooqSymbol(clean))}&i=d`, {
    headers: { accept: 'text/csv', 'user-agent': 'OST-Stock-Mirror/1.0' },
    cf: { cacheTtl: 60 * 15, cacheEverything: true }
  });
  if (!csvResponse.ok) return { history: [], source: 'unavailable' };
  const rows = parseCsvRows(await csvResponse.text());
  if (rows.length < 2) return { history: [], source: 'unavailable' };
  const headers = rows[0].map(h => h.toLowerCase());
  const idx = name => headers.indexOf(name);
  const history = rows.slice(1).map(row => ({
    date: row[idx('date')] || '',
    open: cleanNumber(row[idx('open')]),
    high: cleanNumber(row[idx('high')]),
    low: cleanNumber(row[idx('low')]),
    close: cleanNumber(row[idx('close')]),
    volume: cleanNumber(row[idx('volume')], 0) || 0
  })).filter(point => point.date && Number.isFinite(point.close)).slice(-260);
  return { history, source: history.length ? 'stooq-public' : 'unavailable' };
}

async function recordStockWalletEvent(env, order) {
  if (!env.OST_KV || !order || !order.wallet) return;
  const record = {
    id: order.id,
    wallet: order.wallet,
    kind: 'stock-mirror-order',
    amount: cleanNumber(order.ostStake, 0) || 0,
    sig: cleanText(order.signature || '', 128),
    source: 'stock-mirror',
    label: `${order.side.toUpperCase()} ${order.symbol} stock mirror`,
    token: 'OST',
    marketId: order.symbol,
    title: order.name,
    side: order.side,
    price: order.price,
    potentialReturn: order.notionalUsd,
    ts: order.createdAt,
    syncedAt: Date.now()
  };
  await recordBucketUpdate(env, `wallet:events:${record.wallet}`, bucket => ({ value: mergeWalletEvent(bucket, record, 300) }));
}

function normalizeFaucetWallet(value) {
  const wallet = cleanText(value || '', 64);
  return isLikelySolanaAddress(wallet) ? wallet : '';
}

function publicFaucetState(record, now = Date.now()) {
  const state = record || {};
  const welcomeClaimedAt = cleanNumber(state.welcomeClaimedAt, 0) || 0;
  const lastDailyClaimAt = cleanNumber(state.lastDailyClaimAt || welcomeClaimedAt, 0) || 0;
  const nextDailyClaimAt = welcomeClaimedAt ? lastDailyClaimAt + FAUCET_DAILY_MS : 0;
  // A reservation that is PAYING never expires (SRV-1): it is only finalized
  // (paid or released) once the payout's on-chain outcome is known.
  const pending = state.pendingReservation && (state.pendingReservation.paying || state.pendingReservation.expiresAt > now)
    ? state.pendingReservation
    : null;
  return {
    wallet: cleanText(state.wallet || '', 64),
    welcomeClaimed: welcomeClaimedAt > 0,
    welcomeClaimedAt,
    welcomeAmount: cleanNumber(state.welcomeAmount, 0) || 0,
    lastDailyClaimAt,
    nextDailyClaimAt,
    dailyReady: welcomeClaimedAt > 0 && now >= nextDailyClaimAt,
    dailyClaimCount: cleanNumber(state.dailyClaimCount, 0) || 0,
    totalClaimed: cleanNumber(state.totalClaimed, 0) || 0,
    lastSignature: cleanText(state.lastSignature || '', 128),
    lastReservationId: cleanText(state.lastReservationId || '', 80),
    updatedAt: cleanNumber(state.updatedAt, 0) || 0,
    // FCT-3 / SRV-1: what the client needs to show "Confirming your claim…"
    // honestly instead of guessing.
    reservedAt: pending ? (cleanNumber(pending.reservedAt, 0) || 0) : 0,
    paying: !!(pending && pending.paying),
    payingAt: pending ? (cleanNumber(pending.payingAt, 0) || 0) : 0,
    pendingSignature: pending ? cleanText(pending.sig || '', 128) : '',
    pendingReservation: pending ? {
      id: cleanText(pending.id || '', 80),
      kind: cleanText(pending.kind || '', 16),
      amount: cleanNumber(pending.amount, 0) || 0,
      expiresAt: cleanNumber(pending.expiresAt, 0) || 0,
      reservedAt: cleanNumber(pending.reservedAt, 0) || 0,
      paying: !!pending.paying,
      payingAt: cleanNumber(pending.payingAt, 0) || 0,
      sig: cleanText(pending.sig || '', 128)
    } : null
  };
}

function faucetWalletKey(wallet) {
  return `faucet:v1:wallet:${wallet}`;
}

async function recordFaucetWalletEvent(env, event) {
  if (!env.OST_KV || !event || !event.wallet) return;
  // SRV-A1: the claim's identity is its SIGNATURE — the same key the client
  // records it under — so the FaucetGate's copy and the client's copy are one
  // row on every device. The reservation id is kept as its own field.
  const sig = cleanText(event.sig || event.signature || '', 128);
  const record = {
    id: cleanText(sig || event.id || crypto.randomUUID(), 160),
    wallet: cleanText(event.wallet, 64),
    kind: cleanText(event.kind || 'faucet-claim', 48),
    amount: cleanNumber(event.amount, 0) || 0,
    sig,
    reservationId: cleanText(event.reservationId || (sig ? event.id : '') || '', 80),
    source: 'faucet-gate',
    label: cleanText(event.label || 'OST faucet claim', 200),
    token: 'OST',
    ts: cleanNumber(event.ts, Date.now()) || Date.now(),
    syncedAt: Date.now()
  };
  await recordBucketUpdate(env, `wallet:events:${record.wallet}`, bucket => ({ value: mergeWalletEvent(bucket, record, 300) }));
}

// ── SRV-1: the faucet can never report failure after paying, and a claim
// slot can never be paid twice ─────────────────────────────────────────────
// The payout id is DETERMINISTIC per claim slot: the welcome grant has exactly
// one id per wallet forever, each daily claim one id per wallet per day index.
// PayoutGate dedupes by that id (regardless of amount) and additionally
// refuses a second welcome under ANY id, so a retry, a Durable Object reset or
// a fresh reservation can only ever resume the same payout.
function faucetPayoutId(wallet, kind, reservedAt) {
  return kind === 'welcome'
    ? 'faucet-welcome-' + wallet
    : 'faucet-daily-' + wallet + '-' + Math.floor((Number(reservedAt) || Date.now()) / FAUCET_DAILY_MS);
}
const FAUCET_RECONCILE_AFTER_MS = 10 * 1000;   // a paying claim older than this gets its outcome checked
const FAUCET_DRIVE_AFTER_MS = 25 * 1000;       // the alarm re-drives (idempotently) a claim older than this
const FAUCET_ALARM_MS = 30 * 1000;
const FAUCET_WELCOME_RECHECK_MS = 10 * 60 * 1000;
const FAUCET_PAYING_PREFIX = 'faucet:v1:paying:';
// PayoutGate answers that mean NOTHING was broadcast (or it landed and failed):
// the reservation is released and the user may simply try again.
const FAUCET_RELEASE_CODES = new Set([
  'invalid_wallet', 'invalid_amount', 'invalid_json', 'insufficient_pool', 'cap_exceeded', 'solvency_cap',
  'reserve_protected', 'simulation_failed', 'blockhash_expired', 'rpc_unavailable', 'balance_unknown',
  'gate_reset', 'payout_gate_not_configured', 'tx_failed', 'payout_id_conflict', 'daily_global_cap',
  'insufficient_pool_sol', 'server_only_kind',
  // An earlier (legacy) welcome whose outcome could not be established: end
  // the claim with PayoutGate's honest message instead of re-driving forever.
  'needs_support'
]);
function faucetWaitText(ms) {
  const m = Math.max(1, Math.ceil(ms / 60000));
  const h = Math.floor(m / 60);
  return h > 0 ? (h + 'h ' + (m % 60) + 'm') : (m + 'm');
}

export class FaucetGate {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  // Each handler locks only its own short read/decide/write sections; the
  // on-chain payout (via PayoutGate) runs unlocked in between. Anything that
  // escapes becomes a readable, CORS-enabled 503 — never an opaque error.
  async fetch(request) {
    try {
      return await this.handle(request);
    } catch (err) {
      return json({ ok: false, error: 'gate_reset', code: 'gate_reset', retryable: true, message: 'The faucet service restarted mid-request. If you were claiming, check your balance — a retry never pays twice.', detail: String((err && err.message) || err).slice(0, 160) }, 503, { 'cache-control': 'no-store' });
    }
  }

  // Never expires a PAYING reservation (its payout may have landed); only an
  // un-started one past its expiry is dropped.
  async readWallet(wallet) {
    const raw = await this.state.storage.get(faucetWalletKey(wallet));
    const now = Date.now();
    const record = Object.assign({ wallet }, raw || {});
    const p = record.pendingReservation;
    if (p && !p.paying && p.expiresAt <= now) {
      delete record.pendingReservation;
      await this.state.storage.put(faucetWalletKey(wallet), record);
    }
    return record;
  }

  async writeWallet(wallet, record) {
    await this.state.storage.put(faucetWalletKey(wallet), record);
  }

  async scheduleAlarm(at) {
    try {
      const cur = await this.state.storage.getAlarm();
      if (!cur || cur > at) await this.state.storage.setAlarm(at);
    } catch (_) {}
  }

  payoutGateStub() {
    if (!this.env.PAYOUT_GATE || !this.env.INTERNAL_MUTATION_KEY) throw new Error('payout_gate_not_configured');
    return this.env.PAYOUT_GATE.get(this.env.PAYOUT_GATE.idFromName('global'));
  }

  // -> { status: 'confirmed'|'pending'|'failed'|'unknown'|'not_found'|'needs_support', sig, createdAt }
  // The record must be a FAUCET payout to THIS wallet: a payout record under
  // a faucet id that belongs to another wallet or another kind is treated as
  // not found, never as this wallet's claim (review: a squatted
  // 'faucet-welcome-<victim>' record marked the victim's welcome as paid).
  async payoutStatus(payoutId, wallet) {
    try {
      const r = await this.payoutGateStub().fetch('https://payout-gate/wallet/payout/status/' + encodeURIComponent(payoutId), { method: 'GET' });
      const j = await r.json().catch(() => null);
      if (r.status === 404) return { status: 'not_found' };
      if (!j || !j.ok) return { status: 'unknown' };
      if (wallet && j.wallet && String(j.wallet) !== String(wallet)) return { status: 'not_found', foreign: true };
      if (j.kind && String(j.kind) !== 'ost-new-here') return { status: 'not_found', foreign: true };
      if (j.origin && String(j.origin) !== 'server') return { status: 'not_found', foreign: true };
      return { status: String(j.status || 'unknown'), sig: String(j.sig || ''), createdAt: Number(j.createdAt) || 0, payoutId: j.legacyPayoutId || payoutId };
    } catch (_) {
      return { status: 'unknown' };
    }
  }

  // Ask PayoutGate to pay this reservation. Idempotent by payoutId, so calling
  // it again for the same reservation can only resume the same payout.
  //   { outcome: 'paid'|'pending'|'released'|'already'|'unknown', sig?, code?, message?, httpStatus? }
  async drivePayout(wallet, pending) {
    const amount = pending.amount;
    const payoutId = pending.payoutId || ('faucet-' + pending.id);
    try {
      const memo = JSON.stringify({ k: 'ost-new-here', kind: pending.kind, amount, wallet, reservation: pending.id, t: pending.reservedAt || Date.now() });
      const pr = await this.payoutGateStub().fetch('https://payout-gate/wallet/payout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-ost-internal': this.env.INTERNAL_MUTATION_KEY },
        body: JSON.stringify({ wallet, amountOst: amount, memo, payoutId })
      });
      const pj = (await pr.json().catch(() => null)) || {};
      const code = String(pj.code || pj.error || '');
      if (pr.ok && pj.ok && pj.sig) return { outcome: pj.pending ? 'pending' : 'paid', sig: String(pj.sig) };
      if (code === 'already_paid') return { outcome: 'already', sig: String(pj.sig || ''), message: pj.message };
      if (code === 'claim_in_progress') return { outcome: 'pending', sig: '' };
      if (FAUCET_RELEASE_CODES.has(code) || FAUCET_RELEASE_CODES.has(String(pj.error || ''))) {
        return { outcome: 'released', code: code || 'payout_failed', message: String(pj.message || code || 'Payout refused').slice(0, 240), httpStatus: pr.status, retryable: !!pj.retryable };
      }
      return { outcome: 'unknown', code: code || ('http_' + pr.status), sig: String(pj.sig || '') };
    } catch (err) {
      // A thrown stub call (PayoutGate reset) may or may not have broadcast.
      return { outcome: 'unknown', code: 'gate_reset', message: String((err && err.message) || err).slice(0, 160) };
    }
  }

  // Record a paid claim on the wallet record (no double counting on repeats).
  applyClaim(record, pending, sig, at) {
    const amount = cleanNumber(pending.amount, 0) || 0;
    if (pending.kind === 'welcome') {
      if (!record.welcomeClaimedAt) {
        record.totalClaimed = (cleanNumber(record.totalClaimed, 0) || 0) + amount;
        record.welcomeClaimedAt = at;
        record.welcomeAmount = record.welcomeAmount || amount;
        record.lastDailyClaimAt = record.lastDailyClaimAt || at;
      }
    } else if (record.lastReservationId !== pending.id) {
      record.totalClaimed = (cleanNumber(record.totalClaimed, 0) || 0) + amount;
      record.lastDailyClaimAt = at;
      record.dailyClaimCount = (cleanNumber(record.dailyClaimCount, 0) || 0) + 1;
    }
    record.lastSignature = sig || record.lastSignature || '';
    record.lastReservationId = pending.id;
    record.lastAmount = amount;
    record.updatedAt = at;
  }

  // Step C: turn a payout outcome into the wallet record + the HTTP answer.
  async finalize(wallet, pending, res) {
    let response = null;
    let paidEvent = null;
    try {
      response = await this.state.blockConcurrencyWhile(async () => {
        const record = await this.readWallet(wallet);
        const fin = Date.now();
        const cur = record.pendingReservation;
        const sameRes = !!(cur && cur.id === pending.id);
        if (record.lastReservationId === pending.id && res.outcome !== 'released') {
          return json({ ok: true, sig: record.lastSignature || res.sig || '', amount: record.lastAmount || pending.amount, kind: pending.kind, state: publicFaucetState(record, fin), idempotent: true }, 200, { 'cache-control': 'no-store' });
        }
        if (res.outcome === 'paid') {
          // Recorded as paid EVEN IF the reservation was meanwhile released:
          // the money moved, so the slot is used.
          this.applyClaim(record, pending, res.sig, fin);
          if (sameRes) delete record.pendingReservation;
          await this.writeWallet(wallet, record);
          await this.state.storage.delete(FAUCET_PAYING_PREFIX + wallet);
          paidEvent = { record, fin };
          return json({ ok: true, sig: res.sig, amount: pending.amount, kind: pending.kind, state: publicFaucetState(record, fin) }, 200, { 'cache-control': 'no-store' });
        }
        if (res.outcome === 'already') {
          // The welcome was paid earlier under another id: repair the record.
          if (pending.kind === 'welcome' && !record.welcomeClaimedAt) {
            record.welcomeClaimedAt = fin; record.welcomeAmount = record.welcomeAmount || pending.amount;
            record.lastDailyClaimAt = record.lastDailyClaimAt || fin;
            record.totalClaimed = (cleanNumber(record.totalClaimed, 0) || 0) + (cleanNumber(pending.amount, 0) || 0);
            if (res.sig) record.lastSignature = res.sig;
          }
          if (sameRes) delete record.pendingReservation;
          record.updatedAt = fin;
          await this.writeWallet(wallet, record);
          await this.state.storage.delete(FAUCET_PAYING_PREFIX + wallet);
          return json({ ok: false, error: 'already_claimed', code: 'already_paid', sig: res.sig || '', message: res.message || 'This wallet already received its 100 OST welcome.', state: publicFaucetState(record, fin) }, 409, { 'cache-control': 'no-store' });
        }
        if (res.outcome === 'released') {
          if (sameRes) delete record.pendingReservation;
          record.updatedAt = fin;
          await this.writeWallet(wallet, record);
          await this.state.storage.delete(FAUCET_PAYING_PREFIX + wallet);
          const status = res.httpStatus >= 400 && res.httpStatus < 600 ? res.httpStatus : 503;
          const inner = String(res.message || 'The payout was refused.')
            .replace(/\s*[—-]\s*nothing was sent,\s*/ig, ' — ')
            .replace(/\s*nothing was sent[,.]?\s*/ig, ' ').trim();
          const msg = 'Nothing was sent. ' + inner + (/try again|contact support/i.test(inner) ? '' : ' You can try again.');
          return json({ ok: false, error: 'payout_failed', code: res.code || 'payout_failed', message: msg, retryable: res.retryable !== false, state: publicFaucetState(record, fin) }, status, { 'cache-control': 'no-store' });
        }
        // pending / unknown: keep the reservation PAYING; remember the sig.
        if (sameRes) {
          if (res.sig) cur.sig = res.sig;
          cur.lastCheckAt = fin;
          record.pendingReservation = cur;
          record.updatedAt = fin;
          await this.writeWallet(wallet, record);
        }
        return json({ ok: true, pending: true, reservationId: pending.id, sig: res.sig || (cur && cur.sig) || '', amount: pending.amount, kind: pending.kind, message: 'Confirming your claim on Solana — this usually takes a few seconds. A retry never pays twice.', state: publicFaucetState(record, fin) }, 202, { 'cache-control': 'no-store' });
      });
    } catch (err) {
      // Storage failed AFTER the outcome was known. If it was paid, say so —
      // the alarm / next read repairs the record from PayoutGate.
      if (res.outcome === 'paid') return json({ ok: true, sig: res.sig, amount: pending.amount, kind: pending.kind, state: null, note: 'paid; record repair pending' }, 200, { 'cache-control': 'no-store' });
      return json({ ok: true, pending: true, reservationId: pending.id, sig: res.sig || '', amount: pending.amount, kind: pending.kind, message: 'Confirming your claim on Solana. A retry never pays twice.', state: null }, 202, { 'cache-control': 'no-store' });
    }
    if (paidEvent) {
      const { record, fin } = paidEvent;
      // The activity row is written AFTER the answer (the claiming tab records
      // the same claim itself, under the same signature): its store round
      // trips (D1 read + compare-and-swap, KV + R2 copies) no longer sit
      // between the paid transfer and "100 OST arrived".
      try {
        const write = recordFaucetWalletEvent(this.env, {
          id: res.sig || pending.id, reservationId: pending.id, wallet,
          kind: pending.kind === 'welcome' ? 'faucet-welcome' : 'faucet-daily',
          amount: pending.amount, sig: res.sig,
          label: pending.kind === 'welcome' ? '100 OST head start' : 'Daily 1 OST faucet',
          ts: fin
        }).catch(() => {});
        if (this.state && typeof this.state.waitUntil === 'function') this.state.waitUntil(write);
      } catch (_) {}
      try {
        const state = publicFaucetState(record, fin);
        // One claim = one notice. The claiming tab already shows "<n> OST
        // arrived" under the notice id 'faucet-<wallet[0..8]>'; this echo uses
        // the same wording (so the receipt de-dupe matches it) and carries that
        // id + the signature, so a tab can update its own notice instead of
        // stacking a second one.
        publishRealtimeEvent(this.env, {
          type: 'faucet.claim', public: true,
          channels: ['all', 'faucet', walletChannelForRealtime(wallet)],
          wallet, amount: pending.amount, token: 'OST',
          title: 'Faucet claim confirmed',
          message: pending.amount + ' OST arrived — ' + (pending.kind === 'welcome' ? 'free devnet head start' : 'daily devnet claim'),
          payload: { state, reservationId: pending.id, signature: res.sig, kind: pending.kind, notifyId: 'faucet-' + String(wallet).slice(0, 8) }
        }).catch(() => {});
      } catch (_) {}
    }
    return response;
  }

  // Bring a PAYING reservation to its real outcome. drive=true re-POSTs the
  // payout (idempotent by payoutId); otherwise only reads PayoutGate's status.
  async reconcileWallet(wallet, opts = {}) {
    const record = await this.readWallet(wallet);
    const p = record.pendingReservation;
    if (!p || !p.paying) return record;
    const age = Date.now() - (cleanNumber(p.payingAt, 0) || cleanNumber(p.reservedAt, 0) || 0);
    if (!opts.force && age < FAUCET_RECONCILE_AFTER_MS) return record;
    let res;
    if (opts.drive && age >= FAUCET_DRIVE_AFTER_MS) {
      res = await this.drivePayout(wallet, p);
    } else {
      const st = await this.payoutStatus(p.payoutId || ('faucet-' + p.id), wallet);
      if (st.status === 'confirmed') res = { outcome: 'paid', sig: st.sig };
      else if (st.status === 'failed') res = { outcome: 'released', code: 'tx_failed', message: 'the payout never landed.', httpStatus: 409, retryable: true };
      // PayoutGate never saw it (the commit died before reaching it): re-drive
      // it — idempotent by payoutId, so this can only ever be the one payout.
      else if (st.status === 'not_found' && age >= FAUCET_DRIVE_AFTER_MS) res = await this.drivePayout(wallet, p);
      else res = { outcome: 'pending', sig: st.sig || '' };
    }
    if (res.outcome === 'paid' || res.outcome === 'released' || res.outcome === 'already') {
      await this.finalize(wallet, p, res);
    } else {
      // Still paying: make sure the alarm will finish it even if nobody asks
      // again (covers reservations from the previous worker, which were never
      // indexed, and a reset between Step A and the alarm being set).
      try {
        await this.state.storage.put(FAUCET_PAYING_PREFIX + wallet, { reservationId: p.id, since: cleanNumber(p.payingAt, 0) || Date.now() });
        await this.scheduleAlarm(Date.now() + FAUCET_ALARM_MS);
      } catch (_) {}
    }
    return await this.readWallet(wallet);
  }

  // OPS-2 auto-repair: a wallet whose welcome was paid but never recorded
  // (paid before the deterministic id existed) is recognised from PayoutGate.
  async repairWelcome(wallet, record, force) {
    if (record.welcomeClaimedAt) return { record, status: 'claimed' };
    const now = Date.now();
    // "Not paid" answers are remembered IN MEMORY only, so reading the state
    // of an arbitrary address never writes storage.
    if (!this._welcomeChecked) this._welcomeChecked = new Map();
    const checkedAt = this._welcomeChecked.get(wallet) || cleanNumber(record.welcomeCheckedAt, 0) || 0;
    if (!force && checkedAt && now - checkedAt < FAUCET_WELCOME_RECHECK_MS) return { record, status: 'cached' };
    const st = await this.payoutStatus('faucet-welcome-' + wallet, wallet);
    if (st.status !== 'confirmed') {
      if (st.status === 'not_found' || st.status === 'failed') {
        if (this._welcomeChecked.size > 5000) this._welcomeChecked.clear();
        this._welcomeChecked.set(wallet, now);
      }
      return { record, status: st.status };
    }
    this._welcomeChecked.delete(wallet);
    const fixed = await this.state.blockConcurrencyWhile(async () => {
      const rec = await this.readWallet(wallet);
      if (rec.welcomeClaimedAt) return rec;
      const at = st.createdAt || now;
      rec.welcomeClaimedAt = at;
      rec.welcomeAmount = rec.welcomeAmount || FAUCET_WELCOME_AMOUNT;
      rec.lastDailyClaimAt = rec.lastDailyClaimAt || at;
      rec.totalClaimed = (cleanNumber(rec.totalClaimed, 0) || 0) + FAUCET_WELCOME_AMOUNT;
      rec.lastSignature = st.sig || rec.lastSignature || '';
      rec.welcomeRepairedFrom = st.payoutId || '';
      rec.updatedAt = now;
      await this.writeWallet(wallet, rec);
      return rec;
    });
    return { record: fixed, status: st.status };
  }

  async alarm() {
    let remaining = 0;
    let list;
    try { list = await this.state.storage.list({ prefix: FAUCET_PAYING_PREFIX, limit: 50 }); }
    catch (_) { await this.scheduleAlarm(Date.now() + FAUCET_ALARM_MS); return; }
    for (const [key] of list) {
      const wallet = key.slice(FAUCET_PAYING_PREFIX.length);
      try {
        const rec = await this.reconcileWallet(wallet, { force: true, drive: true });
        if (rec.pendingReservation && rec.pendingReservation.paying) remaining++;
        else if (!rec.pendingReservation || !rec.pendingReservation.paying) await this.state.storage.delete(key);
      } catch (_) { remaining++; }
    }
    if (remaining || list.size >= 50) await this.scheduleAlarm(Date.now() + FAUCET_ALARM_MS);
  }

  async handle(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '') || '/';
    const method = request.method;
    if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

    const stateMatch = path.match(/^\/faucet\/v1\/state\/([^/]+)$/);
    if (stateMatch && method === 'GET') {
      const wallet = normalizeFaucetWallet(decodeURIComponent(stateMatch[1]));
      if (!wallet) return json({ error: 'invalid_wallet', code: 'invalid_wallet', message: 'That is not a valid Solana wallet address.' }, 400);
      let record = await this.reconcileWallet(wallet);
      if (!record.welcomeClaimedAt && !record.pendingReservation) record = (await this.repairWelcome(wallet, record, false)).record;
      return json({ ok: true, state: publicFaucetState(record) }, 200, { 'cache-control': 'no-store' });
    }

    if (path === '/faucet/v1/reserve' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json', code: 'invalid_json', message: 'Request body must be JSON.' }, 400); }
      const wallet = normalizeFaucetWallet(body && body.wallet);
      if (!wallet) return json({ error: 'invalid_wallet', code: 'invalid_wallet', message: 'That is not a valid Solana wallet address.' }, 400);
      // Unlocked: settle any paying claim, and recognise an already-paid welcome.
      let pre = await this.reconcileWallet(wallet, { force: true });
      let welcomeStatus = '';
      if (!pre.welcomeClaimedAt && !pre.pendingReservation) {
        const rw = await this.repairWelcome(wallet, pre, true);
        pre = rw.record; welcomeStatus = rw.status;
      }
      return await this.state.blockConcurrencyWhile(async () => {
        const now = Date.now();
        const record = await this.readWallet(wallet);
        const current = publicFaucetState(record, now);
        if (current.pendingReservation) {
          return json({ ok: false, error: 'claim_in_progress', code: 'claim_in_progress', message: current.paying ? 'Your claim is being paid — confirming on Solana.' : 'A claim is already in progress for this wallet.', state: current }, 409, { 'cache-control': 'no-store' });
        }
        if (!current.welcomeClaimed && welcomeStatus === 'pending') {
          return json({ ok: false, error: 'claim_in_progress', code: 'claim_in_progress', message: 'Your 100 OST welcome is already on its way — confirming on Solana.', state: current }, 409, { 'cache-control': 'no-store' });
        }
        let kind = 'welcome';
        let amount = FAUCET_WELCOME_AMOUNT;
        if (current.welcomeClaimed) {
          if (!current.dailyReady) {
            const waitMs = Math.max(0, current.nextDailyClaimAt - now);
            return json({ ok: false, error: 'cooldown', code: 'daily_cooldown', nextAt: current.nextDailyClaimAt, nextDailyClaimAt: current.nextDailyClaimAt, message: 'Next free OST in ' + faucetWaitText(waitMs) + '.', state: current }, 409, { 'cache-control': 'no-store' });
          }
          kind = 'daily';
          amount = FAUCET_DAILY_AMOUNT;
        }
        const reservation = {
          id: crypto.randomUUID(),
          wallet,
          kind,
          amount,
          reservedAt: now,
          expiresAt: now + FAUCET_RESERVATION_MS,
          payoutId: faucetPayoutId(wallet, kind, now)
        };
        record.pendingReservation = reservation;
        record.updatedAt = now;
        await this.writeWallet(wallet, record);
        await this.state.storage.put(`faucet:v1:reservation:${reservation.id}`, reservation);
        return json({ ok: true, reservationId: reservation.id, kind, amount, expiresAt: reservation.expiresAt, payoutId: reservation.payoutId, state: publicFaucetState(record, now) }, 200, { 'cache-control': 'no-store' });
      });
    }

    if (path === '/faucet/v1/commit' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json', code: 'invalid_json', message: 'Request body must be JSON.' }, 400); }
      const wallet = normalizeFaucetWallet(body && body.wallet);
      const reservationId = cleanText(body && body.reservationId, 80);
      if (!wallet || !reservationId) return json({ error: 'missing_fields', code: 'missing_fields', required: ['wallet', 'reservationId'], message: 'wallet and reservationId are required.' }, 400);

      // ── Step A (locked, fast): validate and mark the reservation PAYING. A
      // re-commit of a reservation that is already paying RESUMES it (same
      // payoutId), it never starts a second payout.
      const decided = await this.state.blockConcurrencyWhile(async () => {
        const now = Date.now();
        const record = await this.readWallet(wallet);
        if (record.lastReservationId === reservationId) {
          return { response: json({ ok: true, sig: record.lastSignature || '', amount: record.lastAmount || 0, state: publicFaucetState(record, now), idempotent: true }, 200, { 'cache-control': 'no-store' }) };
        }
        const pending = record.pendingReservation;
        if (!pending || pending.id !== reservationId) return { response: json({ ok: false, error: 'reservation_not_active', code: 'reservation_not_active', message: 'This claim is no longer active — start a new claim.', state: publicFaucetState(record, now) }, 409, { 'cache-control': 'no-store' }) };
        if (!pending.paying && pending.expiresAt <= now) {
          delete record.pendingReservation;
          await this.writeWallet(wallet, record);
          return { response: json({ ok: false, error: 'reservation_expired', code: 'reservation_expired', message: 'This claim expired before it was confirmed — start a new claim.', state: publicFaucetState(record, now) }, 409, { 'cache-control': 'no-store' }) };
        }
        // Reservations made by the previous worker keep their old payout id so
        // any payout already in flight for them is resumed, not duplicated.
        if (!pending.payoutId) pending.payoutId = 'faucet-' + reservationId;
        if (!pending.paying) { pending.paying = true; pending.payingAt = now; }
        pending.attempts = (cleanNumber(pending.attempts, 0) || 0) + 1;
        record.pendingReservation = pending; record.updatedAt = now;
        await this.writeWallet(wallet, record);
        await this.state.storage.put(FAUCET_PAYING_PREFIX + wallet, { reservationId, since: pending.payingAt });
        // The alarm finishes the claim even if THIS request dies mid-payout.
        // Set inside the same locked section as the PAYING mark, so there is no
        // window where a claim is paying with no alarm to finish it.
        await this.scheduleAlarm(now + FAUCET_ALARM_MS);
        return { pending: Object.assign({}, pending) };
      });
      if (decided.response) return decided.response;

      // ── Step B (UNLOCKED, slow): the SERVER pays the RESERVATION's amount
      // through PayoutGate, idempotent by the claim slot's payoutId.
      let res = await this.drivePayout(wallet, decided.pending);
      // The PayoutGate call died after it may have broadcast (gate_reset): ask
      // for the record once, so the 202 carries the signature (contract C4 —
      // and a client can show "confirming <sig>" instead of a bare failure).
      if ((res.outcome === 'unknown' || res.outcome === 'pending') && !res.sig) {
        const st = await this.payoutStatus(decided.pending.payoutId || ('faucet-' + decided.pending.id), wallet);
        if (st.status === 'confirmed' && st.sig) res = { outcome: 'paid', sig: st.sig };
        else if (st.sig) res = Object.assign({}, res, { sig: st.sig });
      }

      // ── Step C (locked, fast): finalize paid / released / still confirming.
      return await this.finalize(wallet, decided.pending, res);
    }

    if (path === '/faucet/v1/cancel' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json', code: 'invalid_json', message: 'Request body must be JSON.' }, 400); }
      const wallet = normalizeFaucetWallet(body && body.wallet);
      const reservationId = cleanText(body && body.reservationId, 80);
      if (!wallet || !reservationId) return json({ error: 'missing_fields', code: 'missing_fields', required: ['wallet', 'reservationId'], message: 'wallet and reservationId are required.' }, 400);
      return await this.state.blockConcurrencyWhile(async () => {
        const record = await this.readWallet(wallet);
        const p = record.pendingReservation;
        if (p && p.id === reservationId) {
          // A paying claim cannot be cancelled: its payout may already be on chain.
          if (p.paying) return json({ ok: false, error: 'payout_in_progress', code: 'claim_in_progress', message: 'This claim is already being paid and cannot be cancelled.', state: publicFaucetState(record) }, 409, { 'cache-control': 'no-store' });
          delete record.pendingReservation;
          record.updatedAt = Date.now();
          await this.writeWallet(wallet, record);
        }
        return json({ ok: true, state: publicFaucetState(record) }, 200, { 'cache-control': 'no-store' });
      });
    }

    return json({ error: 'unknown_faucet_endpoint', path }, 404);
  }
}

// ── Top-Up helpers ───────────────────────────────────────────────────────────
// Flexible value-based pricing is the source of truth. The legacy tier table is
// kept only so older cached clients can still create valid intents.
const TOPUP_USD_PER_OST = 0.0118;
const TOPUP_MIN_USD = 1;
const TOPUP_MAX_USD = 5000;
const TOPUP_TIERS = {
  5:  { usd: 5,  ostAmount: 1200  },
  10: { usd: 10, ostAmount: 3000  },
  25: { usd: 25, ostAmount: 9000  },
  50: { usd: 50, ostAmount: 20000 }
};

function topupUsdPerOst(env) {
  const configured = Number(env.TOPUP_USD_PER_OST);
  return Number.isFinite(configured) && configured > 0 ? configured : TOPUP_USD_PER_OST;
}

function normalizeTopupUsd(value) {
  const usd = Math.round(Number(value || 0) * 100) / 100;
  if (!Number.isFinite(usd) || usd < TOPUP_MIN_USD) return null;
  if (usd > TOPUP_MAX_USD) return null;
  return usd;
}

function calculateTopupOst(usd, rate) {
  return Math.floor((usd / rate) * 100) / 100;
}

function isLikelySolanaAddress(s) {
  return typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s.trim());
}

function shortMemo() {
  // 12-char base32-ish memo, easy to type into a memo field.
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return 'OST-' + Array.from(bytes, b => b.toString(36).padStart(2, '0')).join('').slice(0, 10).toUpperCase();
}

function buildPublicSiteUrl(env, request) {
  return env.PUBLIC_SITE_URL || 'https://nachogtavl-collab.github.io/ost-token/';
}

async function stripeApi(env, path, formObj) {
  const body = new URLSearchParams();
  function add(prefix, value) {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      value.forEach((v, i) => add(`${prefix}[${i}]`, v));
    } else if (typeof value === 'object') {
      for (const k of Object.keys(value)) add(`${prefix}[${k}]`, value[k]);
    } else {
      body.append(prefix, String(value));
    }
  }
  for (const k of Object.keys(formObj || {})) add(k, formObj[k]);
  const r = await fetch(`https://api.stripe.com${path}`, {
    method: 'POST',
    headers: {
      'authorization': `Bearer ${env.STRIPE_SECRET_KEY}`,
      'content-type': 'application/x-www-form-urlencoded'
    },
    body
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, body: j };
}

// Verify Stripe webhook signature: header `Stripe-Signature: t=<ts>,v1=<sig>,...`
async function verifyStripeSignature(rawBody, sigHeader, secret) {
  if (!sigHeader || !secret) return false;
  const parts = Object.fromEntries(sigHeader.split(',').map(p => {
    const idx = p.indexOf('='); return [p.slice(0, idx).trim(), p.slice(idx + 1).trim()];
  }));
  const t = parts.t; const v1 = parts.v1;
  if (!t || !v1) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const macBuf = await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${rawBody}`));
  const mac = Array.from(new Uint8Array(macBuf), b => b.toString(16).padStart(2, '0')).join('');
  // Constant-time compare
  if (mac.length !== v1.length) return false;
  let diff = 0;
  for (let i = 0; i < mac.length; i++) diff |= mac.charCodeAt(i) ^ v1.charCodeAt(i);
  return diff === 0;
}


/* ── Jurisdiction gate ──────────────────────────────────────────────────────
 * OST's stated posture is that it does not serve US or EU customers. Intent is
 * not a defence - "they found us on their own" has failed for offshore
 * operators repeatedly, because jurisdiction follows the CUSTOMER, not where
 * the company sits. What makes the posture real is refusing the request.
 *
 * Cloudflare gives us the resolved country free on every request via
 * CF-IPCountry, so this costs nothing and cannot be forgotten at the client.
 *
 * This is a coarse control: a VPN defeats it. It is not meant to stop a
 * determined individual - it is meant to ensure OST does not KNOWINGLY serve
 * a restricted market, which is the part a regulator or processor asks about.
 * Applied to money paths only (loans, settlement, top-up); browsing, games and
 * mesh stay open.
 */
const EU_EEA = new Set([
  'AT','BE','BG','HR','CY','CZ','DK','EE','FI','FR','DE','GR','HU','IE','IT',
  'LV','LT','LU','MT','NL','PL','PT','RO','SK','SI','ES','SE','IS','LI','NO'
]);
const RESTRICTED_EXTRA = new Set(['US', 'GB']);

function requestCountry(request) {
  return String(request.headers.get('CF-IPCountry') || '').toUpperCase();
}

function jurisdictionBlocked(request, env) {
  // OFF on devnet by choice (nothing here moves real money yet), but MAINNET
  // FORCES IT ON. Tying it to the cluster instead of to a flag means it cannot
  // be forgotten in the rush of a launch - the exact moment it starts to
  // matter is the moment it switches itself on. GEOBLOCK_ENABLED='false' can
  // silence it pre-mainnet; on mainnet the flag is ignored.
  const mainnet = topupCluster(env) === 'mainnet-beta';
  if (!mainnet && env.GEOBLOCK_ENABLED === 'false') return null;
  const cc = requestCountry(request);
  // T1 = Tor, XX = unknown. Treat unknown as allowed rather than blocking real
  // users on a header we did not get; the block is about not KNOWINGLY serving.
  if (!cc || cc === 'XX') return null;
  if (EU_EEA.has(cc) || RESTRICTED_EXTRA.has(cc)) {
    return json({
      ok: false,
      error: 'jurisdiction_not_served',
      country: cc,
      note: 'OST does not offer funded accounts or credit in this jurisdiction.'
    }, 451);
  }
  return null;
}

/* ── Purchase ledger (real money) ──────────────────────────────────────────
 * Intents used to live in OST_KV. That put every paid customer behind the same
 * ~1k/day write budget the games burn through, and behind tierDown('kv'), which
 * DELIBERATELY sheds writes under load. A shed write on the money path means a
 * customer paid and the record of it vanished. Intents now live in a Durable
 * Object (no daily write cap) with a D1 audit journal. See purchase-ledger.js.
 */
function purchaseLedger(env) {
  if (!env.PURCHASE_LEDGER) return null;
  return env.PURCHASE_LEDGER.get(env.PURCHASE_LEDGER.idFromName('purchases-v1'));
}

async function ledgerOp(env, payload) {
  const stub = purchaseLedger(env);
  if (!stub) throw new Error('purchase ledger unavailable');
  const r = await stub.fetch('https://purchase-ledger/op', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await r.json().catch(() => ({ ok: false, error: 'ledger returned non-json' }));
  return data;
}

// Stripe is only usable with a TEST key unless TOPUP_LIVE="true" is set on the
// worker: OST is devnet, and CLAUDE.md forbids taking real money for it. A live
// key pasted in by mistake must not turn the converter into a store.
function stripeUsable(env) {
  const k = String((env && env.STRIPE_SECRET_KEY) || '');
  if (!k) return false;
  if (/^(sk|rk)_test_/.test(k)) return true;
  return String(env.TOPUP_LIVE) === 'true';
}
function stripeMode(env) { const k = String((env && env.STRIPE_SECRET_KEY) || ''); return !k ? 'off' : (/^(sk|rk)_test_/.test(k) ? 'test' : 'live'); }

// SERVER-SIDE DELIVERY of a paid top-up. The pool pays the intent's OST through
// the PayoutGate with the internal key, idempotent on the intent id, and the
// intent flips to 'sent'. The client no longer pays itself (that path was capped
// at 2000 OST/day — paid orders above ~$24 could never be delivered — and it let
// any wallet claim OST without an intent ever being paid).
async function deliverTopupIntent(env, intentId, origin) {
  const intent = await loadIntent(env, intentId);
  if (!intent) return { ok: false, error: 'not_found' };
  if (intent.status === 'sent') return { ok: true, intent, replay: true };
  if (intent.status !== 'paid') return { ok: false, error: 'intent_not_paid', status: intent.status };
  if (!env.PAYOUT_GATE || !env.INTERNAL_MUTATION_KEY) return { ok: false, error: 'payout_gate_not_configured', retryable: true };
  const amount = Number(intent.ostAmount);
  if (!(amount > 0) || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(intent.wallet || ''))) return { ok: false, error: 'invalid_intent' };
  const pg = env.PAYOUT_GATE.get(env.PAYOUT_GATE.idFromName('global'));
  const memo = JSON.stringify({ k: 'ost-topup', intent: intent.id, usd: intent.usd, ref: String(intent.paymentRef || '').slice(0, 64), t: Date.now() });
  let pj = null, status = 0;
  try {
    const pr = await pg.fetch('https://payout-gate/wallet/payout', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ost-internal': env.INTERNAL_MUTATION_KEY },
      body: JSON.stringify({ wallet: intent.wallet, amountOst: amount, memo, payoutId: 'topup-' + intent.id })
    });
    status = pr.status; pj = await pr.json().catch(() => null);
  } catch (e) { return { ok: false, error: 'payout_unreachable', retryable: true }; }
  // 202 = broadcast, not confirmed yet: keep the intent 'paid' (queued). A
  // retry re-asks PayoutGate with the SAME payoutId, which resumes that one
  // payout (it never pays twice) and returns its sig once confirmed.
  if (pj && pj.ok && pj.pending) return { ok: false, error: 'payout_pending', pending: true, sig: String(pj.sig || ''), retryable: true };
  if (!pj || !pj.ok || !pj.sig) return { ok: false, error: (pj && (pj.error || pj.message)) || ('payout_failed_' + status), retryable: true };
  const fresh = (await loadIntent(env, intent.id)) || intent;
  if (fresh.status === 'sent') return { ok: true, intent: fresh, replay: true };
  fresh.status = 'sent'; fresh.signature = String(pj.sig); fresh.sentAt = Date.now(); fresh.updatedAt = Date.now();
  fresh.deliveryKind = 'server-pool:' + (origin || 'auto');
  await saveIntent(env, fresh);
  await removeQueue(env, fresh.id);
  try { await ledgerOp(env, { op: 'sent.push', row: { id: fresh.id, ostAmount: fresh.ostAmount, wallet: fresh.wallet, signature: fresh.signature, sentAt: fresh.sentAt, deliveryKind: fresh.deliveryKind } }); } catch (_) {}
  publishWalletRealtime(env, { id: fresh.id, wallet: fresh.wallet, kind: 'topup-sent', amount: fresh.ostAmount, sig: fresh.signature, label: 'OST top-up delivered', token: 'OST', ts: fresh.sentAt },
    { type: 'topup.sent', title: 'Top-up delivered', message: '+' + fresh.ostAmount + ' OST delivered' });
  return { ok: true, intent: fresh };
}

async function loadIntent(env, id) {
  if (!id) return null;
  const res = await ledgerOp(env, { op: 'get', id });
  return (res && res.ok) ? (res.intent || null) : null;
}
async function saveIntent(env, intent) {
  const res = await ledgerOp(env, { op: 'put', intent });
  // A failed save must NOT look like success: the caller is about to tell a
  // customer their purchase is recorded.
  if (!res || !res.ok) throw new Error('intent_not_saved: ' + ((res && res.error) || 'unknown'));
  return res.intent;
}
async function pushQueue(env, id) {
  await ledgerOp(env, { op: 'queue.push', id });
}
async function removeQueue(env, id) {
  await ledgerOp(env, { op: 'queue.remove', id });
}

const USDC_MAINNET_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDC_DEVNET_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const LAMPORTS_PER_SOL = 1_000_000_000;

function normalizeSolanaCluster(raw) {
  const value = String(raw || '').toLowerCase();
  return (value === 'mainnet' || value === 'mainnet-beta') ? 'mainnet-beta' : 'devnet';
}

function topupCluster(env) {
  return normalizeSolanaCluster(env.TOPUP_SOLANA_CLUSTER || env.SOLANA_CLUSTER || 'devnet');
}

function topupSolReceiver(env, cluster) {
  const isMainnet = normalizeSolanaCluster(cluster) === 'mainnet-beta';
  return isMainnet
    ? (env.TREASURY_SOL_MAINNET || env.TREASURY_SOL_DEVNET || '')
    : (env.TREASURY_SOL_DEVNET || env.TREASURY_SOL_MAINNET || '');
}

function topupUsdcReceiver(env, cluster) {
  const isMainnet = normalizeSolanaCluster(cluster) === 'mainnet-beta';
  return isMainnet
    ? (env.TREASURY_USDC_MAINNET || env.TREASURY_USDC_DEVNET || topupSolReceiver(env, cluster))
    : (env.TREASURY_USDC_DEVNET || env.TREASURY_USDC_MAINNET || topupSolReceiver(env, cluster));
}

function topupUsdcMint(env, cluster) {
  const configured = env.TOPUP_USDC_MINT || env.USDC_MINT || '';
  if (configured) return configured;
  return normalizeSolanaCluster(cluster) === 'mainnet-beta' ? USDC_MAINNET_MINT : USDC_DEVNET_MINT;
}

function topupRpcUrls(env, cluster) {
  const isMainnet = normalizeSolanaCluster(cluster) === 'mainnet-beta';
  if (isMainnet) {
    return [
      env.SOLANA_MAINNET_RPC,
      'https://solana-rpc.publicnode.com',
      'https://api.mainnet-beta.solana.com'
    ].filter(Boolean);
  }
  // SRV-4: ONE server list, shared with the pool signer (solana-pool.js): the
  // dedicated SOLANA_DEVNET_RPC* keys. The old public fallbacks here were dead
  // from Cloudflare's egress (helius ?api-key=public 401s real methods,
  // alchemy /v2/demo 429s everything, api.devnet 403s Cloudflare IPs) — they
  // only added latency in front of the real error.
  poolEnsureRpc(env);
  return poolRpcEndpointList();
}

async function fetchSolUsd() {
  const feeds = [
    {
      url: 'https://api.coinbase.com/v2/prices/SOL-USD/spot',
      pick: body => body?.data?.amount && Number(body.data.amount)
    },
    {
      url: 'https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT',
      pick: body => body?.price && Number(body.price)
    },
    {
      url: 'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd',
      pick: body => body?.solana?.usd && Number(body.solana.usd)
    }
  ];
  for (const feed of feeds) {
    try {
      const response = await fetch(feed.url, {
        headers: { accept: 'application/json', 'user-agent': 'OST-API/1.0' },
        cf: { cacheTtl: 10, cacheEverything: true }
      });
      if (!response.ok) continue;
      const body = await response.json();
      const price = feed.pick(body);
      if (Number.isFinite(price) && price > 1) return price;
    } catch (_) {}
  }
  return null;
}

async function solanaRpc(env, method, params, options = {}) {
  const cluster = normalizeSolanaCluster(options.cluster || topupCluster(env));
  const urls = topupRpcUrls(env, cluster);
  let lastError = 'rpc_unavailable';
  for (const rpcUrl of urls) {
    try {
      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params })
      });
      const body = await response.json().catch(() => ({}));
      if (response.ok && !body.error) return body.result;
      lastError = body?.error?.message || `solana_rpc_${response.status}`;
      if (/invalid|signature|transaction/i.test(lastError) && !/blocked|rate|too many|unavailable/i.test(lastError)) {
        throw new Error(lastError);
      }
    } catch (error) {
      lastError = String(error?.message || error);
      if (/invalid|signature|transaction/i.test(lastError) && !/blocked|rate|too many|unavailable/i.test(lastError)) {
        throw new Error(lastError);
      }
    }
  }
  throw new Error(lastError);
}

// Raw token units -> decimal string, exact (no float rounding on 1e17 values).
function rawUnitsToDecimalString(raw, decimals) {
  const neg = raw < 0n;
  const digits = (neg ? -raw : raw).toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const frac = decimals > 0 ? digits.slice(digits.length - decimals).replace(/0+$/, '') : '';
  return (neg ? '-' : '') + whole + (frac ? '.' + frac : '');
}

// The OSTG mint and the bridge vault read in ONE request, so both numbers come
// from the same slot; compared as exact integers. minContextSlot makes a
// re-read never go back in time.
async function readBridgePegAtOneSlot(env, mint, vault, minContextSlot) {
  const cfg = { encoding: 'jsonParsed', commitment: 'confirmed' };
  if (Number(minContextSlot) > 0) cfg.minContextSlot = Number(minContextSlot);
  const res = await solanaRpc(env, 'getMultipleAccounts', [[mint, vault], cfg], { cluster: 'devnet' });
  const slot = Number(res && res.context && res.context.slot) || 0;
  const values = (res && Array.isArray(res.value)) ? res.value : [];
  const mi = values[0] && values[0].data && values[0].data.parsed && values[0].data.parsed.info;
  const vi = values[1] && values[1].data && values[1].data.parsed && values[1].data.parsed.info;
  const ta = vi && vi.tokenAmount;
  if (!slot || !mi || mi.supply == null || mi.decimals == null || !ta || ta.amount == null || ta.decimals == null) return { ok: false, slot };
  let supplyRaw, vaultRaw;
  try { supplyRaw = BigInt(String(mi.supply)); vaultRaw = BigInt(String(ta.amount)); } catch (_) { return { ok: false, slot }; }
  const sd = Number(mi.decimals), vd = Number(ta.decimals);
  if (!Number.isInteger(sd) || !Number.isInteger(vd) || sd < 0 || vd < 0 || sd > 18 || vd > 18) return { ok: false, slot };
  const d = Math.max(sd, vd);
  const driftRaw = supplyRaw * (10n ** BigInt(d - sd)) - vaultRaw * (10n ** BigInt(d - vd));
  return {
    ok: true,
    slot,
    holds: driftRaw === 0n,
    ostgSupply: Number(rawUnitsToDecimalString(supplyRaw, sd)),
    vaultOstc: Number(rawUnitsToDecimalString(vaultRaw, vd)),
    drift: Number(rawUnitsToDecimalString(driftRaw, d)),
    supplyRaw: supplyRaw.toString(),
    vaultRaw: vaultRaw.toString(),
    vaultMint: cleanText(vi.mint || '', 64)
  };
}

function accountKeyAt(tx, index) {
  const keys = tx?.transaction?.message?.accountKeys || [];
  const key = keys[index];
  return typeof key === 'string' ? key : key?.pubkey || '';
}

function collectParsedInstructions(tx) {
  const instructions = [...(tx?.transaction?.message?.instructions || [])];
  const inner = tx?.meta?.innerInstructions || [];
  for (const group of inner) {
    if (Array.isArray(group?.instructions)) instructions.push(...group.instructions);
  }
  return instructions;
}

function transactionHasMemo(tx, memo) {
  const needle = String(memo || '').trim();
  if (!needle) return false;
  for (const instruction of collectParsedInstructions(tx)) {
    const programId = String(instruction?.programId || '');
    if (instruction?.program === 'spl-memo' || programId.startsWith('Memo')) {
      const parsed = instruction?.parsed;
      if (typeof parsed === 'string' && parsed.includes(needle)) return true;
      if (parsed && typeof parsed === 'object' && String(parsed.memo || parsed.text || '').includes(needle)) return true;
    }
  }
  const logs = Array.isArray(tx?.meta?.logMessages) ? tx.meta.logMessages.join('\n') : '';
  return logs.includes(needle);
}

function sumSolLamportsTo(tx, receiver) {
  let total = 0;
  for (const instruction of collectParsedInstructions(tx)) {
    const parsed = instruction?.parsed;
    if (instruction?.program !== 'system' || !parsed || parsed.type !== 'transfer') continue;
    const info = parsed.info || {};
    if (String(info.destination || '') === receiver) total += Number(info.lamports || 0);
  }
  return total;
}

function tokenAmountFromInfo(info) {
  const tokenAmount = info?.tokenAmount || info?.uiTokenAmount;
  if (tokenAmount && Number.isFinite(Number(tokenAmount.uiAmount))) return Number(tokenAmount.uiAmount);
  if (tokenAmount && tokenAmount.uiAmountString) return Number(tokenAmount.uiAmountString);
  if (Number.isFinite(Number(info?.amount)) && Number.isFinite(Number(info?.decimals))) {
    return Number(info.amount) / (10 ** Number(info.decimals));
  }
  return Number(info?.amount || 0);
}

function sumUsdcToTreasury(tx, treasuryOwner, usdcMint) {
  const treasuryTokenAccounts = new Set();
  for (const balance of tx?.meta?.postTokenBalances || []) {
    if (balance?.mint === usdcMint && balance?.owner === treasuryOwner) {
      const account = accountKeyAt(tx, balance.accountIndex);
      if (account) treasuryTokenAccounts.add(account);
    }
  }
  let total = 0;
  for (const instruction of collectParsedInstructions(tx)) {
    const parsed = instruction?.parsed;
    const info = parsed?.info || {};
    if (instruction?.program !== 'spl-token' || !parsed) continue;
    if (parsed.type !== 'transfer' && parsed.type !== 'transferChecked') continue;
    if (info.mint && info.mint !== usdcMint) continue;
    if (!treasuryTokenAccounts.has(String(info.destination || ''))) continue;
    const amount = tokenAmountFromInfo(info);
    if (Number.isFinite(amount)) total += amount;
  }
  return total;
}

async function verifyCryptoTopupSignature(env, intent, signature) {
  const cluster = topupCluster(env);
  const usdcMint = topupUsdcMint(env, cluster);
  const cleanSignature = cleanText(signature, 128);
  if (!cleanSignature) return { ok: false, error: 'missing_signature' };
  let tx = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const statusRes = await solanaRpc(env, 'getSignatureStatuses', [[cleanSignature], { searchTransactionHistory: true }], { cluster });
    const status = statusRes?.value?.[0] || null;
    if (status?.err) return { ok: false, error: 'transaction_failed' };
    if (!status && attempt >= 2) {
      return { ok: false, error: 'transaction_not_found', detail: { retryable: true } };
    }

    const commitment = status?.confirmationStatus === 'finalized' ? 'finalized' : 'confirmed';
    tx = await solanaRpc(env, 'getTransaction', [cleanSignature, {
      encoding: 'jsonParsed',
      commitment,
      maxSupportedTransactionVersion: 0
    }], { cluster });
    if (tx) break;
    if (attempt < 7) {
      await new Promise((resolve) => setTimeout(resolve, 450 + attempt * 200));
    }
  }
  if (!tx) return { ok: false, error: 'transaction_not_found', detail: { retryable: true } };
  if (tx?.meta?.err) return { ok: false, error: 'transaction_failed' };
  if (!transactionHasMemo(tx, intent.memo)) return { ok: false, error: 'memo_not_found' };

  const treasury = topupSolReceiver(env, cluster) || topupUsdcReceiver(env, cluster) || '';
  const solLamports = sumSolLamportsTo(tx, treasury);
  const usdcAmount = sumUsdcToTreasury(tx, topupUsdcReceiver(env, cluster), usdcMint);
  const usdDue = Number(intent.usd || 0);
  const usdcPaid = usdcAmount + 0.000001 >= usdDue;
  let solPaid = false;
  let solUsd = null;
  if (solLamports > 0) {
    solUsd = await fetchSolUsd();
    if (solUsd) {
      const paidUsd = (solLamports / LAMPORTS_PER_SOL) * solUsd;
      solPaid = paidUsd + 0.02 >= usdDue * 0.985;
    }
  }
  if (!usdcPaid && !solPaid) {
    return {
      ok: false,
      error: 'amount_too_low',
      detail: { solLamports, usdcAmount, solUsd, usdDue }
    };
  }
  return {
    ok: true,
    signature: cleanSignature,
    rail: usdcPaid
      ? ('usdc-solana-' + (cluster === 'mainnet-beta' ? 'mainnet' : 'devnet'))
      : ('sol-solana-' + (cluster === 'mainnet-beta' ? 'mainnet' : 'devnet')),
    solLamports,
    usdcAmount,
    solUsd,
    slot: tx.slot || null
  };
}

async function markIntentPaidFromCrypto(env, intent, verification, options = {}) {
  // The old body did: kvGet(sig) -> check -> ... -> kvPut(sig). That is
  // check-then-write across an eventually consistent store, and it has two real
  // racers: /topup/crypto/verify (user pressed Verify) and the auto-detect
  // poller /topup/crypto/check/:intent. Both could read null in different colos
  // and both credit - ONE payment delivered TWICE. The DO now does the check,
  // the status transition, the save and the queue push inside a single
  // serialized section, keyed on the payment reference.
  const res = await ledgerOp(env, {
    op: 'credit',
    intentId: intent.id,
    ref: verification.signature,
    rail: verification.rail,
    enqueue: options.enqueueDispatcher !== false
  });
  if (!res || !res.ok) {
    return { ok: false, error: (res && res.error) || 'credit_failed' };
  }
  intent = res.intent;
  if (res.replay) {
    // Already delivered on an earlier call. Returning ok (not an error) keeps
    // the poller and the button idempotent, but we do NOT re-notify.
    return { ok: true, intent, replay: true };
  }
  try { const d = await deliverTopupIntent(env, intent.id, 'crypto-' + String(verification.rail || 'chain')); if (d && d.ok && d.intent) intent = d.intent; } catch (_) {}
  publishWalletRealtime(env, {
    id: intent.id,
    wallet: intent.wallet,
    kind: 'topup-paid',
    amount: intent.ostAmount,
    sig: verification.signature,
    label: 'Payment verified; OST delivery queued',
    token: 'OST',
    ts: intent.paidAt
  }, {
    type: 'topup.paid',
    title: 'Payment verified',
    message: intent.ostAmount + ' OST delivery is queued'
  });
  return { ok: true, intent };
}

async function findCryptoTopupPayment(env, intent) {
  const cluster = topupCluster(env);
  const receiver = topupSolReceiver(env, cluster) || '';
  if (!receiver) return null;
  const signatures = await solanaRpc(env, 'getSignaturesForAddress', [receiver, { limit: 120 }], { cluster });
  const candidates = (signatures || [])
    .map((item) => cleanText(item?.signature, 128))
    .filter(Boolean);
  // One batched ledger call instead of a per-signature lookup inside the loop.
  let spent = {};
  try {
    const res = await ledgerOp(env, { op: 'sig.owners', refs: candidates });
    if (res && res.ok) spent = res.owners || {};
  } catch (_) {
    // Ledger unreachable: do NOT silently treat every signature as unspent -
    // that is how one payment gets scanned into two intents. The atomic credit
    // still refuses a reused ref, so fall through and let it be the gate.
  }
  for (const signature of candidates) {
    const used = spent[signature];
    if (used && used !== intent.id) continue;
    try {
      const verification = await verifyCryptoTopupSignature(env, intent, signature);
      if (verification.ok) return verification;
    } catch (_) {}
  }
  return null;
}

function adminAuthorized(request, env) {
  if (!env.TOPUP_ADMIN_TOKEN) return false;
  const h = request.headers.get('authorization') || '';
  return h === `Bearer ${env.TOPUP_ADMIN_TOKEN}`;
}

// ── router ───────────────────────────────────────────────────────────────────

const OST_ROUTER = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '') || '/';
    const method = request.method;

    // OST Studio (projects, agent tokens, app deploys + serving, AI proxy) -> StudioHub DO.
    // Before the global OPTIONS answer: Studio's preflight must allow PUT/PATCH/DELETE + Authorization.
    if (path === '/studio' || path.startsWith('/studio/')) {
      return handleStudioRequest(request, env);
    }

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }





    // GET /health/hub — is the market authority actually being used? A year of
    // desync hid behind a silent null; this makes the answer one curl away.
    if (path === '/health/hub' && method === 'GET') {
      const now = Date.now();
      return json({
        fails: HUB_HEALTH.fails,
        lastError: HUB_HEALTH.lastError,
        lastFailAgoMs: HUB_HEALTH.lastFailAt ? now - HUB_HEALTH.lastFailAt : null,
        lastOkAgoMs: HUB_HEALTH.lastOkAt ? now - HUB_HEALTH.lastOkAt : null,
        bindingPresent: !!(env && env.NATIVE_MARKET_HUB),
        note: 'fails > 0 means market state was served from a per-colo cache and testers CAN see different prices. Counters are per-isolate, so poll repeatedly.'
      });
    }

    // GET /health/peg — the public 1:1 checker for the OSTG<->OSTC bridge.
    //
    // The bridge's whole promise is the identity  supply(OSTG) == vault(OSTC).
    // This does not TRUST it — it READS both numbers straight off the chain and
    // reports whether they match. Anyone can verify the peg without our say-so,
    // which is the only kind of promise worth making about money. If drift is
    // ever non-zero, the program minted or released something it should not have,
    // and this endpoint says so out loud instead of hiding it.
    if (path === '/health/peg' && method === 'GET') {
      const OSTG_MINT = 'DfgxMbdN49AX2Za9LuvsyixF1jgVh45RbgWYSGonxQos';
      const VAULT = '8X6pL7QtYqGd8pzkVA3nkWu36rRw9YQsUGh79V6XRYak';
      const noStore = { 'cache-control': 'no-store' };
      try {
        // Both numbers come from ONE getMultipleAccounts read, i.e. the same
        // slot. The old check made two separate requests (getTokenSupply +
        // getTokenAccountBalance) that could land on different slots; a bridge
        // deposit between them read as "PEG BROKEN … minted money it should not
        // have" with an HTTP 500 — a false money claim (bridge-sol peg alarm).
        // No cache — a stale peg is a lie.
        const first = await readBridgePegAtOneSlot(env, OSTG_MINT, VAULT, 0);
        // undefined/partial data means the read FAILED — never a fake 0/0 "it's
        // fine" and never a verdict.
        if (!first.ok) {
          return json({ ok: false, pegHolds: null, error: 'rpc_read_failed', slot: first.slot || null,
            note: 'Could not read supply and/or vault — this is NOT a peg verdict.' }, 502, noStore);
        }
        let reading = first;
        let recheck = null;
        if (!first.holds) {
          // A disagreement is re-read at the same or a later slot before anything
          // is claimed. Only a drift that persists on two consecutive single-slot
          // reads is reported as a broken peg.
          await new Promise(resolve => setTimeout(resolve, 1200));
          const second = await readBridgePegAtOneSlot(env, OSTG_MINT, VAULT, first.slot).catch(() => ({ ok: false, slot: 0 }));
          recheck = { firstSlot: first.slot, firstDrift: first.drift, recheckSlot: second.ok ? second.slot : null };
          if (!second.ok) {
            return json({ ok: false, pegHolds: null, error: 'peg_recheck_failed', slot: first.slot, recheck,
              note: 'One read disagreed and the confirming re-read failed — this is NOT a peg verdict. Try again in a moment.' }, 503, noStore);
          }
          reading = second;
        }
        const pegHolds = reading.holds;
        return json({
          ok: pegHolds,
          pegHolds,
          ostgSupply: reading.ostgSupply,
          vaultOstc: reading.vaultOstc,
          drift: reading.drift,
          slot: reading.slot,
          ostgSupplyRaw: reading.supplyRaw,
          vaultOstcRaw: reading.vaultRaw,
          ostgMint: OSTG_MINT,
          vault: VAULT,
          vaultMint: reading.vaultMint || null,
          recheck,
          note: pegHolds
            ? (recheck
              ? 'supply(OSTG) == vault(OSTC) at slot ' + reading.slot + ' (a first read disagreed; the re-read at one slot agrees): every OSTG is backed 1:1 by escrowed OSTC.'
              : 'supply(OSTG) == vault(OSTC) at slot ' + reading.slot + ': every OSTG is backed 1:1 by escrowed OSTC.')
            : 'PEG BROKEN — OSTG supply and vault OSTC disagree on two consecutive single-slot reads (slots ' + first.slot + ' and ' + reading.slot + '). The bridge minted or released money it should not have.'
        }, pegHolds ? 200 : 500, noStore);
      } catch (e) {
        return json({ ok: false, pegHolds: null, error: 'peg_check_threw', detail: String(e && e.message).slice(0, 160),
          note: 'The peg could not be read — this is NOT a peg verdict.' }, 502, noStore);
      }
    }

    // Web Push: /push/key, /push/subscribe, /push/unsubscribe, /push/test.
    // Returns null for anything that is not a push route, so the rest of the
    // router is untouched.
    if (path.startsWith('/push/')) {
      const pushed = await handlePush(request, env, path, method, json);
      if (pushed) return pushed;
    }

    // Ghost router (Phase 2) will be wired here.
    // ── POST /ghost/chat ─ OST Ghost companion brain (Workers AI, free tier) ──
    if (path === '/ghost/chat' && method === 'POST') {
      if (!env.AI || typeof env.AI.run !== 'function') {
        return json({ error: 'ai_unavailable', note: 'Workers AI binding not deployed yet' }, 503);
      }
      // RATE LIMIT (red-team MED). /ghost/chat was unauthenticated and ran
      // billable Workers AI unbounded — free unlimited inference for anyone,
      // and a way to exhaust the daily AI quota so real users lose Ghost.
      // Native rate limiter (strongly consistent per-colo): KV was tried first
      // but is eventually consistent, so a burst read 0 every time and the cap
      // never fired. Fail-open only if the binding is absent — a cost limiter
      // must not take Ghost offline on its own.
      try {
        if (env.PLAY_LEDGER) {
          const ip = request.headers.get('CF-Connecting-IP') || 'anon';
          const pl = env.PLAY_LEDGER.get(env.PLAY_LEDGER.idFromName('global'));
          const rlRes = await pl.fetch('https://play-ledger/play/rl', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: 'ghost:' + ip, limit: 12, windowSec: 60 })
          });
          const rl = await rlRes.json().catch(() => ({ allowed: true }));
          if (rl && rl.allowed === false) {
            return json({ error: 'rate_limited', note: 'Too many Ghost requests. Wait a minute and try again.' }, 429);
          }
        }
      } catch (_) { /* limiter unavailable: allow rather than take Ghost offline */ }
      let body = {};
      try { body = await request.json(); } catch (_) {}
      const userMessages = Array.isArray(body.messages) ? body.messages.slice(-6) : [];
      const context = body.context && typeof body.context === 'object' ? body.context : {};
      const cleanMsgs = userMessages
        .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .map(m => ({ role: m.role, content: String(m.content).slice(0, 600) }));
      if (!cleanMsgs.length) return json({ error: 'no_messages' }, 400);
      const ctxSummary = JSON.stringify(context).slice(0, 1500);
      const system = 'You are the OST Ghost, the friendly in-page companion of the OST token devnet app '
        + '(prediction markets, 5-minute BTC/ETH/SOL rounds, parlays, faucet arcade games, offline vault). '
        + 'You can see the live session data of this user: ' + ctxSummary + '. '
        + 'Be warm, concise (2-4 sentences), concrete, and honest. Use their real numbers when relevant. '
        + 'If they are losing, be kind and suggest a break or lower stakes - never promise wins. '
        + 'Everything here is devnet test-token play, never financial advice. Answer questions about app features plainly.';
      // Model fallback chain — Workers AI deprecates models over time, so we
      // walk the list until one answers instead of hard-coding a single id.
      const GHOST_MODELS = [
        '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
        '@cf/mistralai/mistral-small-3.1-24b-instruct',
        '@cf/meta/llama-3.2-3b-instruct'
      ];
      const errors = [];
      let lastError = '';
      for (const model of GHOST_MODELS) {
        try {
          const ai = await env.AI.run(model, {
            messages: [{ role: 'system', content: system }].concat(cleanMsgs),
            max_tokens: 320
          });
          const reply = (ai && (ai.response || ai.result || '')) || '';
          if (!reply) throw new Error('empty reply');
          return json({ ok: true, reply: String(reply).slice(0, 2000), model, ts: Date.now() });
        } catch (error) {
          lastError = String(error && error.message || error).slice(0, 160);
          errors.push(model.split('/').pop() + ': ' + lastError);
        }
      }
      return json({ error: 'ai_failed', message: errors.join(' | ').slice(0, 500) }, 502);
    }

    if (path.startsWith('/ghost/')) {
      const ghostV2 = await handleGhostV2Request(request, env, { path, method });
      if (ghostV2) return ghostV2;
      return json({ error: 'unknown ghost endpoint', path }, 404);
    }

    // OST Mesh — identity directory, chat mailbox, friend graph, call signalling
    // and OST Social, all in the MeshHub Durable Object (mesh/index.js → mesh/hub.js).
    if (path.startsWith('/mesh/')) {
      return handleMeshRequest(request, env, { path, method });
    }

    // Server-side pool payouts (Phase 0 — replaces browser-held pool secret key).
    // GET /wallet/payout/status/:id and /wallet/cosign/status/:id are open reads
    // (contract C4); every POST here is wallet-signed (isProtectedPath).
    if (path === '/wallet/payout' || path === '/wallet/ata-rent' || path.startsWith('/wallet/cosign') || path.startsWith('/wallet/payout/status/')) {
      const g = await walletAuthGuard(request, env, path, method);
      if (g.response) return g.response;
      return withAuthTag(await handleWalletPayoutsRequest(g.request, env), g.authTag);
    }

    // Server-side provably-fair seed (Phase 0 — replaces browser-generated serverSeed).
    if (path.startsWith('/games/')) {
      return handleGamesRngRequest(request, env);
    }

    // OSTG-backed play balance (Phase 2 — project-docs/PLAY-BALANCE.md). Single
    // global PlayLedger Durable Object owns every player's balance + the peg.
    // Real-money settlement (payment processor webhooks). We hold no keys;
    // the processor handles custody, confirmations and reorgs.
    if (path.startsWith('/settlement/')) {
      const geoS = jurisdictionBlocked(request, env);
      if (geoS && path !== '/settlement/health') return geoS;
      const settled = await handleSettlementRequest(request, env, {
        path,
        method,
        deps: {
          loadIntent,
          mapRef: (e, ref, intentId) => ledgerOp(e, { op: 'ref.map', ref, intentId }),
          creditIntent: (e, args) => ledgerOp(e, { op: 'credit', ...args }),
          // Cash repayment: dollars paid by card/crypto retire debt directly in
          // the loan ledger. No OSTG is debited because none was spent - the
          // user paid with outside money, which is exactly the "repay from a
          // source unrelated to the loan" rule.
          repayLoanFromCash: async (e, { wallet, loanId, usd, usdPerOstg, ref }) => {
            if (!e.LOAN_LEDGER) return { ok: false, error: 'loan_ledger_unavailable' };
            const amountOstg = Math.round((Number(usd) / Number(usdPerOstg || 0.0118)) * 1e6) / 1e6;
            const stub = e.LOAN_LEDGER.get(e.LOAN_LEDGER.idFromName('loans-v1'));
            const r = await stub.fetch('https://loan-ledger/repay', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                address: wallet, loanId, amount: amountOstg,
                from: 'cash', viaPlay: true, cashRef: ref
              })
            });
            return await r.json().catch(() => ({ ok: false, error: 'loan_ledger_bad_response' }));
          }
        }
      });
      if (settled) return settled;
      return json({ error: 'unknown settlement endpoint', path }, 404);
    }

    // Ad revenue treasury — server-side view cap + honest accrued/received split.
    if (path.startsWith('/ads/')) {
      const handled = await handleAdRequest(request, env, { path, method, adminAuthorized });
      if (handled) return handled;
      return json({ error: 'unknown ads endpoint', path }, 404);
    }

    // OSTG credit lines. Gated twice: LOANS_LIVE must be "true" AND the
    // cluster must be mainnet - lending devnet tokens against real money
    // would be lending against nothing.
    if (path.startsWith('/loans/')) {
      const g = await walletAuthGuard(request, env, path, method);
      if (g.response) return g.response;
      request = g.request;
      if (!env.LOAN_LEDGER) return json({ ok: false, error: 'loan_ledger_not_configured' }, 503);
      const geo = jurisdictionBlocked(request, env);
      if (geo) return geo;
      const op = path.slice('/loans/'.length);
      // THREE STATES, not a single mainnet switch.
      //   off  - refuses everything but health/summary (default).
      //   test - devnet. The mechanism is FULLY REAL: real credit line, real
      //          provenance, real interest, real repayment, and the drawn OSTG
      //          is genuinely backed by devnet SPL tokens in the pool. What is
      //          "test" is the MONEY, not the machinery - which is exactly what
      //          you need to hand paid testers before mainnet.
      //   live - mainnet.
      // A blunt mainnet-only gate made the system impossible to prove before
      // the day it had to work, which is the wrong order to find bugs in.
      const mode = String(env.LOANS_MODE || 'off').toLowerCase();
      const cluster = topupCluster(env);
      const enabled = (mode === 'live' && cluster === 'mainnet-beta') || (mode === 'test' && cluster !== 'mainnet-beta');
      if (!enabled && op !== 'health' && op !== 'summary') {
        return json({
          ok: false,
          error: 'loans_not_enabled',
          mode,
          cluster,
          note: mode === 'live'
            ? 'LOANS_MODE=live requires mainnet'
            : 'set LOANS_MODE=test on devnet, or live on mainnet'
        }, 503);
      }

      // Draw and repay go through PlayLedger, which owns the balance AND the
      // pool view. Both are gated in the DO behind the internal key, so this
      // proxy attaches it — this is the ONLY path that legitimately reaches
      // those mutators, so the LOANS_MODE + geoblock checks above cannot be
      // bypassed by hitting /play/loan-* directly.
      if ((op === 'draw' || op === 'repay') && request.method === 'POST') {
        if (!env.PLAY_LEDGER) return json({ ok: false, error: 'play_ledger_not_configured' }, 503);
        if (!env.INTERNAL_MUTATION_KEY) return json({ ok: false, error: 'internal_key_not_configured' }, 503);
        const pl = env.PLAY_LEDGER.get(env.PLAY_LEDGER.idFromName('global'));
        return await pl.fetch('https://play-ledger/play/loan-' + (op === 'draw' ? 'draw' : 'repay'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-ost-internal': env.INTERNAL_MUTATION_KEY },
          body: await request.text()
        });
      }
      // ALLOWLIST. This proxy used to forward ANY op verbatim, so borrow/stake/
      // settle/void were client-callable: a borrower could void their own loan's
      // lock and cash out the principal, or fabricate debt on any wallet.
      if (!['summary', 'health'].includes(op)) return json({ ok: false, error: 'unknown_loan_op' }, 404);
      try {
        const stub = env.LOAN_LEDGER.get(env.LOAN_LEDGER.idFromName('loans-v1'));
        const init = { method: request.method, headers: { 'Content-Type': 'application/json' } };
        if (request.method === 'POST') init.body = await request.text();
        // Summary is enriched with the REAL lending capacity. The credit line is
        // denominated in USD, but the pool can only lend its backed surplus, so
        // the line alone can promise OSTG that cannot actually be drawn. The UI
        // must show the binding limit, in BOTH units, or a user hits a refusal
        // for money the screen said they had.
        if (op === 'summary') {
          const stubS = env.LOAN_LEDGER.get(env.LOAN_LEDGER.idFromName('loans-v1'));
          const res = await stubS.fetch('https://loan-ledger/summary' + url.search);
          const data = await res.json().catch(() => null);
          if (!data || !data.ok) return json(data || { ok: false, error: 'summary_failed' }, res.status);
          try {
            const plS = env.PLAY_LEDGER.get(env.PLAY_LEDGER.idFromName('global'));
            const h = await (await plS.fetch('https://play-ledger/health/play')).json();
            // Must mirror play-ledger's RESERVE_FRACTION exactly. If this shows
            // the whole buffer while the server lends only a fraction, the UI
            // promises money the draw will refuse.
            const reserveFraction = Number(env.LENDING_RESERVE_FRACTION || 0.5);
            // The draw lends from the buffer LEFT after open prediction tickets'
            // reserve (play-ledger handleLoanDraw), so the summary does too.
            const freeBuffer = Math.max(0, (Number(h.buffer) || 0) - (Number(h.openTicketReserve) || 0));
            const buffer = freeBuffer * reserveFraction;
            const rate = Number(url.searchParams.get('usdPerOstg')) || 0.0118;
            data.capacity = {
              lendableOstg: buffer,
              poolBufferOstg: freeBuffer,
              reserveFraction,
              lendableUsd: Math.round(buffer * rate * 100) / 100,
              usdPerOstg: rate,
              // What the user can actually draw right now: the smaller of their
              // remaining credit line and what the pool can back.
              maxDrawUsd: Math.min(Number(data.availableUsd) || 0, Math.round(buffer * rate * 100) / 100),
              maxDrawOstg: Math.min(Math.round(((Number(data.availableUsd) || 0) / rate) * 1e6) / 1e6, buffer),
              limitedBy: (Number(data.availableUsd) || 0) > (buffer * rate) ? 'lending_reserve' : 'credit_line'
            };
          } catch (_) { /* capacity is additive; summary still returns without it */ }
          return json(data);
        }

        // Carry the query string through. Rebuilding the URL without it made
        // GET /loans/summary?address=... arrive with no address, so the DO
        // looked up the empty wallet and reported "no loans" for a wallet that
        // had one.
        return await stub.fetch('https://loan-ledger/' + op + url.search, init);
      } catch (error) {
        return json({ ok: false, error: 'loan_ledger_unreachable', detail: String(error?.message || error) }, 502);
      }
    }

    // OST anchor — the index-linked reference rate, from real Pyth FX feeds.
    if (path.startsWith('/anchor/')) {
      if (!env.__store) env.__store = { get: (k, fb) => kvGet(env, k, fb), put: (k, v, ttl) => kvPut(env, k, v, ttl) };
      const a = await handleAnchorRequest(request, env, { path, store: env.__store });
      if (a) return a;
      return json({ error: 'unknown anchor endpoint', path }, 404);
    }

    // SERVER-AUTHORITATIVE OSTG predictions. open computes entry odds from the
    // server's own market data (never the client's); resolve settles from the
    // server's price. Gated by PREDICT_LIVE (off until confirmed). See
    // prediction-ledger.js.
    if (path.startsWith('/play/predict/')) {
      const g = await walletAuthGuard(request, env, path, method);
      if (g.response) return g.response;
      request = g.request;
      if (!env.PREDICTION_LEDGER) return json({ ok: false, error: 'prediction_ledger_not_configured' }, 503);
      const pop = path.slice('/play/predict/'.length);
      const stub = env.PREDICTION_LEDGER.get(env.PREDICTION_LEDGER.idFromName('predictions-v1'));
      if (pop === 'open' && method === 'POST') {
        let b; try { b = await request.json(); } catch { return json({ ok: false, error: 'invalid_json' }, 400); }
        // Compute the server's YES odds for the round; the DO uses this, not any
        // client-supplied price, so entry shares can't be gamed.
        // Entry odds AND the price-to-beat both come from the CANONICAL round
        // (the same server data the hero/desk show the user), so a position is
        // opened, priced, and later settled against ONE consistent line.
        let oddsYes = 0.5, priceToBeat = null, priced = false, isBtcRound = false;
        try {
          const m = String(b.marketId || '').match(/^ost-btc5m-(\d+)$/);
          if (m) {
            isBtcRound = true;
            const openAt = Number(m[1]);
            if (!env.__store) env.__store = { get: (k, fb) => kvGet(env, k, fb), put: (k, v, ttl) => kvPut(env, k, v, ttl) };
            // The three pricing reads are independent — run them together (was ~3
            // sequential round-trips on every buy AND sell).
            const [canon, live, rec] = await Promise.all([
              getCanonicalBtcRound(env, { refresh: true }),   // a trade must price on a FRESH tick
              memGet('btc:latest') || kvGet(env, 'btc:latest', null),
              kvGet(env, 'round:' + openAt, null)
            ]);
            // LIVE PRICE = the canonical round's (the same NativeMarketHub data the desk
            // shows, refreshed every 5s). `btc:latest` lives in another isolate's memory and
            // a throttled KV copy up to 30 min old - trades were being priced on THAT, so
            // the fill/cash-out didn't match what the user saw. Nothing <20s old -> refuse.
            const canonLiveOk = canon && Number(canon.openAt) === openAt && Number(canon.livePrice) > 1000 && Date.now() - Number(canon.livePriceTs || canon.updatedAt || 0) < 20000;
            const kvLiveOk = live && Number(live.p || live.price) > 1000 && Date.now() - Number(live.t || live.ts || 0) < 20000;
            const livePrice = canonLiveOk ? Number(canon.livePrice) : (kvLiveOk ? Number(live.p || live.price) : NaN);
            // Only trust canon if it is THIS round; otherwise fall back to KV.
            const canonOpen = canon && Number(canon.openAt) === openAt ? Number(canon.openPrice) : NaN;
            const canonBeat = canon && Number(canon.openAt) === openAt ? Number(canon.priceToBeat) : NaN;
            const openPrice = Number.isFinite(canonOpen) && canonOpen > 0 ? canonOpen : Number(rec && rec.openPrice);
            const beat = Number.isFinite(canonBeat) && canonBeat > 0 ? canonBeat
              : (Number(rec && rec.priceToBeat) > 0 ? Number(rec.priceToBeat) : openPrice);
            if (Number.isFinite(openPrice) && openPrice > 0) {
              priceToBeat = Number.isFinite(beat) && beat > 0 ? beat : openPrice;
              if (Number.isFinite(livePrice)) {
                const msLeft = Math.max(0, (openAt + 5 * 60 * 1000) - Date.now());
                const o = serverComputeBtcOdds(openPrice, livePrice, msLeft, priceToBeat);
                if (o && Number.isFinite(o.yes)) { oddsYes = o.yes; priced = true; }
              }
            }
          }
        } catch (e) { console.warn('[predict/open] pricing failed', String(e && e.message || e).slice(0, 120)); }
        // REFUSE rather than fabricate: a BTC round with no fresh price used to open
        // at a silent 50/50 — a made-up price on a money path.
        if (isBtcRound && !priced) return json({ ok: false, error: 'price_unavailable', note: 'No fresh BTC price to price this position. Try again in a moment.' }, 503);
        return await doStubFetch(stub, 'https://prediction-ledger/open', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign({}, b, { oddsYes, priceToBeat }))
        }, 'prediction ledger');
      }
      if (pop === 'cashout' && method === 'POST') {
        let b; try { b = await request.json(); } catch { return json({ ok: false, error: 'invalid_json' }, 400); }
        // Early exit at the CURRENT server odds (never the client's), computed from
        // the same canonical round the open used, so a sell is priced on the exact
        // line the desk shows. openAt comes from the position id (p_<openAt>_…).
        let oddsYes = 0.5, priced = false;
        try {
          let openAt = 0;
          const im = String(b.id || '').match(/^p_(\d+)_/);
          if (im) openAt = Number(im[1]);
          if (!openAt) { const mm = String(b.marketId || '').match(/^ost-btc5m-(\d+)$/); if (mm) openAt = Number(mm[1]); }
          if (openAt > 0) {
            if (!env.__store) env.__store = { get: (k, fb) => kvGet(env, k, fb), put: (k, v, ttl) => kvPut(env, k, v, ttl) };
            // The three pricing reads are independent — run them together (was ~3
            // sequential round-trips on every buy AND sell).
            const [canon, live, rec] = await Promise.all([
              getCanonicalBtcRound(env, { refresh: true }),   // a trade must price on a FRESH tick
              memGet('btc:latest') || kvGet(env, 'btc:latest', null),
              kvGet(env, 'round:' + openAt, null)
            ]);
            // LIVE PRICE = the canonical round's (the same NativeMarketHub data the desk
            // shows, refreshed every 5s). `btc:latest` lives in another isolate's memory and
            // a throttled KV copy up to 30 min old - trades were being priced on THAT, so
            // the fill/cash-out didn't match what the user saw. Nothing <20s old -> refuse.
            const canonLiveOk = canon && Number(canon.openAt) === openAt && Number(canon.livePrice) > 1000 && Date.now() - Number(canon.livePriceTs || canon.updatedAt || 0) < 20000;
            const kvLiveOk = live && Number(live.p || live.price) > 1000 && Date.now() - Number(live.t || live.ts || 0) < 20000;
            const livePrice = canonLiveOk ? Number(canon.livePrice) : (kvLiveOk ? Number(live.p || live.price) : NaN);
            const canonOpen = canon && Number(canon.openAt) === openAt ? Number(canon.openPrice) : NaN;
            const canonBeat = canon && Number(canon.openAt) === openAt ? Number(canon.priceToBeat) : NaN;
            const openPrice = Number.isFinite(canonOpen) && canonOpen > 0 ? canonOpen : Number(rec && rec.openPrice);
            const beat = Number.isFinite(canonBeat) && canonBeat > 0 ? canonBeat
              : (Number(rec && rec.priceToBeat) > 0 ? Number(rec.priceToBeat) : openPrice);
            if (Number.isFinite(openPrice) && openPrice > 0 && Number.isFinite(livePrice)) {
              const msLeft = Math.max(0, (openAt + 5 * 60 * 1000) - Date.now());
              const o = serverComputeBtcOdds(openPrice, livePrice, msLeft, Number.isFinite(beat) && beat > 0 ? beat : openPrice);
              if (o && Number.isFinite(o.yes)) { oddsYes = o.yes; priced = true; }
            }
          }
        } catch (e) { console.warn('[predict/cashout] pricing failed', String(e && e.message || e).slice(0, 120)); }
        if (!priced) return json({ ok: false, error: 'price_unavailable', note: 'No fresh price to value this position right now. Try again in a moment — it still settles automatically at close.' }, 503);
        return await doStubFetch(stub, 'https://prediction-ledger/sell', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign({}, b, { oddsYes }))
        }, 'prediction ledger');
      }
      if (pop === 'resolve' && method === 'POST') {
        let b; try { b = await request.json(); } catch { return json({ ok: false, error: 'invalid_json' }, 400); }
        // Authoritative settle price = the round's REAL close price captured by
        // the NativeMarketHub at rollover — NOT the current price. If the round
        // has not rolled over yet there is no close price, so settlePrice stays
        // NaN and the ledger refuses to resolve (it NEVER guesses an outcome).
        // openAt is embedded in the position id (p_<openAt>_…); marketId is a
        // fallback for callers that pass it.
        let openAt = 0;
        const im = String(b.id || '').match(/^p_(\d+)_/);
        if (im) openAt = Number(im[1]);
        if (!openAt) { const mm = String(b.marketId || '').match(/^ost-btc5m-(\d+)$/); if (mm) openAt = Number(mm[1]); }
        let settlePrice = NaN;
        if (openAt > 0) {
          const rr = await getBtcRoundResult(env, openAt);
          if (rr && Number.isFinite(Number(rr.closePrice)) && Number(rr.closePrice) > 0) settlePrice = Number(rr.closePrice);
        }
        return await doStubFetch(stub, 'https://prediction-ledger/resolve', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign({}, b, { settlePrice }))
        }, 'prediction ledger');
      }
      if (pop === 'get' && method === 'GET') return await doStubFetch(stub, 'https://prediction-ledger/get?id=' + encodeURIComponent(url.searchParams.get('id') || ''), undefined, 'prediction ledger');
      if (pop === 'health') return await doStubFetch(stub, 'https://prediction-ledger/health', undefined, 'prediction ledger');
      return json({ ok: false, error: 'unknown prediction op' }, 404);
    }

    // ONE answer to "how much does this wallet have". See balance-truth.js.
    if (path === '/balance/truth') {
      const bt = await handleBalanceTruth(request, env, { path, url });
      if (bt) return bt;
    }

    // Purchase ledger health — proves the real-money path is on the Durable
    // Object and not back on the KV write budget.
    if (path === '/health/purchase') {
      if (!env.PURCHASE_LEDGER) return json({ ok: false, error: 'purchase_ledger_not_configured' }, 503);
      try {
        return json(await ledgerOp(env, { op: 'health' }));
      } catch (error) {
        return json({ ok: false, error: String(error?.message || error) }, 503);
      }
    }

    if (path.startsWith('/play/') || path === '/health/play') {
      const g = await walletAuthGuard(request, env, path, method);
      if (g.response) return g.response;
      if (!env.PLAY_LEDGER) return json({ ok: false, error: 'play_ledger_not_configured', code: 'play_ledger_not_configured', message: 'The play ledger is not configured.' }, 503);
      const id = env.PLAY_LEDGER.idFromName('global');
      return withAuthTag(await doStubFetch(env.PLAY_LEDGER.get(id), g.request, undefined, 'play ledger'), g.authTag);
    }

    // OST Live Price — devnet synthetic price engine. Additive, isolated.
    if (path.startsWith('/ost/')) {
      // Hand the price module the SAME tiered store (memory→cache→KV→D1→R2) the
      // rest of the worker uses, so its history/counters survive a KV-exhausted
      // day instead of resetting. It falls back to its own KV path if absent.
      if (!env.__store) env.__store = { get: (k, fb) => kvGet(env, k, fb), put: (k, v, ttl) => kvPut(env, k, v, ttl) };
      const ostResp = await handleOstPriceRequest(request, env, { path, method, url });
      if (ostResp) return ostResp;
    }

    // OST Realtime — WebSocket events for prices, orders, wallet alerts, games.
    if (path.startsWith('/realtime/')) {
      return handleRealtimeRequest(request, env, { path, method });
    }

    // OST Faucet Gate — shared per-wallet faucet state + anti-double-claim reservations.
    if (path === '/faucet/state' && method === 'GET') {
      if (!env.FAUCET_GATE) return json({ error: 'faucet_gate_not_configured' }, 503);
      const wallet = cleanText(url.searchParams.get('wallet') || '', 80);
      if (!wallet) return json({ error: 'missing_wallet' }, 400);
      const id = env.FAUCET_GATE.idFromName('global');
      const aliasUrl = new URL(request.url);
      aliasUrl.pathname = '/faucet/v1/state/' + encodeURIComponent(wallet);
      return doStubFetch(env.FAUCET_GATE.get(id), new Request(aliasUrl.toString(), request), undefined, 'faucet');
    }
    if (path.startsWith('/faucet/v1/')) {
      const g = await walletAuthGuard(request, env, path, method);
      if (g.response) return g.response;
      request = g.request;
      if (!env.FAUCET_GATE) return json({ error: 'faucet_gate_not_configured', code: 'faucet_gate_not_configured', message: 'The faucet is not configured.' }, 503);
      const id = env.FAUCET_GATE.idFromName('global');
      return withAuthTag(await doStubFetch(env.FAUCET_GATE.get(id), request, undefined, 'faucet'), g.authTag);
    }

    // ── Polymarket relay: /gamma/* /clob/* /data/* ───────────────────────────
    // The site sets OST_POLY_RELAY_URL to this worker and requests these
    // prefixes, but the routes never existed — every relayed fetch 404'd and
    // fell back to direct Polymarket (blocked/geo-limited for some testers).
    // GET-only, host-allowlisted, edge-cached 15s so heavy use never hammers
    // the upstream or this worker's limits.
    const RELAY_HOSTS = {
      '/gamma': 'https://gamma-api.polymarket.com',
      '/clob': 'https://clob.polymarket.com',
      '/data': 'https://data-api.polymarket.com'
      // NOTE: no Binance relay here on purpose — Binance returns 403 to
      // Cloudflare/datacenter IPs, so proxying it server-side does not work.
      // Browsers CAN reach data-api.binance.vision directly (api.binance.com is
      // the one that's CORS-blocked), so the client hits binance.vision first
      // and falls back to GET /spot below, which is Coinbase-backed and works
      // from the edge — that's the path for regions where Binance is blocked.
    };
    if (method === 'GET' && path === '/clob/prices-history') {
      try {
        const h = await priceHistory(url.searchParams);
        return h ? json(h, 200, { 'cache-control': 'public, max-age=30' }) : json({ error: 'invalid_token' }, 400);
      } catch (err) { return json({ error: 'history_unavailable', message: String(err?.message || err).slice(0, 120) }, 502); }
    }
    for (const prefix of Object.keys(RELAY_HOSTS)) {
      if (method === 'GET' && (path === prefix || path.startsWith(prefix + '/'))) {
        const upstream = RELAY_HOSTS[prefix] + path.slice(prefix.length) + url.search;
        const ttl = 15;
        try {
          const resp = await fetch(upstream, {
            headers: { accept: 'application/json', 'user-agent': 'ost-relay/1.0 (+https://ost-token.pages.dev)' },
            cf: { cacheTtl: ttl, cacheEverything: true }
          });
          const body = await resp.arrayBuffer();
          return new Response(body, {
            status: resp.status,
            headers: {
              ...CORS_HEADERS,
              'content-type': resp.headers.get('content-type') || 'application/json',
              'cache-control': 'public, max-age=' + ttl,
              'x-ost-relay': prefix.slice(1)
            }
          });
        } catch (err) {
          return json({ error: 'relay_failed', upstream: prefix, message: String(err?.message || err).slice(0, 200) }, 502);
        }
      }
    }

    // ── GET /store/health ─ which storage tier is carrying the load ──────────
    // Shows the backup chain live: memory -> cache -> KV -> D1 -> R2. A tier
    // that errors or runs out of quota is "tripped" (circuit breaker) and the
    // next tier carries writes/reads until it is retried.
    if (path === '/store/health' && method === 'GET') {
      return json({ ok: true, chain: ['memory', 'cache', 'kv', 'd1', 'r2'], tiers: storeHealth(env), ts: Date.now() });
    }

    // ── GET /store/selftest ─ prove the chain actually fails over ────────────
    if (path === '/store/selftest' && method === 'GET') {
      const key = 'store:selftest:' + Date.now();
      const value = { probe: true, at: Date.now() };
      const wrote = await kvPut(env, key, value, 300);
      const readBack = await kvGet(env, key, null);
      // Read straight out of D1 to prove the backup tier really holds a copy.
      let d1Copy = null;
      try {
        if (env.DB) {
          const row = await env.DB.prepare('SELECT v FROM kv WHERE k = ?').bind(key).first();
          d1Copy = row ? JSON.parse(row.v) : null;
        }
      } catch (_) {}
      return json({
        ok: !!wrote && !!readBack,
        wrote, readBack,
        d1HasIndependentCopy: !!d1Copy && d1Copy.probe === true,
        tiers: storeHealth(env)
      });
    }

    // ── GET /spot?symbol=BTCUSDT ─ edge-reachable spot price ─────────────────
    // The browser's Binance paths can be blocked (api.binance.com is CORS-
    // blocked everywhere; binance.vision + the ws stream are blocked in some
    // regions, e.g. CN). Binance also 403s Cloudflare IPs, so we CANNOT relay
    // it. Coinbase does answer from the edge — so this is the always-reachable
    // fallback tick source. 1s edge cache: all clients in the same second share
    // one upstream call.
    if (path === '/spot' && method === 'GET') {
      const symbol = String(url.searchParams.get('symbol') || '').toUpperCase();
      const MAP = { BTCUSDT: 'BTC-USD', ETHUSDT: 'ETH-USD', SOLUSDT: 'SOL-USD' };
      const pair = MAP[symbol];
      if (!pair) return json({ error: 'unsupported_symbol', symbol, supported: Object.keys(MAP) }, 400);
      try {
        const r = await fetch('https://api.coinbase.com/v2/prices/' + pair + '/spot', {
          headers: { accept: 'application/json' },
          cf: { cacheTtl: 1, cacheEverything: true }
        });
        const j = await r.json();
        const price = Number(j && j.data && j.data.amount);
        if (!Number.isFinite(price) || price <= 0) return json({ error: 'no_price', symbol }, 502);
        return json({ symbol, price, source: 'coinbase', ts: Date.now() }, 200,
          { 'cache-control': 'public, max-age=1', 'x-ost-spot': 'coinbase' });
      } catch (err) {
        return json({ error: 'spot_failed', message: String(err?.message || err).slice(0, 160) }, 502);
      }
    }

    // ── GET /bot/v1/info — machine-readable API index for AIs/bots/servers ──
    // CORS is * and all listed GETs are key-free, so agents, localhost scripts
    // and servers can integrate directly. This endpoint is the contract.
    if (path === '/bot/v1/info' && method === 'GET') {
      return json({
        ok: true,
        name: 'OST Bot API',
        version: 1,
        network: 'solana-devnet',
        mint: '383pTzoZ8Gp83dzk23ZnvLcfX2Sq32TAGN48CMQu2pAJ',
        app: 'https://ost-token.pages.dev',
        note: 'Devnet test tokens only — no real-money value. Read endpoints are public; rate-limit friendly (cache ~15s where marked).',
        endpoints: [
          { method: 'GET', path: '/bot/v1/info', desc: 'this API index' },
          { method: 'GET', path: '/health', desc: 'service health + BTC price + current 5-min round' },
          { method: 'GET', path: '/markets', desc: 'live OST-native prediction markets (BTC 5-min rounds)' },
          { method: 'GET', path: '/btc/round', desc: 'current server-authoritative BTC 5-min round' },
          { method: 'GET', path: '/btc/price', desc: 'live BTC spot used for rounds' },
          { method: 'GET', path: '/btc/ticks', desc: 'recent BTC tick history' },
          { method: 'GET', path: '/btc/history', desc: 'settled BTC 5-min round history' },
          { method: 'GET', path: '/positions/recent', desc: 'global recent bet feed (anonymized wallets)' },
          { method: 'GET', path: '/stocks/universe', desc: 'stock-mirror instrument list' },
          { method: 'GET', path: '/stocks/quotes', desc: 'stock-mirror live quotes' },
          { method: 'GET', path: '/launchpad/coins', desc: 'launchpad memecoin list + curves' },
          { method: 'GET', path: '/gamma/*', desc: 'Polymarket Gamma API relay (edge-cached 15s)' },
          { method: 'GET', path: '/clob/*', desc: 'Polymarket CLOB API relay (edge-cached 15s)' },
          { method: 'GET', path: '/data/*', desc: 'Polymarket data API relay (edge-cached 15s)' }
        ],
        realtime: {
          websocket: '/realtime/ws',
          desc: 'live prices, orders, wallet alerts, games (Durable Object hub)'
        },
        ts: Date.now()
      });
    }

    // ── GET /health ──────────────────────────────────────────────────────────
    // Dedicated RPC handoff for the client — served from the worker SECRET so
    // the Helius key is never committed to the repo. The client fetches this on
    // boot and points its Solana connection at it (fixes the public-devnet 429s).
    // Phase 1: extension wallets sign ONE challenge and get a 12h session token.
    if (path === '/auth/session' && method === 'POST') {
      let b; try { b = await request.json(); } catch (_) { b = null; }
      const r = await issueSession(env, b);
      return json(r, r.ok ? 200 : 401);
    }
    if (path === '/rpc-config' && method === 'GET') {
      // NET-2: once a domain-restricted BROWSER key exists (secret
      // SOLANA_BROWSER_RPC), browsers get ONLY that — the worker's own
      // SOLANA_DEVNET_RPC* keys stay server-side. Until it is set, keep serving
      // the current list so nothing regresses (rotating the exposed keys is OPS-5).
      const browserRpc = String(env.SOLANA_BROWSER_RPC || '').trim();
      if (/^https:\/\//.test(browserRpc)) {
        return json({ rpc: browserRpc, fallbacks: [], source: 'browser-key' }, 200, { 'cache-control': 'public, max-age=300' });
      }
      const fallbacks = [env.SOLANA_DEVNET_RPC_2, env.SOLANA_DEVNET_RPC_3, env.SOLANA_DEVNET_RPC_4].filter(function (u) { return u && /^https:\/\//.test(u); });
      // `source` says which case this is, so a check can see the ops step is
      // still pending without reading (or printing) any key.
      return json({ rpc: env.SOLANA_DEVNET_RPC || null, fallbacks: fallbacks, source: 'server-keys' }, 200, { 'cache-control': 'public, max-age=300' });
    }

    // ── SERVER-SIDE RPC PROXY ─ the resilience floor. When a browser's own RPC is
    // rate-limited into the ground (Helius quota spike at peak, public-devnet
    // throttle), the client can still get a blockhash and submit a signed tx
    // THROUGH the worker, which rotates across all 3 dedicated keys via withRpc.
    // The worker NEVER signs here — /rpc/send only relays a tx the wallet already
    // fully signed — so this cannot move pool funds; it is a pure RPC relay.
    if (path === '/rpc/blockhash' && method === 'GET') {
      poolEnsureRpc(env);
      try {
        const bh = await poolWithRpc('proxy-blockhash', function (conn) { return conn.getLatestBlockhash('confirmed'); });
        return json({ ok: true, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight },
          200, { 'cache-control': 'public, max-age=1' });   // 1s edge cache dampens stampedes without staleness
      } catch (e) {
        return json({ ok: false, error: 'blockhash_unavailable', message: String((e && e.message) || e).slice(0, 200) }, 503);
      }
    }
    if (path === '/rpc/send' && method === 'POST') {
      poolEnsureRpc(env);
      let body; try { body = await request.json(); } catch (_) { return json({ ok: false, error: 'invalid_json' }, 400); }
      const b64 = body && (body.tx || body.transaction || body.signedTx);
      if (!b64 || typeof b64 !== 'string' || b64.length > 6000) return json({ ok: false, error: 'invalid_tx' }, 400);
      let raw; try { raw = Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); }); }
      catch (_) { return json({ ok: false, error: 'invalid_base64' }, 400); }
      // A real signed tx is well over 100 bytes (64-byte sig + message). Reject
      // junk here so a malformed payload can't trigger the withRpc retry storm.
      if (raw.length < 100) return json({ ok: false, error: 'invalid_tx', message: 'transaction too small to be valid' }, 400);
      const skipPreflight = body && body.skipPreflight === true;
      // Contract C4: the txid is the first signature in the signed bytes, known
      // before sending — every answer carries it so the client can confirm by
      // sig instead of guessing (and never re-sign after an unknown outcome).
      let knownSig = '';
      try { if (raw[0] >= 1 && raw[0] < 128 && raw.length >= 65) knownSig = bs58.encode(raw.slice(1, 65)); } catch (_) {}
      // Same broadcaster as the pool's own sends (Pool.sendSerialized): once ANY
      // endpoint attempt timed out or lost its connection the tx may already be
      // out, and a later endpoint's preflight refusal ("Blockhash not found" on
      // a lagging node, or "insufficient funds" because the first copy landed)
      // is then NOT proof that nothing moved — that answer is 503 state_unknown
      // with the sig, never 422 "Nothing moved" (review R6, contract C4).
      try {
        const sent = await poolSendSerialized(raw, knownSig, { label: 'Relayed transaction', skipPreflight: skipPreflight });
        const sig = sent.sig || knownSig;
        if (sent.uncertain) {
          return json({ ok: false, error: 'state_unknown', code: 'state_unknown', send_failed: true, sig: sig || undefined, retryable: true, message: 'Could not confirm the transaction was sent. Check this signature before signing again: it may still land.' }, 503);
        }
        return json({ ok: true, sig: sig, alreadyProcessed: sent.alreadyProcessed ? true : undefined });
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (e && e.preBroadcast) {
          // Definitive: every attempt was refused before broadcast — nothing moved.
          if (e.code === 'rpc_unavailable' || e.code === 'rpc_not_configured') {
            return json({ ok: false, error: 'rpc_unavailable', code: 'rpc_unavailable', sig: knownSig || undefined, retryable: true, message: 'Solana could not be reached. Nothing was sent — try again.' }, 503);
          }
          const expired = e.code === 'blockhash_expired' || e.reason === 'blockhash_expired';
          const code = expired ? 'blockhash_expired' : (e.reason || e.code || 'simulation_failed');
          return json({ ok: false, error: 'simulation_failed', code: code, sig: knownSig || undefined, retryable: expired || e.code === 'rpc_refused', message: 'The network refused this transaction before it was sent. Nothing moved. ' + msg.slice(0, 200) }, 422);
        }
        return json({ ok: false, error: 'state_unknown', code: 'state_unknown', send_failed: true, sig: knownSig || undefined, retryable: true, message: 'Could not confirm the transaction was sent. Check this signature before signing again: it may still land. ' + msg.slice(0, 160) }, 503);
      }
    }

    // ── GET /quantum/entropy?n=N ─ REAL quantum randomness relayed from the ANU
    // vacuum-fluctuation QRNG (qrng.anu.edu.au). Server-side so the browser's CORS
    // wall can't block it. Bytes are genuine quantum entropy (photonic vacuum
    // noise), used to collapse the quantum-lab wavefunction. If ANU is unreachable
    // we say so honestly (source:"unavailable") and the client falls back to its
    // own CSPRNG, clearly labelled — never a fake "quantum" claim.
    if (path === '/quantum/entropy' && method === 'GET') {
      const n = Math.max(1, Math.min(256, Number(url.searchParams.get('n')) || 32));
      try {
        const ctrl = new AbortController();
        const to = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 5000);
        const r = await fetch('https://qrng.anu.edu.au/API/jsonI.php?length=' + n + '&type=uint8', {
          headers: { accept: 'application/json', 'user-agent': 'OST-API/1.0' }, signal: ctrl.signal
        });
        clearTimeout(to);
        const jd = await r.json().catch(() => null);
        if (jd && jd.success === true && Array.isArray(jd.data) && jd.data.length) {
          return json({ ok: true, source: 'anu-qrng-vacuum', quantum: true, data: jd.data, ts: Date.now() },
            200, { 'cache-control': 'no-store' });
        }
        return json({ ok: false, source: 'unavailable', quantum: false, error: 'qrng_no_data' }, 200, { 'cache-control': 'no-store' });
      } catch (e) {
        return json({ ok: false, source: 'unavailable', quantum: false, error: String(e && e.message || e) }, 200, { 'cache-control': 'no-store' });
      }
    }

    if (path === '/health' || path === '/') {
      const btcResult = await fetchBtcPrice();
      const round = currentRound();
      return json({
        ok: true,
        service: 'ost-api',
        version: '1.0',
        ts: new Date().toISOString(),
        edge: request.cf?.colo ?? 'unknown',
        btcPrice: btcResult?.price ?? null,
        btcSource: btcResult?.source ?? null,
        round,
        kv: !!env.OST_KV,
        endpoints: [
          'GET  /health',
          'GET  /btc/price',
          'GET  /btc/round',
          'GET  /btc/ticks',
          'GET  /btc/history',
          'GET  /ost/price',
          'GET  /ost/stats',
          'GET  /ost/history',
          'POST /ost/event',
          'GET  /realtime/v1/health',
          'GET  /realtime/v1/ws',
          'POST /realtime/v1/publish',
          'GET  /realtime/v1/events',
          'GET  /markets',
          'GET  /markets/:id',
          'GET  /markets/:id/book',
          'GET  /markets/:id/trades',
          'GET  /rounds/current',
          'POST /rounds/open-price',
          'GET  /positions/recent',
          'GET  /positions/recent',
          'GET  /positions/:wallet',
          'POST /positions',
          'GET  /wallet/events/:wallet',
          'POST /wallet/events',
          'POST /wallet/payouts',
          'GET  /wallet/payouts/recent',
          'GET  /wallet/payouts/:wallet',
          'GET  /launchpad/coins',
          'POST /launchpad/coins',
          'POST /launchpad/trade',
          'GET  /launchpad/ticks/:mint',
          'GET  /stocks/universe',
          'GET  /stocks/quotes',
          'GET  /stocks/:symbol',
          'GET  /stocks/:symbol/history',
          'GET  /stocks/orders/:wallet',
          'POST /stocks/orders',
          'GET  /topup/config',
          'POST /topup/intent',
          'POST /topup/checkout',
          'POST /topup/claim',
          'GET  /faucet/v1/state/:wallet',
          'POST /faucet/v1/reserve',
          'POST /faucet/v1/commit',
          'POST /faucet/v1/cancel',
          'POST /topup/crypto/verify',
          'GET  /topup/crypto/check/:intent',
          'POST /ghost/v2/memory/save',
          'GET  /ghost/v2/memory/recent',
          'GET  /mesh/v1/health',
          'GET  /mesh/v1/ice',
          'POST /mesh/v1/identity/announce',
          'GET  /mesh/v1/identity/lookup',
          'GET  /mesh/v1/directory',
          'GET  /mesh/v1/ws',
          'POST /mesh/v1/msg/send',
          'GET  /mesh/v1/msg/inbox',
          'POST /mesh/v1/msg/ack',
          'POST /mesh/v1/blob',
          'GET  /mesh/v1/blob/:id',
          'POST /mesh/v1/friend/request',
          'POST /mesh/v1/friend/respond',
          'GET  /mesh/v1/friend/list',
          'GET  /mesh/v1/presence',
          'POST /mesh/v1/presence',
          'POST /mesh/v1/signal/send',
          'GET  /mesh/v1/signal/inbox',
          'GET  /mesh/v1/feed/recent',
          'POST /mesh/v1/feed/post|react|reply|donate',
          'GET  /mesh/v1/social/feed|post|comments|stories|user|search|people|follows|notifs|media/:id',
          'POST /mesh/v1/social/media|profile|post|delete|react|comment|comment/delete|story|story/view|story/delete|follow|tip|notifs/seen',
          'GET  /launchpad/coins',
          'POST /launchpad/coins',
          'POST /launchpad/trade',
          'GET  /launchpad/ticks/:mint',
          'GET  /bot/v1/health',
          'GET  /bot/v1/markets',
          'GET  /bot/v1/markets/:id',
          'GET  /bot/v1/btc/round',
          'GET  /bot/v1/quote/:id',
          'GET  /bot/v1/positions/:wallet',
          'POST /bot/v1/order',
          'POST /bot/v1/order/cashout'
        ]
      });
    }

    // ── GET /btc/price ───────────────────────────────────────────────────────
    // Canonical live price. ALL clients pull from here so they see identical
    // numbers; the worker also locks the round open price + appends to the
    // shared tick ring on every call.
    if (path === '/btc/price' && method === 'GET') {
      // Serve from the shared ~900ms round cache when possible — same DO-load
      // relief as /btc/round (see below).
      const cachedRound = globalThis.__ostRoundCache;
      if (cachedRound && Date.now() - cachedRound.ts < 900 && Number(cachedRound.data && cachedRound.data.livePrice) > 1000) {
        const c = cachedRound.data;
        return json({
          price: Number(c.livePrice), currency: 'USD',
          source: c.livePriceSource || c.source || 'ost-canonical',
          round: { id: c.id, openAt: c.openAt, closeAt: c.closeAt, msLeft: Math.max(0, Number(c.closeAt) - Date.now()) },
          canonical: true, ts: new Date(Number(c.livePriceTs) || Date.now()).toISOString()
        }, 200, { 'cache-control': 'no-store', 'x-ost-cache': 'isolate' });
      }
      const canonical = await getCanonicalBtcRound(env, { refresh: true });
      if (canonical && Number(canonical.livePrice) > 1000) {
        return json({
          price: Number(canonical.livePrice),
          currency: 'USD',
          source: canonical.livePriceSource || canonical.source || 'ost-canonical',
          round: {
            id: canonical.id,
            openAt: canonical.openAt,
            closeAt: canonical.closeAt,
            msLeft: canonical.msLeft
          },
          canonical: true,
          ts: new Date(Number(canonical.livePriceTs) || Date.now()).toISOString()
        }, 200, { 'cache-control': 'no-store' });
      }
      const result = await fetchBtcPrice();
      if (!result) {
        // Surface the cached latest so the chart doesn't go blank when a
        // single upstream blip happens — memory first, KV only if cold.
        const cached = memGet('btc:latest') || await kvGet(env, 'btc:latest', null);
        if (cached) return json({ price: cached.p, currency: 'USD', source: cached.s || 'cached', stale: true, round: currentRound(), ts: new Date(cached.t).toISOString() }, 200, { 'cache-control': 'no-store' });
        return json({ error: 'all_feeds_failed', price: null }, 503);
      }
      const round = currentRound();
      await lockRoundOpenPrice(env, round, result.price, result.source);
      await appendBtcTick(env, round, result.price, result.source);
      return json({
        price: result.price,
        currency: 'USD',
        source: result.source,
        round,
        ts: new Date().toISOString()
      }, 200, { 'cache-control': 'no-store' });
    }

    // ── GET /btc/round ───────────────────────────────────────────────────────
    // Single source of truth for the 5-min BTC round. Every browser/bot in the
    // SAME round MUST get the SAME openPrice + livePrice + yesPriceNumber here.
    // Resolves the "user A sees 80¢ NO, user B sees 50¢ NO" discrepancy.
    // PERF: every client polls this at ~1.5s and EVERY request used to
    // serialize through the single NativeMarketHub DO — under load the DO
    // queued, responses lagged past the client's 4.5s freshness window, and
    // the round UI froze/guessed. A ~900ms isolate cache means all users in
    // the same second share ONE DO round-trip; data is at most 0.9s old,
    // well inside the ws-tick cadence that keeps prices live between polls.
    if (path === '/btc/round' && method === 'GET') {
      const now = Date.now();
      if (globalThis.__ostRoundCache && now - globalThis.__ostRoundCache.ts < 900) {
        return json(globalThis.__ostRoundCache.data, 200, { 'cache-control': 'no-store', 'x-ost-cache': 'isolate' });
      }
      const refresh = url.searchParams.get('refresh') !== '0';
      const data = await getCanonicalBtcRound(env, { refresh });
      if (data && Number(data.closeAt) > now) globalThis.__ostRoundCache = { ts: now, data };
      return json(data, 200, { 'cache-control': 'no-store' });
    }

    // ── GET /btc/round-result ─ the authoritative settled snapshot for a round.
    // Public read of the DO's rollover snapshot (real close price + outcome).
    // Used by OSTG settlement internally and by the client to show settled
    // results. Returns { found:false } until the round has actually closed.
    if (path === '/btc/round-result' && method === 'GET') {
      const openAt = Math.floor(Number(url.searchParams.get('openAt') || 0) / FIVE_MIN_MS) * FIVE_MIN_MS;
      if (!(openAt > 0)) return json({ found: false, error: 'openAt_required' }, 400);
      const rr = await getBtcRoundResult(env, openAt);
      return json(rr || { found: false, openAt }, 200, { 'cache-control': 'no-store' });
    }

    // ── GET /btc/ticks ───────────────────────────────────────────────────────
    // Shared tick ring for the chart. Every client renders the SAME ticks so
    // the BTC line and YES/NO probability line line up across all devices.
    // Optional ?openAt=<ms> selects a specific round bucket; default = current.
    if (path === '/btc/ticks' && method === 'GET') {
      const openAtParam = Number(url.searchParams.get('openAt'));
      const round = Number.isFinite(openAtParam) && openAtParam > 0
        ? { openAt: Math.floor(openAtParam / FIVE_MIN_MS) * FIVE_MIN_MS, closeAt: Math.floor(openAtParam / FIVE_MIN_MS) * FIVE_MIN_MS + FIVE_MIN_MS }
        : currentRound();
      const since = Number(url.searchParams.get('since')) || 0;
      const hubTicks = await getCanonicalBtcTicks(env, round.openAt, since, { refresh: round.openAt === currentRound().openAt });
      if (hubTicks) return json(hubTicks, 200, { 'cache-control': 'no-store' });
      const ringKey = `btc:ticks:${round.openAt}`;
      let ring = await kvGet(env, ringKey, []);
      if (!Array.isArray(ring)) ring = [];
      const isCurrentRound = round.openAt === currentRound().openAt;
      const lastTick = ring.length ? ring[ring.length - 1] : null;
      if (isCurrentRound && (!ring.length || Date.now() - Number(lastTick && lastTick.t || 0) > 800)) {
        const snapshot = await buildCanonicalBtcRound(env, { refresh: true });
        const livePrice = Number(snapshot && snapshot.livePrice);
        if (Number.isFinite(livePrice) && livePrice > 0) {
          const liveSource = snapshot.livePriceSource || 'ost-canonical';
          await appendBtcTick(env, round, livePrice, liveSource);
          const refreshedRing = await kvGet(env, ringKey, []);
          if (Array.isArray(refreshedRing) && refreshedRing.length) {
            ring = refreshedRing;
          } else {
            const syntheticTick = { t: Number(snapshot.livePriceTs) || Date.now(), p: livePrice, s: liveSource };
            ring = ring.concat([syntheticTick]).slice(-BTC_TICK_RING_MAX);
          }
        } else {
          const refreshedRing = await kvGet(env, ringKey, []);
          ring = Array.isArray(refreshedRing) ? refreshedRing : [];
        }
      }
      if (isCurrentRound && ring.length < 2) {
        const snapshot = await buildCanonicalBtcRound(env, { refresh: true });
        const openPrice = Number(snapshot && snapshot.openPrice);
        const livePrice = Number(snapshot && snapshot.livePrice) || openPrice;
        const liveTs = Number(snapshot && snapshot.livePriceTs) || Date.now();
        const synthetic = [];
        if (Number.isFinite(openPrice) && openPrice > 1000) {
          synthetic.push({ t: round.openAt, p: openPrice, s: snapshot.openPriceSource || 'binance-kline' });
        }
        if (Number.isFinite(livePrice) && livePrice > 1000) {
          synthetic.push({ t: Math.max(round.openAt + 1, liveTs), p: livePrice, s: snapshot.livePriceSource || snapshot.source || 'binance' });
        }
        if (synthetic.length) {
          const seen = new Set();
          ring = ring.concat(synthetic)
            .filter(t => Number.isFinite(Number(t && t.t)) && Number.isFinite(Number(t && t.p)) && Number(t.p) > 1000)
            .sort((a, b) => Number(a.t) - Number(b.t))
            .filter(t => {
              const key = `${Number(t.t)}:${Number(t.p)}`;
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            })
            .slice(-BTC_TICK_RING_MAX);
          await kvPut(env, ringKey, ring, 60 * 60 * 1);
        }
      }
      const ticks = since > 0 ? ring.filter(t => Number(t.t) > since) : ring;
      return json({
        openAt: round.openAt,
        closeAt: round.closeAt,
        ticks,
        count: ticks.length,
        ts: new Date().toISOString()
      }, 200, { 'cache-control': 'no-store' });
    }

    // ── GET /btc/history ─────────────────────────────────────────────────────
    if (path === '/btc/history' && method === 'GET') {
      try {
        const r = await fetch('https://api.coinbase.com/v2/prices/BTC-USD/historic?period=hour', {
          headers: { accept: 'application/json', 'user-agent': 'OST-API/1.0' },
          cf: { cacheTtl: 60, cacheEverything: true }
        });
        if (!r.ok) throw new Error('upstream ' + r.status);
        const j = await r.json();
        return json({ series: (j?.data?.prices || []).map(p => ({ t: p.time, p: Number(p.price) })), ts: new Date().toISOString() });
      } catch (e) {
        return json({ error: 'fetch_failed', message: String(e?.message || e), series: [] }, 502);
      }
    }

    // ── GET /rounds/current ──────────────────────────────────────────────────
    if (path === '/rounds/current' && method === 'GET') {
      // Return the canonical round so two browsers always see identical odds
      // and identical open price. Same payload as /btc/round, kept under both
      // paths for back-compat with older site builds.
      const data = await getCanonicalBtcRound(env, { refresh: true });
      return json({ ...data, ts: new Date().toISOString() }, 200, { 'cache-control': 'no-store' });
    }

    // ── POST /rounds/open-price ──────────────────────────────────────────────
    if (path === '/rounds/open-price' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json' }, 400); }
      const { openAt, openPrice } = body || {};
      if (!openAt || !Number.isFinite(Number(openPrice))) return json({ error: 'missing_fields', required: ['openAt', 'openPrice'] }, 400);
      const cleanOpenAt = Math.floor(Number(openAt) / FIVE_MIN_MS) * FIVE_MIN_MS;
      const round = { id: `ost-btc5m-${cleanOpenAt}`, openAt: cleanOpenAt, closeAt: cleanOpenAt + FIVE_MIN_MS, msLeft: Math.max(0, cleanOpenAt + FIVE_MIN_MS - Date.now()) };
      const existing = await kvGet(env, `round:${round.openAt}`, null);
      if (existing && Number.isFinite(Number(existing.openPrice)) && Number(existing.openPrice) > 0) {
        return json({ ok: true, openAt: round.openAt, openPrice: existing.openPrice, priceToBeat: existing.priceToBeat || existing.openPrice, source: existing.openPriceSource || 'locked', locked: true }, 200, { 'cache-control': 'no-store' });
      }
      const roundOpen = await fetchBtcRoundOpenPrice(round);
      const serverPrice = roundOpen && Number.isFinite(Number(roundOpen.price)) && Number(roundOpen.price) > 0
        ? Number(roundOpen.price)
        : Number(openPrice);
      const stored = await lockRoundOpenPrice(env, round, serverPrice, roundOpen && roundOpen.source || 'client-fallback');
      return json({ ok: true, openAt: round.openAt, openPrice: stored && stored.openPrice || serverPrice, priceToBeat: stored && stored.priceToBeat || serverPrice, source: stored && stored.openPriceSource || 'client-fallback', locked: true }, 200, { 'cache-control': 'no-store' });
    }

    // ── /gamma/* /clob/* /data/* — transparent CORS-safe Polymarket proxy ──
    // The site's prediction-modal.js calls relayBase()+'/gamma'/'/clob'/'/data',
    // expecting these to mirror Polymarket's gamma-api/clob/data-api hosts.
    // Without these passes the modal silently fails over to public CORS proxies
    // which throttle and produce the "stuck at 50%" symptom.
    const proxyMap = {
      '/gamma/': env.GAMMA_BASE || 'https://gamma-api.polymarket.com',
      '/clob/' : env.CLOB_BASE  || 'https://clob.polymarket.com',
      '/data/' : env.DATA_BASE  || 'https://data-api.polymarket.com'
    };
    for (const prefix in proxyMap) {
      if (path.startsWith(prefix)) {
        const upstream = proxyMap[prefix] + path.slice(prefix.length - 1) + (url.search || '');
        try {
          const r = await fetch(upstream, {
            method,
            headers: { accept: 'application/json', 'user-agent': 'OST-API/1.0' },
            cf: { cacheTtl: 5, cacheEverything: true }
          });
          const text = await r.text();
          return new Response(text, {
            status: r.status,
            headers: {
              ...CORS_HEADERS,
              'content-type': r.headers.get('content-type') || 'application/json',
              'cache-control': 'public, max-age=2'
            }
          });
        } catch (e) {
          return json({ error: 'upstream_failed', upstream, message: String(e?.message || e) }, 502);
        }
      }
    }

    // ── GET /markets ─────────────────────────────────────────────────────────
    // -- GET /kalshi/market?ticker=  live quote + 7d hourly history for ONE Kalshi market.
    // Kalshi 403s browsers (Origin-blocked), so this is the only way a client can get a
    // live Kalshi price - the catalog the site ships is a static deploy-time snapshot.
    // Called once when a user OPENS a market (never polled). Kalshi 429s Cloudflare's
    // shared egress IPs on back-to-back calls, so: quote cached 120s, history cached
    // 30 min under its own key, calls spaced + retried once, and a 429 serves the last
    // good copy marked stale instead of failing.
    if (path === '/kalshi/market' && method === 'GET') {
      const ticker = String(url.searchParams.get('ticker') || '').trim().toUpperCase();
      if (!/^[A-Z0-9._-]{3,96}$/.test(ticker)) return json({ ok: false, error: 'bad_ticker' }, 400);
      const KB = 'https://api.elections.kalshi.com/trade-api/v2';
      const cache = caches.default;
      const kq = new Request('https://kalshi-cache.internal/q/' + encodeURIComponent(ticker));
      const kqStale = new Request('https://kalshi-cache.internal/qs/' + encodeURIComponent(ticker));
      const kh = new Request('https://kalshi-cache.internal/h/' + encodeURIComponent(ticker));
      const readC = async (k) => { try { const r = await cache.match(k); return r ? await r.json() : null; } catch (_) { return null; } };
      const writeC = (k, v, ttl) => { try { const pr = cache.put(k, new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=' + ttl } })); if (ctx && ctx.waitUntil) ctx.waitUntil(pr); } catch (_) {} };
      const kget = async (u) => { for (let a = 0; a < 3; a++) { try { const r = await fetch(u, { headers: { accept: 'application/json' } }); if (r.status !== 429) return r; } catch (_) { return null; } await new Promise(z => setTimeout(z, 600 + a * 700)); } return { ok: false, status: 429 }; };

      let quote = await readC(kq), quoteStale = false, upstream = 0;
      if (!quote) {
        const r = await kget(KB + '/markets/' + encodeURIComponent(ticker));
        upstream = r ? r.status : 0;
        if (r && r.status === 404) return json({ ok: false, error: 'market_not_found' }, 404);
        let mk = null; if (r && r.ok) { try { mk = (await r.json()).market || null; } catch (_) {} }
        if (mk) {
          const pick = (k) => (mk[k] != null && mk[k] !== '' ? Number(mk[k]) : null);
          quote = { status: mk.status || null, closeTime: mk.close_time || null, eventTicker: mk.event_ticker || null,
            yesBid: pick('yes_bid_dollars'), yesAsk: pick('yes_ask_dollars'), noBid: pick('no_bid_dollars'), noAsk: pick('no_ask_dollars'),
            last: pick('last_price_dollars'), volume24h: pick('volume_24h_fp'), quoteTs: Date.now() };
          writeC(kq, quote, 120); writeC(kqStale, quote, 86400);
        } else { quote = await readC(kqStale); quoteStale = !!quote; }
      }
      if (!quote) return json({ ok: false, error: 'kalshi_unavailable', upstream }, 502, { 'cache-control': 'no-store' });

      let hist = await readC(kh), historyStatus = hist ? 'cache' : 0;
      if (!hist) {
        if (upstream) await new Promise(z => setTimeout(z, 450));   // do not fire back-to-back at Kalshi
        const now = Math.floor(Date.now() / 1000);
        // History = REAL trade prints. (Kalshi's candlestick endpoint 429s datacenter IPs
        // every time - measured 2026-09-18 - so it is not attempted.)
        {
          const tr = await kget(KB + '/markets/trades?ticker=' + encodeURIComponent(ticker) + '&limit=400&min_ts=' + (now - 7 * 86400));
          historyStatus = tr ? tr.status : 0;
          if (tr && tr.ok) {
            const pts = [];
            try { for (const t of ((await tr.json()).trades || [])) { const pz = t.yes_price_dollars != null ? Number(t.yes_price_dollars) : Number(t.yes_price) / 100; const tt = Date.parse(t.created_time); if (Number.isFinite(pz) && pz >= 0 && pz <= 1 && tt > 0) pts.push({ t: tt, p: pz }); } } catch (_) {}
            pts.sort((a, b2) => a.t - b2.t);
            hist = { pts, histTs: Date.now(), from: 'trades' }; writeC(kh, hist, 1800);
          }
        }
      }
      return json(Object.assign({ ok: true, ticker }, quote, { quoteStale, history: hist ? hist.pts : [], historyOk: !!hist, historyStatus, ts: Date.now() }), 200, { 'cache-control': 'no-store' });
    }

    if (path === '/markets' && method === 'GET') {
      const limit = Number(url.searchParams.get('limit') || 60);
      const active = await fetchActiveMarkets(env, limit);
      const raw = active.raw;
      if (!raw) return json({ error: 'upstream_failed', markets: [] }, 502, { 'cache-control': 'no-store' });
      const markets = (Array.isArray(raw) ? raw : raw.markets || []).map(normaliseMarket);
      return json({ markets, count: markets.length, stale: !!active.stale, source: active.source, cachedAt: active.cachedAt || null, ts: new Date().toISOString() },
        200, { 'cache-control': 'no-store' });
    }


    // -- GET /markets/state/:id - OST native market-maker state ---------------
    const nativeStateMatch = path.match(/^\/markets\/state\/([^/]+)$/);
    if (nativeStateMatch && method === 'GET') {
      const marketId = decodeURIComponent(nativeStateMatch[1]);
      const baseYes = cleanProbability(url.searchParams.get('baseYes'));
      const state = await getNativeMarketState(env, marketId, baseYes);
      return json({ ok: true, marketId, state, ts: new Date().toISOString() }, 200, { 'cache-control': 'no-store' });
    }
    // ── GET /markets/:id  ────────────────────────────────────────────────────
    const mktMatch = path.match(/^\/markets\/([^/]+)$/);
    if (mktMatch && method === 'GET') {
      const id = decodeURIComponent(mktMatch[1]);
      const detail = await fetchMarketDetail(env, id);
      const gmkt = detail.raw;
      const [book, trades, history] = await Promise.all([
        polyClob(env, '/book', `token_id=${encodeURIComponent(id)}`),
        polyClob(env, '/trades', `market=${encodeURIComponent(id)}&limit=20`),
        priceHistory(new URLSearchParams({ market: id, interval: '1d', fidelity: '10' })).catch(() => null)
      ]);
      if (!gmkt) return json({ error: 'market_not_found', id }, 404);
      return json({
        market: normaliseMarket(gmkt),
        book: book || null,
        trades: (Array.isArray(trades) ? trades : trades?.data || []).slice(0, 20),
        history: (history?.history || history?.prices || []).map(p => ({ t: p.t || p.time, p: Number(p.p || p.price) })),
        stale: !!detail.stale,
        source: detail.source,
        cachedAt: detail.cachedAt || null,
        ts: new Date().toISOString()
      }, 200, { 'cache-control': 'no-store' });
    }

    // ── GET /markets/:id/book ─────────────────────────────────────────────────
    const bookMatch = path.match(/^\/markets\/([^/]+)\/book$/);
    if (bookMatch && method === 'GET') {
      const tokenId = decodeURIComponent(bookMatch[1]);
      const book = await polyClob(env, '/book', `token_id=${encodeURIComponent(tokenId)}`);
      if (!book) return json({ error: 'book_unavailable', tokenId }, 502);
      return json(book, 200, { 'cache-control': 'no-store' });
    }

    // ── GET /markets/:id/trades ──────────────────────────────────────────────
    const tradesMatch = path.match(/^\/markets\/([^/]+)\/trades$/);
    if (tradesMatch && method === 'GET') {
      const marketId = decodeURIComponent(tradesMatch[1]);
      const trades = await polyClob(env, '/trades', `market=${encodeURIComponent(marketId)}&limit=20`);
      const list = Array.isArray(trades) ? trades : trades?.data || [];
      return json({ trades: list.slice(0, 20), ts: new Date().toISOString() });
    }

    // ── GET /positions/recent ─ GLOBAL FEED of all bets across all wallets ──
    // Powers the shared "Recent ticks" ribbon so every user sees what every
    // other OST user just bought, on which market, at what price.
    if (path === '/positions/recent' && method === 'GET') {
      const limit = Math.min(200, Number(url.searchParams.get('limit') || 60));
      const marketIdFilter = cleanText(url.searchParams.get('marketId') || '', 128);
      if (!env.OST_KV) return json({ recent: [], note: 'KV not configured' });
      const hubMarketFilter = marketIdFilter === 'ost-btc5m' ? '' : marketIdFilter;
      const hubRows = await getNativeRecentPositionsFromHub(env, hubMarketFilter, limit);
      const recent = await kvGet(env, 'positions:recent', []);
      // PRD-7 / MK-LABELS-MINOR: legacy rows synced under pseudo-wallets
      // ('credits', 'ostg', …) are not a wallet anyone traded from — the public
      // feed only shows rows from a real base58 wallet.
      const rows = mergeRecentPositionRows((Array.isArray(hubRows) ? hubRows : []).concat(recent))
        .filter(record => record && isLikelySolanaAddress(String(record.wallet || '')));
      const filteredRows = marketIdFilter
        ? rows.filter(record => recentPositionMatchesMarket(record, marketIdFilter))
        : rows;
      return json({ recent: filteredRows.slice(0, limit), marketId: marketIdFilter || null, ts: new Date().toISOString() }, 200, { 'cache-control': 'no-store' });
    }

    // ── Prediction-market comments ─ REAL per-market thread, Mesh-identity linked
    // A public append-only comment thread keyed by marketId. Every row is a real
    // OST wallet (identity = the connected wallet); the poster's Mesh handle is
    // carried through so the client can link a comment back to that user in the
    // OST Mesh social layer. Stored server-side (KV+D1), capped, flood-guarded.
    // Not money — eventual consistency is fine here.
    if (path === '/predict/comments' && method === 'GET') {
      const marketId = cleanText(url.searchParams.get('marketId') || '', 128);
      if (!marketId) return json({ error: 'marketId_required' }, 400);
      const list = await kvGet(env, `comments:${marketId}`, []);
      const rows = Array.isArray(list) ? list : [];
      return json({ comments: rows.slice(-120), marketId, count: rows.length }, 200, { 'cache-control': 'no-store' });
    }
    if (path === '/predict/comments' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json' }, 400); }
      const wallet = String((body && body.wallet) || '').slice(0, 64);
      const text = cleanText((body && body.text) || '', 280);
      const marketId = cleanText((body && body.marketId) || '', 128);
      if (!wallet || !text || !marketId) {
        return json({ error: 'missing_fields', required: ['wallet', 'marketId', 'text'] }, 400);
      }
      const handle = cleanText((body && body.handle) || '', 40);
      const key = `comments:${marketId}`;
      const existing = await kvGet(env, key, []);
      const arr = Array.isArray(existing) ? existing : [];
      // per-wallet flood guard: 1 comment / 5s
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i] && arr[i].wallet === wallet) {
          if (Date.now() - Number(arr[i].ts || 0) < 5000) return json({ error: 'slow_down' }, 429);
          break;
        }
      }
      const comment = {
        id: crypto.randomUUID(),
        wallet,
        walletShort: wallet.slice(0, 4) + '…' + wallet.slice(-4),
        handle: handle || (wallet.slice(0, 4) + '…' + wallet.slice(-4)),
        text,
        ts: Date.now()
      };
      arr.push(comment);
      await kvPut(env, key, arr.slice(-200));
      return json({ ok: true, comment });
    }

    // ── GET /positions/:wallet ────────────────────────────────────────────────
    const posMatch = path.match(/^\/positions\/([^/]+)$/);
    if (posMatch && method === 'GET') {
      const wallet = decodeURIComponent(posMatch[1]);
      if (!env.OST_KV) return json({ positions: [], note: 'KV not configured — positions are local-only', wallet });
      const positions = await recordBucketGet(env, `positions:${wallet}`, []);
      return json({ positions: Array.isArray(positions) ? positions : [], wallet, ts: new Date().toISOString() }, 200, { 'cache-control': 'no-store' });
    }

    // ── POST /positions ───────────────────────────────────────────────────────
    // SRV-3: wallet-signed (isProtectedPath) — body.wallet must be the signer,
    // so nobody can write a "won" record into another wallet's list.
    // NET-3: idempotent by id — an unchanged re-post writes nothing and
    // publishes nothing (every tab used to re-POST up to 80 orders per event).
    // PRD-4: a client-shared fill / cash-out is not re-priced after the fact.
    if (path === '/positions' && method === 'POST') {
      const g = await walletAuthGuard(request, env, path, method);
      if (g.response) return g.response;
      request = g.request;
      let body;
      try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json' }, 400); }
      const { wallet, marketId, marketTitle, side, stake, price, ts, signature } = body || {};
      if (!wallet || !marketId || !side || !Number.isFinite(Number(stake))) {
        return json({ error: 'missing_fields', required: ['wallet', 'marketId', 'side', 'stake'] }, 400);
      }
      // A verified signer may only write ITS OWN list (bodyWalletMatches skips
      // short pseudo-wallet names, so check the exact value here).
      if (String(g.authTag || '').indexOf('ok:') === 0 && String(wallet) !== String(request.headers.get('x-ost-wallet') || '')) {
        return json({ ok: false, error: 'wallet_auth_required', code: 'wallet_auth_required', reason: 'wallet_mismatch', serverTime: Date.now(), message: 'You can only record positions for the wallet that signed this request.' }, 401);
      }
      if (!env.OST_KV) return json({ ok: true, stored: false, note: 'KV not configured — position not persisted server-side' });
      const createdAt = toMs(body.createdAt || ts);
      const incomingId = cleanText(body.id || signature || '', 128);
      const walletKey = `positions:${wallet}`;
      const findPrior = bucket => (incomingId && Array.isArray(bucket)
        ? bucket.find(item => item && (item.id === incomingId || (signature && item.signature === signature)))
        : null) || null;
      // A ticket that is already sold / cashed / resolved never goes back to
      // 'open' because a stale tab or device re-posts its old copy.
      const staleReopen = (prior, next) => !!(prior && positionIsClosed(prior) && !positionIsClosed(next));
      const fp = positionFingerprint(body);
      // Cheap pre-check (one read, no write, no publish) for the common
      // unchanged re-post; the write below re-checks against the fresh bucket.
      const seen = findPrior(await recordBucketGet(env, walletKey, []));
      if (seen && (seen.fp === fp || staleReopen(seen, body))) {
        return withAuthTag(json({ ok: true, stored: true, unchanged: true, record: seen, marketState: null, flowRecord: null }), g.authTag);
      }
      // The server re-prices only markets IT quotes (the BTC 5-min desk and
      // native-*). ETH/SOL fast markets and server-ledger tickets (p_…) keep
      // the client's own fill: re-pricing them made the stored shares/payout
      // disagree with what the user was quoted and paid (PRD-4).
      const serverQuoted = isServerQuotedMarket(marketId, incomingId);
      const paidCashout = !!cleanText(body.cashoutSig || '', 128);
      const nativeMarketStateBefore = serverQuoted && !paidCashout && isOstNativeMarketId(marketId, body.source)
        ? await getNativeMarketState(env, String(marketId), body.baseYesPrice != null ? body.baseYesPrice : body.fairYesPrice)
        : null;
      const sideUp = String(side).toUpperCase() === 'NO' ? 'NO' : 'YES';
      const nativeOpenPosition = nativeMarketStateBefore ? !positionIsClosed(body) : false;
      const nativeSellPosition = nativeMarketStateBefore ? positionIsSellCashout(body) : false;
      const nativeQuotePrice = nativeOpenPosition
        ? nativeTradePriceFromState(nativeMarketStateBefore, sideUp, 'buy')
        : nativeSellPosition
          ? nativeTradePriceFromState(nativeMarketStateBefore, sideUp, 'sell')
        : price;
      // MK-RECORD-SERVER: a client-quoted ticket records the price it was
      // actually FILLED at (fillPrice = stake / shares), not the quote mid the
      // client also sends as `price`; the mid stays on the record as quoteMid.
      const fillNum = Number(body.fillPrice);
      const clientFill = !serverQuoted && Number.isFinite(fillNum) && fillNum > 0 && fillNum < 1 ? fillNum : null;
      const inferredPrices = nativeOpenPosition
        ? inferBinaryPrices(side, nativeQuotePrice, nativeMarketStateBefore.yesPriceNumber, nativeMarketStateBefore.noPriceNumber)
        : nativeSellPosition
          ? inferBinaryPrices(side, nativeQuotePrice, null, null)
          : inferBinaryPrices(side, clientFill != null ? clientFill : price, body.yesPrice, body.noPrice);
      let inferredShares = nativeOpenPosition
        ? (inferredPrices.price > 0 ? Number(stake) / inferredPrices.price : cleanNumber(body.shares))
        : cleanNumber(body.shares);
      if (nativeSellPosition && !(inferredShares > 0)) {
        inferredShares = cleanNumber(body.potentialReturn, 0) || cleanNumber(body.shares, 0) || 0;
      }
      const inferredPotentialReturn = nativeOpenPosition
        ? (inferredShares > 0 ? inferredShares : cleanNumber(body.potentialReturn))
        : cleanNumber(body.potentialReturn);
      const centralSellValue = nativeSellPosition && inferredShares > 0 && inferredPrices.price > 0
        ? inferredShares * inferredPrices.price
        : null;
      const reportedSellValue = cleanNumber(body.sellValue, null) ?? cleanNumber(body.cashoutOst, null);
      const safeSellValue = centralSellValue != null
        ? Math.max(0, Math.min(Number.isFinite(reportedSellValue) && reportedSellValue >= 0 ? reportedSellValue : centralSellValue, centralSellValue))
        : cleanNumber(body.sellValue);
      const nativeVaultTrade = !!nativeMarketStateBefore;
      const nativeQuoteAction = nativeSellPosition ? 'sell-bid' : nativeOpenPosition ? 'buy-ask' : '';
      const nativeSelectedBid = nativeVaultTrade ? nativeTradePriceFromState(nativeMarketStateBefore, sideUp, 'sell') : null;
      const nativeSelectedAsk = nativeVaultTrade ? nativeTradePriceFromState(nativeMarketStateBefore, sideUp, 'buy') : null;
      const baseRecord = {
        id: incomingId || crypto.randomUUID(),
        wallet: String(wallet).slice(0, 64),
        walletShort: String(wallet).slice(0, 4) + '…' + String(wallet).slice(-4),
        marketId: String(marketId).slice(0, 128),
        conditionId: cleanText(body.conditionId || body.condition_id || '', 128),
        marketTitle: cleanText(marketTitle || body.title || '', 200),
        title: cleanText(body.title || marketTitle || '', 200),
        topic: cleanText(body.topic || '', 64),
        source: cleanText(body.source || 'polymarket', 32),
        side: sideUp,
        stake: Number(stake),
        price: inferredPrices.price,
        yesPrice: inferredPrices.yesPrice,
        noPrice: inferredPrices.noPrice,
        shares: inferredShares,
        potentialReturn: inferredPotentialReturn,
        closeAtMs: cleanNumber(body.closeAtMs, 0),
        clobTokenIds: Array.isArray(body.clobTokenIds) ? body.clobTokenIds.map(v => cleanText(v, 128)).slice(0, 8) : [],
        sourceUrl: cleanText(body.sourceUrl || '', 500),
        signature: signature ? String(signature).slice(0, 128) : null,
        sig: signature ? String(signature).slice(0, 128) : null,
        ts: new Date(createdAt).toISOString(),
        createdAt,
        status: cleanText(body.status || 'open', 32),
        cashoutKind: cleanText(body.cashoutKind || '', 40),
        cashoutSig: cleanText(body.cashoutSig || '', 128),
        cashoutOst: nativeSellPosition && safeSellValue != null ? safeSellValue : cleanNumber(body.cashoutOst),
        cashoutAt: cleanNumber(body.cashoutAt, 0),
        sellPrice: nativeSellPosition ? inferredPrices.price : cleanNumber(body.sellPrice),
        sellValue: nativeSellPosition && safeSellValue != null ? safeSellValue : cleanNumber(body.sellValue),
        finalYesPrice: nativeSellPosition && inferredPrices.yesPrice != null ? inferredPrices.yesPrice : cleanNumber(body.finalYesPrice),
        finalNoPrice: nativeSellPosition && inferredPrices.noPrice != null ? inferredPrices.noPrice : cleanNumber(body.finalNoPrice),
        resolvedAt: cleanNumber(body.resolvedAt, 0),
        nativeMarketMaker: nativeVaultTrade,
        counterparty: nativeVaultTrade ? 'ost-native-vault' : cleanText(body.counterparty || '', 64),
        liquidityProvider: nativeVaultTrade ? 'ost-native-market-maker' : cleanText(body.liquidityProvider || '', 64),
        shareIssuer: nativeOpenPosition ? 'ost-native-vault' : cleanText(body.shareIssuer || '', 64),
        shareRedeemer: nativeSellPosition ? 'ost-native-vault' : cleanText(body.shareRedeemer || '', 64),
        quoteAction: nativeQuoteAction || cleanText(body.quoteAction || '', 32),
        quoteModel: nativeVaultTrade ? 'ost-native-bid-ask-v2' : cleanText(body.quoteModel || '', 48),
        quotePrice: nativeVaultTrade ? inferredPrices.price : cleanNumber(body.quotePrice),
        askPrice: nativeSelectedAsk,
        bidPrice: nativeSelectedBid,
        vaultSpread: nativeVaultTrade ? cleanNumber(nativeMarketStateBefore.vaultSpread || nativeMarketStateBefore.vaultEdge, 0) : cleanNumber(body.vaultSpread),
        vaultEdge: nativeVaultTrade ? cleanNumber(nativeMarketStateBefore.vaultEdge || nativeMarketStateBefore.vaultSpread, 0) : cleanNumber(body.vaultEdge),
        vaultFlow: nativeOpenPosition ? 'share-sale' : nativeSellPosition ? 'share-buyback' : cleanText(body.vaultFlow || '', 48),
        vaultGrossInOst: nativeOpenPosition ? Number(stake) : 0,
        vaultGrossOutOst: nativeSellPosition && safeSellValue != null ? safeSellValue : 0,
        sharesCreated: nativeOpenPosition ? inferredShares : 0,
        sharesRedeemed: nativeSellPosition ? inferredShares : 0,
        fillPrice: clientFill,
        quoteMid: clientFill != null ? cleanProbability(price) : null,
        fp,
        syncedAt: Date.now()
      };
      // Per-wallet bucket (keep last 100, newest first). A compare-and-swap
      // update: the prior-dependent rules below run on the FRESH bucket, and a
      // concurrent write from another isolate is never overwritten.
      const upd = await recordBucketUpdate(env, walletKey, bucket => {
        const prior = findPrior(bucket);
        if (prior && (prior.fp === fp || staleReopen(prior, baseRecord))) return { write: false, unchanged: true, record: prior };
        const record = clonePlain(baseRecord);
        if (prior) {
          // First write wins for the ENTRY fill: a later re-post (status change,
          // another tab) never re-prices what the user already bought.
          for (const k of ['price', 'yesPrice', 'noPrice', 'shares', 'potentialReturn', 'askPrice', 'quotePrice', 'sharesCreated', 'vaultGrossInOst', 'fillPrice', 'quoteMid']) {
            if (prior[k] != null && Number.isFinite(Number(prior[k])) && Number(prior[k]) > 0) record[k] = prior[k];
          }
          // A cash-out that was already paid keeps the amount it was paid at.
          if (prior.cashoutSig && Number.isFinite(Number(prior.cashoutOst)) && (!record.cashoutSig || record.cashoutSig === prior.cashoutSig)) {
            record.cashoutSig = prior.cashoutSig;
            record.cashoutOst = prior.cashoutOst;
            if (prior.sellValue != null) record.sellValue = prior.sellValue;
          }
        }
        if (paidCashout && !(prior && prior.cashoutSig)) {
          // The payout already happened (it has a signature): record what was
          // actually paid, never a server re-quote taken later. A sell value of
          // 0 next to a paid amount is a missing value, not a free sell.
          const paid = cleanNumber(body.cashoutOst, null) ?? cleanNumber(body.sellValue, null);
          const sv = cleanNumber(body.sellValue, null);
          if (paid != null && paid >= 0) { record.cashoutOst = paid; record.sellValue = sv != null && sv > 0 ? sv : paid; }
        }
        return { value: mergeNewest(bucket, record, 100), record };
      });
      if (upd.write === false) {
        return withAuthTag(json({ ok: true, stored: true, unchanged: true, record: upd.record, marketState: null, flowRecord: null }), g.authTag);
      }
      if (!upd.stored) {
        return withAuthTag(json({ ok: false, stored: false, error: 'store_busy', code: 'store_busy', retryable: true, message: 'Could not save this ticket record right now — it is safe to retry.' }, 503), g.authTag);
      }
      const record = upd.record;
      // Global recent feed (keep last 100). A resolution (won / lost / settled)
      // is not a trade and leaves the feed as it is (flowRecord null).
      const flowRecord = recentFlowRecordForPosition(record);
      if (flowRecord) {
        const recent = await kvGet(env, 'positions:recent', []);
        rememberRecentPositionHot(flowRecord);
        await kvPut(env, 'positions:recent', mergeNewest(recent, flowRecord, 100), 60 * 60 * 24 * 7);
      }
      const marketState = await applyNativePositionToMarketState(env, record, nativeMarketStateBefore ? nativeMarketStateBefore.baseYesPrice : null);
      publishPositionRealtime(env, record, marketState, flowRecord);
      return withAuthTag(json({ ok: true, stored: true, record, marketState, flowRecord: flowRecord !== record ? flowRecord : null }), g.authTag);
    }

    // ── GET /wallet/events/:wallet ──────────────────────────────────────────
    const walletEventsMatch = path.match(/^\/wallet\/events\/([^/]+)$/);
    if (walletEventsMatch && method === 'GET') {
      const wallet = decodeURIComponent(walletEventsMatch[1]);
      // Served newest first, at most WALLET_EVENTS_SERVE_MAX rows (default
      // 200). The bucket itself keeps the newest 300 (mergeWalletEvent's
      // limit), so ?limit=300 — what the live wallet page asks for — is the
      // whole bucket; de-duplication is one O(n) pass (publicWalletEvents).
      const limit = Math.max(1, Math.min(WALLET_EVENTS_SERVE_MAX, Number(url.searchParams.get('limit')) || 200));
      if (!env.OST_KV) return json({ events: [], note: 'KV not configured', wallet });
      const events = publicWalletEvents(await recordBucketGet(env, `wallet:events:${wallet}`, []));
      return json({ events: events.slice(0, limit), wallet, ts: new Date().toISOString() }, 200, { 'cache-control': 'no-store' });
    }

    // ── POST /wallet/events ─────────────────────────────────────────────────
    if (path === '/wallet/events' && method === 'POST') {
      // Wallet-signed (isProtectedPath): this log is shown on every device of
      // the wallet and its rows raise toasts there, so only the wallet itself
      // may write to it. It was listed as protected but never checked — an
      // unsigned POST could add a fake "won 1000" row to any wallet or rewrite
      // an existing row's amount by re-posting its kind + signature.
      // Callers (live site, docs/ at c588d7a): exactly ONE client call site
      // POSTs here — docs/wallet-extras.js shareWalletEvent(), through
      // window.fetch, which docs/ost-auth.js wraps and signs for this path
      // (its isProtected lists '/wallet/events'); the FaucetGate and the
      // play/stock writers append server-side (recordBucketUpdate), never over
      // HTTP. No live caller posts unsigned, so there is no unsigned
      // compatibility path; WALLET_EVENTS_AUTH_MODE = "log" is the rollback
      // knob (wrangler.toml) if one ever has to be re-opened.
      const g = await walletAuthGuard(request, env, path, method);
      if (g.response) return g.response;
      request = g.request;
      let body;
      try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json' }, 400); }
      const wallet = cleanText(body?.wallet || '', 64);
      const kind = cleanText(body?.kind || '', 48);
      if (!wallet || !kind) return json({ error: 'missing_fields', required: ['wallet', 'kind'] }, 400);
      // SECURITY: this log is rendered on every client's wallet page. Only a real
      // wallet address, a token-like kind, and signature-shaped sigs are accepted.
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) return json({ error: 'invalid_wallet' }, 400);
      // A verified signer may only write ITS OWN activity log.
      if (String(g.authTag || '').indexOf('ok:') === 0 && wallet !== String(request.headers.get('x-ost-wallet') || '')) {
        return json({ ok: false, error: 'wallet_auth_required', code: 'wallet_auth_required', reason: 'wallet_mismatch', serverTime: Date.now(), message: 'You can only record activity for the wallet that signed this request.' }, 401);
      }
      if (!/^[a-z0-9][a-z0-9:_.-]{0,47}$/i.test(kind)) return json({ error: 'invalid_kind' }, 400);
      const sigIn = cleanText(body.sig || body.signature || '', 128);
      if (sigIn && !/^[1-9A-HJ-NP-Za-km-z]{43,90}$/.test(sigIn)) return json({ error: 'invalid_signature_format' }, 400);
      if (!env.OST_KV) return json({ ok: true, stored: false, note: 'KV not configured' });
      const eventTs = toMs(body.ts || body.createdAt || body.cashoutAt);
      const id = cleanText(body.id || body.eventId || body.sig || body.signature || `${kind}:${eventTs}:${body.amount || ''}:${body.token || body.game || body.marketId || ''}`, 160);
      const record = {
        id,
        wallet,
        kind,
        amount: cleanNumber(body.amount, 0),
        sig: sigIn,
        source: cleanText(body.source || '', 48),
        label: cleanText(body.label || '', 200),
        token: cleanText(body.token || '', 32),
        game: cleanText(body.game || '', 48),
        marketId: cleanText(body.marketId || '', 128),
        title: cleanText(body.title || '', 200),
        side: cleanText(body.side || '', 16),
        price: cleanNumber(body.price),
        potentialReturn: cleanNumber(body.potentialReturn),
        cashoutKind: cleanText(body.cashoutKind || '', 48),
        vaultFlow: cleanText(body.vaultFlow || '', 48),
        vault: cleanText(body.vault || '', 64),
        subKind: cleanText(body.subKind || '', 64),
        stake: cleanNumber(body.stake),
        retainedOst: cleanNumber(body.retainedOst),
        payoutOst: cleanNumber(body.payoutOst),
        linkedId: cleanText(body.linkedId || '', 160),
        ostBalance: cleanNumber(body.ostBalance),
        solBalance: cleanNumber(body.solBalance),
        gameCredits: cleanNumber(body.gameCredits),
        launchpadExposure: cleanNumber(body.launchpadExposure),
        ts: eventTs,
        syncedAt: Date.now()
      };
      // A "receive" without a transaction signature is a balance-diff guess,
      // not activity: it is neither stored nor echoed to the wallet's devices
      // (each echo used to refresh every wallet module — MK-PHANTOM-RECV/NET-3).
      if (isUnsignedReceive(record)) {
        return json({ ok: true, stored: false, ignored: 'unsigned_receive', note: 'A balance change without a transaction signature is not recorded as wallet activity.' });
      }
      const saved = await recordBucketUpdate(env, `wallet:events:${wallet}`, bucket => ({ value: mergeWalletEvent(bucket, record, 300) }));
      if (!saved.stored) {
        return json({ ok: false, stored: false, error: 'store_busy', code: 'store_busy', retryable: true, message: 'Could not save this activity right now — it is safe to retry.' }, 503);
      }
      publishWalletRealtime(env, record, {
        type: 'transaction.alert',
        title: record.label || record.kind || 'Wallet activity',
        message: record.amount ? String(record.label || record.kind) + ' +' + record.amount + ' ' + (record.token || 'OST') : String(record.label || record.kind)
      });
      return json({ ok: true, stored: true, record });
    }

    // ── LAUNCHPAD ─ pump.fun-style fair-launch coin registry ────────────────
    // Anyone can read; anyone can publish a coin or trade it on the bonding curve.
    // KV-backed so every visitor sees the same coins and their live mcap/curve.
    if (path === '/launchpad/coins' && method === 'GET') {
      if (!env.OST_KV) return json({ coins: [], note: 'KV not configured' });
      let coins = await kvGet(env, 'launchpad:coins', []);
      // Lazy-seed honest starter coins once, so a fresh registry isn't empty
      // but every number is still curve-real (zero trades = base mcap).
      if (!Array.isArray(coins) || coins.length === 0) {
        coins = lpStarterCoins();
        await kvPut(env, 'launchpad:coins', coins);
      }
      // Never leak internal holder ledgers to the public list; expose a count.
      const publicCoins = coins.map(c => {
        const holderCount = c.holders && typeof c.holders === 'object' ? Object.keys(c.holders).length : (Array.isArray(c.holders) ? c.holders.length : 0);
        const { holders, ...rest } = c;
        return { ...rest, holderCount };
      });
      return json({ coins: publicCoins, count: publicCoins.length, ts: new Date().toISOString() }, 200, { 'cache-control': 'public, max-age=2' });
    }
    if (path === '/launchpad/coins' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json' }, 400); }
      const { name, symbol, desc, image, twitter, telegram, website, creator, mcap, curve, supply } = body || {};
      if (!name || !symbol) return json({ error: 'missing_fields', required: ['name', 'symbol'] }, 400);
      if (!env.OST_KV) return json({ ok: true, stored: false, note: 'KV not configured' });
      // A new coin starts at ZERO tokens sold — its mcap is the honest curve
      // base, not an invented number. An optional creator "initial buy" moves
      // the curve for real (tokens credited to the creator's holder balance).
      const supplyN = Number(supply) || LP_DEFAULT_SUPPLY;
      const initialBuyOst = Math.max(0, Number(body.initialBuyOst) || 0);
      const creatorAddr = creator ? String(creator).slice(0, 64) : 'anon';
      const record = lpRecompute({
        id: crypto.randomUUID(),
        mint: 'ost' + crypto.randomUUID().replace(/-/g, '').slice(0, 40),
        name: String(name).slice(0, 64),
        symbol: String(symbol).toUpperCase().slice(0, 12),
        desc: String(desc || '').slice(0, 1000),
        image: image ? String(image).slice(0, 500_000) : null,
        twitter: twitter ? String(twitter).slice(0, 200) : null,
        telegram: telegram ? String(telegram).slice(0, 200) : null,
        website: website ? String(website).slice(0, 200) : null,
        creator: creatorAddr,
        supply: supplyN,
        tokensSold: 0,
        createdAt: Date.now(),
        trades: 0,
        holders: {}
      });
      if (initialBuyOst > 0) {
        const tok = Math.min(supplyN, lpTokensForOst(initialBuyOst, 0, supplyN));
        record.tokensSold = tok;
        record.holders[creatorAddr] = tok;
        record.trades = 1;
        lpRecompute(record);
      }
      const coins = (await kvGet(env, 'launchpad:coins', [])).slice(0, 199);
      coins.unshift(record);
      await kvPut(env, 'launchpad:coins', coins);
      const { holders: _hc, ...publicRecord } = record;
      publishRealtimeEvent(env, {
        type: 'launchpad.coin',
        public: true,
        channels: ['all', 'launchpad', channelForRealtime('launchpad', record.mint)],
        mint: record.mint,
        symbol: record.symbol,
        wallet: record.creator,
        title: '$' + record.symbol + ' launched',
        message: record.name + ' is live on OST Launchpad',
        payload: { coin: publicRecord }
      }).catch(() => {});
      return json({ ok: true, stored: true, coin: publicRecord });
    }
    // POST /launchpad/trade  { mint, side: 'buy'|'sell', amount, trader }
    if (path === '/launchpad/trade' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json' }, 400); }
      const { mint, side, amount, trader, signature } = body || {};
      if (!mint || !side || !Number.isFinite(Number(amount))) return json({ error: 'missing_fields', required: ['mint', 'side', 'amount'] }, 400);
      if (!env.OST_KV) return json({ ok: true, stored: false, note: 'KV not configured' });
      const coins = await kvGet(env, 'launchpad:coins', []);
      const idx = coins.findIndex(c => c.mint === mint);
      if (idx < 0) return json({ error: 'coin_not_found', mint }, 404);
      const c = coins[idx];
      const amt = Number(amount);
      if (!(amt > 0)) return json({ error: 'bad_amount' }, 400);
      const supplyC = Number(c.supply) || LP_DEFAULT_SUPPLY;
      if (typeof c.tokensSold !== 'number') c.tokensSold = 0;
      if (!c.holders || typeof c.holders !== 'object' || Array.isArray(c.holders)) c.holders = {};
      const traderKey = cleanText(trader || '', 64) || 'anon';
      // REAL bonding curve. Buy: `amount` is OST in -> tokens minted on the
      // curve. Sell: `amount` is tokens -> OST refunded from the curve. The
      // holder ledger is authoritative: you cannot sell tokens you never held.
      let tradedTokens = 0, tradedOst = 0;
      if (side === 'buy') {
        if ((Number(c.curve) || 0) >= 100) return json({ error: 'graduated' }, 409);
        const s0 = c.tokensSold;
        let tokens = lpTokensForOst(amt, s0, supplyC);
        let ostSpent = amt;
        if (s0 + tokens > supplyC) { tokens = supplyC - s0; ostSpent = lpCurveCost(s0, supplyC, supplyC); }
        c.tokensSold = s0 + tokens;
        c.holders[traderKey] = (Number(c.holders[traderKey]) || 0) + tokens;
        tradedTokens = tokens; tradedOst = ostSpent;
      } else {
        const held = Number(c.holders[traderKey]) || 0;
        const tokens = Math.min(amt, held, c.tokensSold);
        if (!(tokens > 0)) return json({ error: 'no_balance', held }, 409);
        const s1 = c.tokensSold;
        const s0 = Math.max(0, s1 - tokens);
        const ostOut = lpCurveCost(s0, s1, supplyC);
        c.tokensSold = s0;
        c.holders[traderKey] = Math.max(0, held - tokens);
        if (c.holders[traderKey] < 1e-9) delete c.holders[traderKey];
        tradedTokens = tokens; tradedOst = ostOut;
      }
      c.trades = (c.trades || 0) + 1;
      c.lastTradeAt = Date.now();
      lpRecompute(c);
      coins[idx] = c;
      await kvPut(env, 'launchpad:coins', coins);
      const tickKey = `launchpad:ticks:${mint}`;
      const ticks = (await kvGet(env, tickKey, [])).slice(0, 199);
      const traderWallet = cleanText(trader || '', 64);
      const cleanSignature = cleanText(signature || body.sig || '', 128);
      ticks.unshift({ side, amount: amt, ost: Number(tradedOst.toFixed(6)), tokens: Number(tradedTokens.toFixed(4)), price: c.price, mcap: c.mcap, trader: traderWallet ? traderWallet.slice(0, 8) + '…' : 'anon', wallet: traderWallet, sig: cleanSignature, ts: Date.now() });
      await kvPut(env, tickKey, ticks, 60 * 60 * 24 * 7);
      if (traderWallet) {
        const event = {
          id: cleanSignature || crypto.randomUUID(),
          wallet: traderWallet,
          kind: side === 'sell' ? 'launchpad-sell' : 'launchpad-buy',
          amount: amt,
          sig: cleanSignature,
          source: 'launchpad',
          label: `${side === 'sell' ? 'Sell' : 'Buy'} $${c.symbol}`,
          token: cleanText(c.symbol || '', 32),
          marketId: c.mint,
          title: c.name,
          side: cleanText(side || '', 16),
          price: cleanNumber(c.mcap, 0),
          ts: Date.now()
        };
        await recordBucketUpdate(env, `wallet:events:${traderWallet}`, bucket => ({ value: mergeWalletEvent(bucket, event, 300) }));
        publishWalletRealtime(env, event, { type: 'transaction.alert' });
      }
      publishRealtimeEvent(env, {
        type: 'launchpad.trade',
        public: true,
        channels: ['all', 'launchpad', channelForRealtime('launchpad', mint), traderWallet ? walletChannelForRealtime(traderWallet) : ''].filter(Boolean),
        mint,
        symbol: c.symbol,
        wallet: traderWallet,
        amount: amt,
        token: 'OST',
        title: '$' + c.symbol + ' trade',
        message: (side === 'sell' ? 'Sold for ' + tradedOst.toFixed(2) + ' OST' : 'Bought ' + tradedTokens.toFixed(0) + ' for ' + tradedOst.toFixed(2) + ' OST'),
        payload: { coin: (({ holders, ...rest }) => rest)(c), tick: ticks[0] }
      }).catch(() => {});
      // Public response: coin state without the holder ledger + this trade's
      // real fill and the trader's new balance.
      const { holders: _h, ...publicCoin } = c;
      return json({
        ok: true,
        coin: publicCoin,
        fill: { side, tokens: Number(tradedTokens.toFixed(4)), ost: Number(tradedOst.toFixed(6)), price: c.price },
        balance: Number((c.holders[traderKey] || 0).toFixed(4))
      });
    }
    // GET /launchpad/holdings/:wallet — a trader's real balances across coins.
    const lpHoldMatch = path.match(/^\/launchpad\/holdings\/([^/]+)$/);
    if (lpHoldMatch && method === 'GET') {
      if (!env.OST_KV) return json({ holdings: [] });
      const wallet = cleanText(decodeURIComponent(lpHoldMatch[1]), 64);
      const allCoins = await kvGet(env, 'launchpad:coins', []);
      const holdings = [];
      for (const c of allCoins) {
        const bal = c.holders && typeof c.holders === 'object' ? Number(c.holders[wallet]) : 0;
        if (bal > 1e-9) holdings.push({ mint: c.mint, symbol: c.symbol, name: c.name, tokens: Number(bal.toFixed(4)), price: c.price, value: Number((bal * c.price).toFixed(4)) });
      }
      return json({ wallet, holdings, ts: new Date().toISOString() });
    }
    const tickMatch = path.match(/^\/launchpad\/ticks\/([^/]+)$/);
    if (tickMatch && method === 'GET') {
      const mint = decodeURIComponent(tickMatch[1]);
      if (!env.OST_KV) return json({ ticks: [] });
      const ticks = await kvGet(env, `launchpad:ticks:${mint}`, []);
      return json({ ticks, ts: new Date().toISOString() });
    }

    // -- STOCK MIRROR: public quote/history relay + OST-denominated orders ----
    if (path === '/stocks/universe' && method === 'GET') {
      return json({ universe: STOCK_UNIVERSE, count: STOCK_UNIVERSE.length, ts: new Date().toISOString() }, 200, { 'cache-control': 'public, max-age=300' });
    }
    if (path === '/stocks/quotes' && method === 'GET') {
      const rawSymbols = cleanText(url.searchParams.get('symbols') || '', 300)
        .split(',')
        .map(normalizeStockSymbol)
        .filter(Boolean);
      const symbols = (rawSymbols.length ? rawSymbols : STOCK_UNIVERSE.slice(0, 10).map(item => item.symbol)).slice(0, 24);
      const quotes = (await Promise.all(symbols.map(fetchStockQuote))).filter(Boolean);
      return json({ quotes, count: quotes.length, ts: new Date().toISOString(), source: 'stooq-public' }, 200, { 'cache-control': 'public, max-age=20' });
    }
    const stockHistoryMatch = path.match(/^\/stocks\/([^/]+)\/history$/);
    if (stockHistoryMatch && method === 'GET') {
      const symbol = normalizeStockSymbol(decodeURIComponent(stockHistoryMatch[1]));
      if (!symbol) return json({ error: 'invalid_symbol' }, 400);
      const result = await fetchStockHistory(symbol);
      return json({ symbol, history: result.history, count: result.history.length, ts: new Date().toISOString(), source: result.source }, 200, { 'cache-control': 'public, max-age=900' });
    }
    const stockQuoteMatch = path.match(/^\/stocks\/([^/]+)$/);
    if (stockQuoteMatch && method === 'GET') {
      const symbol = normalizeStockSymbol(decodeURIComponent(stockQuoteMatch[1]));
      if (!symbol) return json({ error: 'invalid_symbol' }, 400);
      const quote = await fetchStockQuote(symbol);
      if (!quote) return json({ error: 'quote_unavailable', symbol }, 502);
      return json({ quote, ts: new Date().toISOString() }, 200, { 'cache-control': 'public, max-age=20' });
    }
    const stockOrdersMatch = path.match(/^\/stocks\/orders\/([^/]+)$/);
    if (stockOrdersMatch && method === 'GET') {
      const wallet = cleanText(decodeURIComponent(stockOrdersMatch[1]), 64);
      if (!wallet) return json({ error: 'invalid_wallet' }, 400);
      if (!env.OST_KV) return json({ orders: [], note: 'KV not configured', wallet });
      const limit = Math.min(200, Number(url.searchParams.get('limit') || 100));
      const orders = await kvGet(env, `stocks:orders:${wallet}`, []);
      return json({ orders: orders.slice(0, limit), wallet, ts: new Date().toISOString() }, 200, { 'cache-control': 'no-store' });
    }
    if (path === '/stocks/orders' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json' }, 400); }
      const wallet = cleanText(body && body.wallet, 64);
      const symbol = normalizeStockSymbol(body && body.symbol);
      const side = String(body && body.side || '').toLowerCase() === 'sell' ? 'sell' : 'buy';
      const ostStake = cleanNumber(body && body.ostStake, 0) || 0;
      const quote = await fetchStockQuote(symbol).catch(() => null);
      const price = cleanNumber(body && body.price, quote && quote.price) || (quote && quote.price) || 0;
      if (!wallet || !symbol || !ostStake || ostStake <= 0 || !price) return json({ error: 'missing_fields', required: ['wallet', 'symbol', 'ostStake', 'price'] }, 400);
      if (!env.OST_KV) return json({ ok: true, stored: false, note: 'KV not configured' });
      const meta = stockMeta(symbol);
      const order = {
        id: cleanText(body.id || body.signature || crypto.randomUUID(), 160),
        wallet,
        symbol,
        name: cleanText(body.name || meta.name, 120),
        exchange: cleanText(body.exchange || meta.exchange, 40),
        sector: cleanText(body.sector || meta.sector, 60),
        side,
        price,
        shares: cleanNumber(body && body.shares, price > 0 ? cleanNumber(body && body.notionalUsd, 0) / price : 0) || 0,
        notionalUsd: cleanNumber(body && body.notionalUsd, 0) || 0,
        ostStake,
        brokerCurrency: cleanText(body && body.brokerCurrency || 'USD', 8),
        signature: cleanText(body && (body.signature || body.sig), 128),
        status: cleanText(body && body.status || 'ost-mirror-open', 32),
        settlement: 'OST devnet vault mirror; broker execution requires regulated KYC relay',
        quoteSource: quote && quote.source || 'client',
        quoteAsOf: quote && quote.asOf || '',
        createdAt: toMs(body && (body.createdAt || body.ts)),
        syncedAt: Date.now()
      };
      await recordBucketUpdate(env, `stocks:orders:${wallet}`, bucket => ({ value: mergeNewest(bucket, order, 200) }));
      const recent = await kvGet(env, 'stocks:orders:recent', []);
      await kvPut(env, 'stocks:orders:recent', mergeNewest(recent, order, 200), 60 * 60 * 24 * 14);
      await recordStockWalletEvent(env, order);
      publishRealtimeEvent(env, {
        type: 'stock.order',
        public: true,
        channels: ['all', 'stock', channelForRealtime('stock', symbol), walletChannelForRealtime(wallet)].filter(Boolean),
        wallet,
        symbol,
        amount: order.ostStake,
        token: 'OST',
        title: symbol + ' mirror order',
        message: side.toUpperCase() + ' ' + symbol + ' for ' + order.ostStake + ' OST',
        payload: { order }
      }).catch(() => {});
      publishWalletRealtime(env, {
        id: order.id,
        wallet,
        kind: 'stock-mirror-order',
        amount: order.ostStake,
        sig: order.signature,
        label: order.side.toUpperCase() + ' ' + order.symbol + ' stock mirror',
        token: 'OST',
        marketId: order.symbol,
        ts: order.createdAt
      }, { type: 'transaction.alert' });
      return json({ ok: true, stored: true, order });
    }

    // ── TOP-UP: real-money OST refill ───────────────────────────────────────
    // Tier table + receivers + Stripe enable flag.
    if (path === '/topup/config' && method === 'GET') {
      const cluster = topupCluster(env);
      const usdcReceiver = topupUsdcReceiver(env, cluster);
      const solReceiver = topupSolReceiver(env, cluster);
      const rate = topupUsdPerOst(env);
      let solUsd = null;
      try { solUsd = await fetchSolUsd(); } catch (_) {}
      return json({
        mode: 'flexible-value',
        pricing: {
          usdPerOst: rate,
          minUsd: TOPUP_MIN_USD,
          maxUsd: TOPUP_MAX_USD,
          suggestedUsd: [5, 10, 25, 50],
          solUsd
        },
        tiers: Object.entries(TOPUP_TIERS).map(([id, t]) => ({ id: Number(id), usd: t.usd, ostAmount: calculateTopupOst(t.usd, rate) })),
        stripeEnabled: stripeUsable(env),
        stripeMode: stripeMode(env),
        liveMoney: stripeMode(env) === 'live' && String(env.TOPUP_LIVE) === 'true',
        receivers: {
          usdcMainnet: env.TREASURY_USDC_MAINNET || usdcReceiver || null,
          solMainnet:  env.TREASURY_SOL_MAINNET  || solReceiver || null,
          usdcDevnet: env.TREASURY_USDC_DEVNET || usdcReceiver || null,
          solDevnet:  env.TREASURY_SOL_DEVNET  || solReceiver || null
        },
        ostMint: env.OST_MINT || '383pTzoZ8Gp83dzk23ZnvLcfX2Sq32TAGN48CMQu2pAJ',
        usdcMint: topupUsdcMint(env, cluster),
        cluster
      });
    }

    // Create an exact-value intent. Legacy tier requests are converted to USD,
    // then repriced server-side using the current flexible rate.
    if (path === '/topup/intent' && method === 'POST') {
      let body; try { body = await request.json(); } catch { return json({ error: 'invalid_json' }, 400); }
      const tierId = Number(body && body.tier);
      const legacyTier = TOPUP_TIERS[tierId];
      const usd = normalizeTopupUsd(body && body.usd !== undefined ? body.usd : legacyTier && legacyTier.usd);
      if (usd === null) return json({ error: 'invalid_usd_amount', minUsd: TOPUP_MIN_USD, maxUsd: TOPUP_MAX_USD }, 400);
      const rate = topupUsdPerOst(env);
      const ostAmount = calculateTopupOst(usd, rate);
      const wallet = String(body.wallet || '').trim();
      if (!isLikelySolanaAddress(wallet)) return json({ error: 'invalid_wallet' }, 400);
      const method2 = body.method === 'crypto' ? 'crypto' : 'stripe';
      if (!env.PURCHASE_LEDGER) return json({ error: 'purchase_ledger_not_configured' }, 503);

      // A payment can BUY OSTG (default) or REPAY A LOAN. Repayment is the same
      // money rail, but the settled funds retire debt instead of crediting a
      // spendable balance - so the purpose is recorded on the intent and the
      // credit path branches on it. Without this, paying a loan by card would
      // hand the user MORE OSTG instead of clearing what they owe.
      const purpose = (body.purpose === 'loan-repay') ? 'loan-repay' : 'buy-ostg';
      const loanId = purpose === 'loan-repay' ? cleanText(body.loanId, 96) : null;
      if (purpose === 'loan-repay' && !loanId) return json({ error: 'loan_required' }, 400);

      const intent = {
        id: crypto.randomUUID(),
        memo: shortMemo(),
        tier: legacyTier ? tierId : null,
        usd,
        usdPerOst: rate,
        ostAmount,
        wallet,
        method: method2,
        purpose,
        loanId,
        status: 'pending',          // pending → paid → sent (or cancelled)
        signature: null,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      await saveIntent(env, intent);
      return json({ id: intent.id, memo: intent.memo, usd: intent.usd, usdPerOst: intent.usdPerOst, ostAmount: intent.ostAmount, status: intent.status });
    }

    // Create a Stripe Checkout session for an existing intent.
    if (path === '/topup/checkout' && method === 'POST') {
      if (!stripeUsable(env)) return json({ error: 'stripe_not_configured', note: stripeMode(env) === 'live' ? 'A live Stripe key is configured but TOPUP_LIVE is not set — OST is devnet, so live charges stay off.' : 'Stripe test keys are not configured yet.' }, 503);
      let body; try { body = await request.json(); } catch { return json({ error: 'invalid_json' }, 400); }
      const intent = await loadIntent(env, body && body.intentId);
      if (!intent) return json({ error: 'intent_not_found' }, 404);
      if (intent.status !== 'pending') return json({ error: 'intent_not_pending', status: intent.status }, 409);

      const site = buildPublicSiteUrl(env, request);
      const successUrl = `${site}${site.includes('?') ? '&' : '?'}topup=success&intent=${intent.id}#new-here`;
      const cancelUrl  = `${site}${site.includes('?') ? '&' : '?'}topup=cancel&intent=${intent.id}#new-here`;

      const r = await stripeApi(env, '/v1/checkout/sessions', {
        mode: 'payment',
        success_url: successUrl,
        cancel_url:  cancelUrl,
        client_reference_id: intent.id,
        metadata: { intent_id: intent.id, wallet: intent.wallet, ost_amount: String(intent.ostAmount) },
        'line_items': [{
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: Math.round(Number(intent.usd || 0) * 100),
            product_data: {
              name: `OST Converter Hub - ${Number(intent.ostAmount || 0).toLocaleString()} OST`,
              description: `Devnet OST delivered to ${intent.wallet.slice(0, 8)}…${intent.wallet.slice(-6)}`
            }
          }
        }]
      });
      if (!r.ok) return json({ error: 'stripe_error', detail: r.body }, 502);
      const session = r.body;
      // Map session → intent so the webhook can resolve it.
      await ledgerOp(env, { op: 'ref.map', ref: session.id, intentId: intent.id });
      intent.stripeSessionId = session.id;
      intent.updatedAt = Date.now();
      await saveIntent(env, intent);
      return json({ url: session.url, sessionId: session.id });
    }

    // Stripe webhook receiver. MUST verify the signature with the raw body.
    if (path === '/topup/stripe/webhook' && method === 'POST') {
      if (!env.STRIPE_WEBHOOK_SECRET) return json({ error: 'webhook_not_configured' }, 503);
      const sig = request.headers.get('stripe-signature') || '';
      const raw = await request.text();
      const ok = await verifyStripeSignature(raw, sig, env.STRIPE_WEBHOOK_SECRET);
      if (!ok) return json({ error: 'bad_signature' }, 400);
      let evt; try { evt = JSON.parse(raw); } catch { return json({ error: 'bad_json' }, 400); }
      if (evt.type === 'checkout.session.completed') {
        const session = evt.data && evt.data.object;
        const intentId = (session && session.client_reference_id) ||
                         (session && session.metadata && session.metadata.intent_id) ||
                         (await ledgerOp(env, { op: 'ref.get', ref: session && session.id })).intentId;
        if (intentId) {
          const intent = await loadIntent(env, intentId);
          if (intent && intent.status === 'pending') {
            intent.status = 'paid';
            intent.paidAt = Date.now();
            intent.updatedAt = Date.now();
            intent.paymentRef = session.payment_intent || session.id;
            await saveIntent(env, intent);
            await pushQueue(env, intent.id);
            // Pay from the pool now; a failure leaves it 'paid' for the status poller to retry.
            try { await deliverTopupIntent(env, intent.id, 'stripe-webhook'); } catch (_) {}
            publishWalletRealtime(env, {
              id: intent.id,
              wallet: intent.wallet,
              kind: 'topup-paid',
              amount: intent.ostAmount,
              sig: intent.paymentRef,
              label: 'Payment verified; OST delivery queued',
              token: 'OST',
              ts: intent.paidAt
            }, {
              type: 'topup.paid',
              title: 'Payment verified',
              message: intent.ostAmount + ' OST delivery is queued'
            });
          }
        }
      }
      return json({ received: true });
    }

    // Public status polling (a paid order that is not yet delivered gets delivered here).
    const statusMatch = path.match(/^\/topup\/status\/([^/]+)$/);
    if (statusMatch && method === 'GET') {
      const intent = await loadIntent(env, decodeURIComponent(statusMatch[1]));
      if (intent && intent.status === 'paid') { try { const d = await deliverTopupIntent(env, intent.id, 'status'); if (d && d.ok && d.intent) Object.assign(intent, d.intent); } catch (_) {} }
      if (!intent) return json({ error: 'not_found' }, 404);
      return json({
        id: intent.id,
        status: intent.status,
        usd: intent.usd,
        usdPerOst: intent.usdPerOst,
        method: intent.method,
        ostAmount: intent.ostAmount,
        signature: intent.signature || null,
        paymentRef: intent.paymentRef || null,
        wallet: intent.wallet,
        memo: intent.memo,
        createdAt: intent.createdAt,
        updatedAt: intent.updatedAt
      });
    }

    // Public: finalize a paid intent after the client-side devnet release.
    if (path === '/topup/claim' && method === 'POST') {
      // The client used to pay itself and post the signature here. Now this is a
      // "deliver my paid order" nudge: the SERVER pays from the pool (idempotent).
      if (!env.PURCHASE_LEDGER) return json({ error: 'purchase_ledger_not_configured' }, 503);
      let body; try { body = await request.json(); } catch { return json({ error: 'invalid_json' }, 400); }
      const intent = await loadIntent(env, body && body.id);
      if (!intent) return json({ error: 'not_found' }, 404);
      if (intent.status === 'sent') return json({ ok: true, intent });
      if (intent.status !== 'paid') return json({ error: 'intent_not_paid', status: intent.status }, 409);
      const d = await deliverTopupIntent(env, intent.id, 'claim');
      if (!d.ok) return json({ ok: false, error: d.error, status: intent.status, retryable: !!d.retryable, note: 'Payment is recorded; delivery will retry.' }, d.retryable ? 503 : 409);
      return json({ ok: true, intent: d.intent });
    }

    // Admin: list paid-but-not-sent intents (for the dispatcher).
    if (path === '/topup/admin/pending' && method === 'GET') {
      if (!adminAuthorized(request, env)) return json({ error: 'unauthorized' }, 401);
      const ids = (await ledgerOp(env, { op: 'queue.list' })).ids || [];
      const out = [];
      for (const id of ids.slice(0, 50)) {
        const it = await loadIntent(env, id);
        if (it && it.status === 'paid') out.push(it);
      }
      return json({ pending: out, count: out.length });
    }

    // Admin: mark intent as sent (called by the dispatcher after transferChecked).
    if (path === '/topup/admin/mark-sent' && method === 'POST') {
      if (!adminAuthorized(request, env)) return json({ error: 'unauthorized' }, 401);
      let body; try { body = await request.json(); } catch { return json({ error: 'invalid_json' }, 400); }
      const intent = await loadIntent(env, body && body.id);
      if (!intent) return json({ error: 'not_found' }, 404);
      intent.status = 'sent';
      intent.signature = String(body.signature || '').slice(0, 128) || null;
      intent.sentAt = Date.now();
      intent.updatedAt = Date.now();
      await saveIntent(env, intent);
      await removeQueue(env, intent.id);
      await ledgerOp(env, { op: 'sent.push', row: { id: intent.id, ostAmount: intent.ostAmount, wallet: intent.wallet, signature: intent.signature, sentAt: intent.sentAt } });
      publishWalletRealtime(env, {
        id: intent.id,
        wallet: intent.wallet,
        kind: 'topup-sent',
        amount: intent.ostAmount,
        sig: intent.signature,
        label: 'OST top-up delivered',
        token: 'OST',
        ts: intent.sentAt
      }, {
        type: 'topup.sent',
        title: 'Top-up delivered',
        message: '+' + intent.ostAmount + ' OST delivered'
      });
      return json({ ok: true, intent });
    }

    // Admin: manually confirm a crypto payment (for the on-chain receivers).
    if (path === '/topup/admin/confirm-crypto' && method === 'POST') {
      if (!adminAuthorized(request, env)) return json({ error: 'unauthorized' }, 401);
      let body; try { body = await request.json(); } catch { return json({ error: 'invalid_json' }, 400); }
      const intent = await loadIntent(env, body && body.id);
      if (!intent) return json({ error: 'not_found' }, 404);
      if (intent.status === 'pending') {
        intent.status = 'paid';
        intent.paidAt = Date.now();
        intent.updatedAt = Date.now();
        intent.paymentRef = String(body.txSignature || '').slice(0, 128) || 'manual';
        await saveIntent(env, intent);
        await pushQueue(env, intent.id);
      }
      return json({ ok: true, intent });
    }

    // Public: verify a user-submitted Solana mainnet payment signature.
    // If the transaction pays the configured treasury, includes the intent
    // memo, and covers the tier amount, the client can release devnet OST
    // immediately and then finalize the intent via /topup/claim.
    if (path === '/topup/crypto/verify' && method === 'POST') {
      if (!env.PURCHASE_LEDGER) return json({ error: 'purchase_ledger_not_configured' }, 503);
      let body; try { body = await request.json(); } catch { return json({ error: 'invalid_json' }, 400); }
      const intent = await loadIntent(env, body && body.intentId);
      if (!intent) return json({ error: 'intent_not_found' }, 404);
      if (intent.status === 'sent' || intent.status === 'paid') {
        return json({ ok: true, status: intent.status, intent });
      }
      if (intent.status !== 'pending') return json({ error: 'intent_not_pending', status: intent.status }, 409);
      let verification;
      try {
        verification = await verifyCryptoTopupSignature(env, intent, body && body.signature);
      } catch (error) {
        return json({ error: 'solana_rpc_failed', detail: cleanText(error?.message || error, 180) }, 502);
      }
      if (!verification.ok) return json({ error: verification.error, detail: verification.detail || null }, 400);
      const paid = await markIntentPaidFromCrypto(env, intent, verification, { enqueueDispatcher: false });
      if (!paid.ok) return json({ error: paid.error }, 409);
      return json({ ok: true, status: 'paid', rail: verification.rail, signature: verification.signature, intent: paid.intent });
    }

    // Public: lightweight auto-detection for SOL payments to the treasury
    // wallet. Manual signature verification above also handles USDC transfers.
    const cryptoCheckMatch = path.match(/^\/topup\/crypto\/check\/([^/]+)$/);
    if (cryptoCheckMatch && method === 'GET') {
      if (!env.PURCHASE_LEDGER) return json({ error: 'purchase_ledger_not_configured' }, 503);
      const intent = await loadIntent(env, decodeURIComponent(cryptoCheckMatch[1]));
      if (!intent) return json({ error: 'intent_not_found' }, 404);
      if (intent.status !== 'pending') return json({ ok: true, status: intent.status, intent });
      let verification = null;
      try {
        verification = await findCryptoTopupPayment(env, intent);
      } catch (error) {
        return json({ ok: true, status: 'pending', found: false, scanError: cleanText(error?.message || error, 180) });
      }
      if (!verification) return json({ ok: true, status: 'pending', found: false });
      const paid = await markIntentPaidFromCrypto(env, intent, verification, { enqueueDispatcher: false });
      if (!paid.ok) return json({ error: paid.error }, 409);
      return json({ ok: true, status: 'paid', found: true, rail: verification.rail, signature: verification.signature, intent: paid.intent });
    }

    // ── OFFLINE VAULT: proof sync queue ───────────────────────────────────
    // Public endpoint: devices upload locally verified bearer/game proofs when
    // they reconnect. This is the durable reconciliation queue; on-chain
    // settlement can consume these records in a later worker/dispatcher pass.
    if (path === '/offline-vault/sync' && method === 'POST') {
      if (!env.OST_KV) return json({ error: 'kv_not_configured' }, 503);
      let body; try { body = await request.json(); } catch { return json({ error: 'invalid_json' }, 400); }
      const deviceId = cleanText(body && body.deviceId, 80) || `anon-${crypto.randomUUID()}`;
      const events = Array.isArray(body && body.events) ? body.events.slice(0, 100) : [];
      if (!events.length) return json({ ok: true, accepted: 0, acceptedIds: [], status: 'empty' });

      const accepted = events.map((event) => ({
        id: cleanText(event && event.id, 100) || crypto.randomUUID(),
        kind: cleanText(event && event.kind, 80),
        amount: cleanNumber(event && event.amount, 0),
        ts: cleanNumber(event && event.ts, Date.now()),
        iso: cleanText(event && event.iso, 40),
        offline: !!(event && event.offline),
        source: cleanText(event && event.source, 80),
        tokenId: cleanText(event && event.tokenId, 120),
        proof: event && event.proof ? JSON.stringify(event.proof).slice(0, 4000) : null,
        game: cleanText(event && event.game, 80),
        receivedAt: Date.now()
      }));
      const key = `offline-vault:${deviceId}`;
      const existing = await kvGet(env, key, []);
      const merged = accepted.reduce((bucket, record) => mergeNewest(bucket, record, 500), existing);
      await kvPut(env, key, merged, 60 * 60 * 24 * 90);

      const recent = await kvGet(env, 'offline-vault:recent', []);
      const recentMerged = accepted.reduce((bucket, record) => mergeNewest(bucket, { ...record, deviceId }, 500), recent);
      await kvPut(env, 'offline-vault:recent', recentMerged, 60 * 60 * 24 * 30);

      return json({
        ok: true,
        accepted: accepted.length,
        acceptedIds: accepted.map((e) => e.id),
        status: 'queued_for_onchain_reconciliation',
        deviceId
      });
    }

    const offlineVaultStatusMatch = path.match(/^\/offline-vault\/status\/([^/]+)$/);
    if (offlineVaultStatusMatch && method === 'GET') {
      if (!env.OST_KV) return json({ events: [], count: 0 });
      const deviceId = cleanText(decodeURIComponent(offlineVaultStatusMatch[1]), 80);
      const events = await kvGet(env, `offline-vault:${deviceId}`, []);
      return json({ deviceId, events: events.slice(0, 50), count: events.length, ts: new Date().toISOString() });
    }

    // ── Payout audit ledger ──────────────────────────────────────────────────
    // Every client-side payout (faucet cash-out, prediction sell, top-up
    // claim, stock sell, fair-game win) writes an "intent" entry here BEFORE
    // signing the on-chain tx, then writes the result afterwards. If the
    // browser crashes between intent + result, the unresolved intent stays
    // visible so support / scripts can reconcile lost OST.
    if (path === '/wallet/payouts' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json' }, 400); }
      const wallet = cleanText(body && body.wallet, 64);
      if (!wallet) return json({ error: 'missing_wallet' }, 400);
      if (!env.OST_KV) return json({ ok: true, stored: false });
      const stage = cleanText(body && body.stage || 'intent', 16); // 'intent' | 'result' | 'failure'
      const id = cleanText(body && body.id || crypto.randomUUID(), 80);
      const record = {
        id,
        wallet,
        walletShort: wallet.slice(0, 4) + '…' + wallet.slice(-4),
        stage,
        kind: cleanText(body.kind || 'payout', 32),     // faucet|prediction|topup|stock|game
        ostAmount: cleanNumber(body.ostAmount, 0),
        memo: cleanText(body.memo || '', 240),
        sig: cleanText(body.sig || body.signature || '', 128),
        error: cleanText(body.error || '', 240),
        ref: cleanText(body.ref || '', 128),            // intent id, market id, etc.
        ts: Date.now()
      };
      const walletKey = `payouts:${wallet}`;
      await recordBucketUpdate(env, walletKey, bucket => {
        // Replace prior entry with same id (intent → result) instead of duplicating
        const existingIdx = bucket.findIndex(e => e && e.id === id);
        if (existingIdx >= 0) {
          bucket[existingIdx] = Object.assign({}, bucket[existingIdx], record, { history: (bucket[existingIdx].history || []).concat([{ stage: bucket[existingIdx].stage, ts: bucket[existingIdx].ts }]).slice(-5) });
        } else {
          bucket.unshift(record);
        }
        // Cap per-wallet history at 200 entries.
        if (bucket.length > 200) bucket.length = 200;
        return { value: bucket };
      });
      // Global tail (newest 500) for support dashboards
      const tail = await kvGet(env, 'payouts:tail', []);
      tail.unshift({ wallet, walletShort: record.walletShort, kind: record.kind, stage, ostAmount: record.ostAmount, sig: record.sig, error: record.error, ts: record.ts, id });
      if (tail.length > 500) tail.length = 500;
      await kvPut(env, 'payouts:tail', tail, 60 * 60 * 24 * 14);
      publishWalletRealtime(env, record, {
        type: stage === 'failure' ? 'payout.failure' : stage === 'result' ? 'payout.result' : 'payout.intent',
        title: stage === 'failure' ? 'Payout failed' : stage === 'result' ? 'Payout confirmed' : 'Payout started',
        message: stage === 'failure'
          ? (record.error || 'Payout failed')
          : (stage === 'result' ? '+' : '') + record.ostAmount + ' OST ' + record.kind
      });
      return json({ ok: true, stored: true, record });
    }

    if (path === '/wallet/payouts/recent' && method === 'GET') {
      if (!env.OST_KV) return json({ recent: [], note: 'KV not configured' });
      const limit = Math.min(200, Number(url.searchParams.get('limit') || 50));
      const tail = await kvGet(env, 'payouts:tail', []);
      return json({ recent: tail.slice(0, limit), ts: new Date().toISOString() }, 200, { 'cache-control': 'no-store' });
    }

    const walletPayoutsMatch = path.match(/^\/wallet\/payouts\/([^/]+)$/);
    if (walletPayoutsMatch && method === 'GET') {
      const wallet = decodeURIComponent(walletPayoutsMatch[1]);
      if (!env.OST_KV) return json({ payouts: [], wallet, note: 'KV not configured' });
      const bucket = await kvGet(env, `payouts:${wallet}`, []);
      const onlyOpen = url.searchParams.get('open') === '1';
      const filtered = onlyOpen ? bucket.filter(e => e && e.stage === 'intent') : bucket;
      return json({ payouts: filtered, wallet, count: filtered.length, ts: new Date().toISOString() }, 200, { 'cache-control': 'no-store' });
    }

    // ── Bot / autonomous AI trader API ───────────────────────────────────────
    // Public, documented surface so external bots can buy / sell / hold /
    // re-buy / arbitrage in OST prediction markets without driving the UI.
    // Auth: pass header `x-ost-bot-key`. The default public key is enabled
    // unless BOT_API_KEY is set in worker secrets, so anyone can smoke-test
    // the API in dev with a single header.
    if (path.startsWith('/bot/v1/')) {
      const expectedKey = (env.BOT_API_KEY || 'ost-bot-public-test-key');
      const presentedKey = request.headers.get('x-ost-bot-key') || url.searchParams.get('botKey') || '';
      const sub = path.slice('/bot/v1'.length);

      if (sub === '/health' && method === 'GET') {
        return json({
          ok: true,
          service: 'ost-bot-api',
          version: '1.0',
          authRequired: !!env.BOT_API_KEY,
          docs: {
            markets: 'GET /bot/v1/markets — Polymarket + OST native markets',
            market:  'GET /bot/v1/markets/:id — single market with book + odds',
            btcRound:'GET /bot/v1/btc/round — canonical 5-min BTC round',
            quote:   'GET /bot/v1/quote/:id?side=yes&stake=10 — price + expected payout',
            buy:     'POST /bot/v1/order — body {wallet, marketId, side, stake, price, signature?}',
            cashout: 'POST /bot/v1/order/cashout — body {wallet, orderId, signature, payoutOst}',
            positions: 'GET /bot/v1/positions/:wallet'
          },
          ts: new Date().toISOString()
        }, 200, { 'cache-control': 'no-store' });
      }

      // Reject unauthenticated bot calls EXCEPT /health (so docs are reachable).
      if (presentedKey !== expectedKey) {
        return json({ error: 'unauthorized', message: 'Pass x-ost-bot-key header. See /bot/v1/health for docs.' }, 401);
      }

      if (sub === '/markets' && method === 'GET') {
        const limit = Math.min(200, Number(url.searchParams.get('limit') || 60));
        const active = await fetchActiveMarkets(env, limit);
        const raw = active.raw;
        const markets = (Array.isArray(raw) ? raw : raw?.markets || []).map(normaliseMarket);
        const btcRound = await getCanonicalBtcRound(env, { refresh: false });
        const nativeState = btcRound && btcRound.openPrice ? await getNativeMarketState(env, btcRound.id, btcRound.yesPriceNumber) : null;
        const ostNative = btcRound.openPrice ? [{
          id: btcRound.id,
          source: 'ost',
          title: '5-min BTC: will price be UP at close?',
          isOstNative: true,
          openPrice: btcRound.openPrice,
          livePrice: btcRound.livePrice,
          yesPriceNumber: nativeState ? nativeState.yesPriceNumber : btcRound.yesPriceNumber,
          noPriceNumber: nativeState ? nativeState.noPriceNumber : btcRound.noPriceNumber,
          marketState: nativeState,
          closeAtMs: btcRound.closeAt,
          msLeft: btcRound.msLeft
        }] : [];
        return json({ markets: ostNative.concat(markets), count: ostNative.length + markets.length, stale: !!active.stale, source: active.source, cachedAt: active.cachedAt || null, ts: new Date().toISOString() }, 200, { 'cache-control': 'no-store' });
      }

      const botMktMatch = sub.match(/^\/markets\/([^/]+)$/);
      if (botMktMatch && method === 'GET') {
        const id = decodeURIComponent(botMktMatch[1]);
        if (id.indexOf('ost-btc5m-') === 0) {
          const r = await getCanonicalBtcRound(env, { refresh: true });
          const state = await getNativeMarketState(env, id, r && r.yesPriceNumber);
          return json({ market: Object.assign({}, r, state, { marketState: state }), source: 'ost-native' }, 200, { 'cache-control': 'no-store' });
        }
        if (isOstNativeMarketId(id, 'ost-native')) {
          const state = await getNativeMarketState(env, id, url.searchParams.get('baseYes'));
          return json({ market: Object.assign({ id, source: 'ost-native', isOstNative: true, title: id }, state, { marketState: state }), source: 'ost-native' }, 200, { 'cache-control': 'no-store' });
        }
        const [detail, book] = await Promise.all([
          fetchMarketDetail(env, id),
          polyClob(env, '/book', `token_id=${encodeURIComponent(id)}`)
        ]);
        const gmkt = detail.raw;
        if (!gmkt) return json({ error: 'market_not_found', id }, 404);
        return json({ market: normaliseMarket(gmkt), book: book || null, source: 'polymarket', stale: !!detail.stale, cachedAt: detail.cachedAt || null, ts: new Date().toISOString() }, 200, { 'cache-control': 'no-store' });
      }

      if (sub === '/btc/round' && method === 'GET') {
        const r = await getCanonicalBtcRound(env, { refresh: true });
        return json(r, 200, { 'cache-control': 'no-store' });
      }

      const quoteMatch = sub.match(/^\/quote\/([^/]+)$/);
      if (quoteMatch && method === 'GET') {
        const id = decodeURIComponent(quoteMatch[1]);
        const side = (url.searchParams.get('side') || 'yes').toLowerCase() === 'no' ? 'NO' : 'YES';
        const stake = Math.max(0, Number(url.searchParams.get('stake')) || 0);
        let price = 0.5;
        if (isOstNativeMarketId(id, url.searchParams.get('source'))) {
          const r = await getNativeMarketState(env, id, url.searchParams.get('baseYes'));
          price = nativeTradePriceFromState(r, side, 'buy') || (side === 'NO' ? r.noPriceNumber : r.yesPriceNumber);
          const bidPrice = nativeTradePriceFromState(r, side, 'sell') || price;
          const shares = price > 0 ? stake / price : 0;
          return json({
            marketId: id,
            side,
            action: 'buy',
            price,
            askPrice: price,
            bidPrice,
            stake,
            shares,
            expectedPayout: shares,
            expectedCashoutValue: shares * bidPrice,
            expectedReturn: shares - stake,
            marketState: r,
            ts: new Date().toISOString()
          }, 200, { 'cache-control': 'no-store' });
        } else {
          const detail = await fetchMarketDetail(env, id);
          const gmkt = detail.raw;
          if (!gmkt) return json({ error: 'market_not_found', id }, 404);
          const m = normaliseMarket(gmkt);
          price = side === 'NO' ? m.noPriceNumber : m.yesPriceNumber;
        }
        const shares = price > 0 ? stake / price : 0;
        const expectedPayout = shares; // 1 OST per winning share
        return json({
          marketId: id,
          side,
          price,
          stake,
          shares,
          expectedPayout,
          expectedReturn: expectedPayout - stake,
          ts: new Date().toISOString()
        }, 200, { 'cache-control': 'no-store' });
      }

      const botPosMatch = sub.match(/^\/positions\/([^/]+)$/);
      if (botPosMatch && method === 'GET') {
        const wallet = decodeURIComponent(botPosMatch[1]);
        if (!env.OST_KV) return json({ positions: [], note: 'KV not configured', wallet });
        const got = await recordBucketGet(env, `positions:${wallet}`, []);
        const positions = Array.isArray(got) ? got : [];
        return json({ positions, wallet, count: positions.length, ts: new Date().toISOString() }, 200, { 'cache-control': 'no-store' });
      }

      if (sub === '/order' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json' }, 400); }
        const wallet = cleanText(body && body.wallet, 64);
        const marketId = cleanText(body && body.marketId, 128);
        const side = String((body && body.side) || 'yes').toUpperCase().slice(0, 8);
        const stake = Number(body && body.stake);
        if (!wallet || !marketId || !Number.isFinite(stake) || stake <= 0) {
          return json({ error: 'missing_fields', required: ['wallet', 'marketId', 'side', 'stake'] }, 400);
        }
        // Resolve a fair quote price right now so the bot can't backdate.
        const nativeMarketStateBefore = isOstNativeMarketId(marketId, body && body.source)
          ? await getNativeMarketState(env, marketId, body && (body.baseYesPrice != null ? body.baseYesPrice : body.fairYesPrice))
          : null;
        let price = nativeMarketStateBefore
          ? nativeTradePriceFromState(nativeMarketStateBefore, side, 'buy')
          : Number(body && body.price);
        if (!Number.isFinite(price) || price <= 0 || price >= 1) {
          if (marketId.indexOf('ost-btc5m-') === 0) {
            const r = await getCanonicalBtcRound(env, { refresh: true });
            price = side === 'NO' ? r.noPriceNumber : r.yesPriceNumber;
          } else {
            const detail = await fetchMarketDetail(env, marketId);
            const gmkt = detail.raw;
            if (!gmkt) return json({ error: 'market_not_found', marketId }, 404);
            const m = normaliseMarket(gmkt);
            price = side === 'NO' ? m.noPriceNumber : m.yesPriceNumber;
          }
        }
        const inferredPrices = nativeMarketStateBefore
          ? inferBinaryPrices(side, price, nativeMarketStateBefore.yesPriceNumber, nativeMarketStateBefore.noPriceNumber)
          : inferBinaryPrices(side, price, body && body.yesPrice, body && body.noPrice);
        price = inferredPrices.price;
        const nativeVaultTrade = !!nativeMarketStateBefore;
        const nativeSelectedBid = nativeVaultTrade ? nativeTradePriceFromState(nativeMarketStateBefore, side, 'sell') : null;
        const nativeSelectedAsk = nativeVaultTrade ? nativeTradePriceFromState(nativeMarketStateBefore, side, 'buy') : null;
        const createdAt = Date.now();
        const id = cleanText(body.id || body.signature || `bot-${createdAt}-${Math.random().toString(36).slice(2, 10)}`, 128);
        const record = {
          id,
          wallet,
          walletShort: wallet.slice(0, 4) + '…' + wallet.slice(-4),
          marketId,
          marketTitle: cleanText(body.marketTitle || body.title || marketId, 200),
          title: cleanText(body.title || body.marketTitle || marketId, 200),
          side,
          stake,
          price,
          yesPrice: inferredPrices.yesPrice,
          noPrice: inferredPrices.noPrice,
          shares: price > 0 ? stake / price : 0,
          potentialReturn: price > 0 ? stake / price : stake,
          source: 'bot',
          channel: cleanText(body.channel || 'bot-api', 32),
          signature: cleanText(body.signature || '', 128),
          sig: cleanText(body.signature || '', 128),
          createdAt,
          ts: new Date(createdAt).toISOString(),
          status: 'open',
          nativeMarketMaker: nativeVaultTrade,
          counterparty: nativeVaultTrade ? 'ost-native-vault' : cleanText(body.counterparty || '', 64),
          liquidityProvider: nativeVaultTrade ? 'ost-native-market-maker' : cleanText(body.liquidityProvider || '', 64),
          shareIssuer: nativeVaultTrade ? 'ost-native-vault' : cleanText(body.shareIssuer || '', 64),
          quoteAction: nativeVaultTrade ? 'buy-ask' : cleanText(body.quoteAction || '', 32),
          quoteModel: nativeVaultTrade ? 'ost-native-bid-ask-v2' : cleanText(body.quoteModel || '', 48),
          quotePrice: nativeVaultTrade ? price : cleanNumber(body.quotePrice),
          askPrice: nativeSelectedAsk,
          bidPrice: nativeSelectedBid,
          vaultSpread: nativeVaultTrade ? cleanNumber(nativeMarketStateBefore.vaultSpread || nativeMarketStateBefore.vaultEdge, 0) : cleanNumber(body.vaultSpread),
          vaultEdge: nativeVaultTrade ? cleanNumber(nativeMarketStateBefore.vaultEdge || nativeMarketStateBefore.vaultSpread, 0) : cleanNumber(body.vaultEdge),
          vaultFlow: nativeVaultTrade ? 'share-sale' : cleanText(body.vaultFlow || '', 48),
          vaultGrossInOst: nativeVaultTrade ? stake : 0,
          vaultGrossOutOst: 0,
          sharesCreated: nativeVaultTrade && price > 0 ? stake / price : 0,
          sharesRedeemed: 0,
          syncedAt: createdAt
        };
        if (env.OST_KV) {
          await recordBucketUpdate(env, `positions:${wallet}`, bucket => ({ value: mergeNewest(bucket, record, 200) }));
          const recent = await kvGet(env, 'positions:recent', []);
          await kvPut(env, 'positions:recent', mergeNewest(recent, record, 100), 60 * 60 * 24 * 7);
        }
        const marketState = await applyNativePositionToMarketState(env, record, nativeMarketStateBefore ? nativeMarketStateBefore.baseYesPrice : null);
        publishPositionRealtime(env, record, marketState, record);
        return json({ ok: true, order: record, stored: !!env.OST_KV, marketState }, 200, { 'cache-control': 'no-store' });
      }

      if (sub === '/order/cashout' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch (_) { return json({ error: 'invalid_json' }, 400); }
        const wallet = cleanText(body && body.wallet, 64);
        const orderId = cleanText(body && body.orderId, 128);
        if (!wallet || !orderId) return json({ error: 'missing_fields', required: ['wallet', 'orderId'] }, 400);
        if (!env.OST_KV) return json({ error: 'kv_not_configured' }, 503);
        const walletKey = `positions:${wallet}`;
        const findOrder = bucket => (Array.isArray(bucket) ? bucket.findIndex(p => p && (p.id === orderId || p.signature === orderId)) : -1);
        const walletBucket = await recordBucketGet(env, walletKey, []);
        const idx = findOrder(walletBucket);
        if (idx < 0) return json({ error: 'order_not_found', orderId }, 404);
        const before = clonePlain(walletBucket[idx]);
        const order = walletBucket[idx];
        const side = String(order.side || body.side || 'YES').toUpperCase() === 'NO' ? 'NO' : 'YES';
        const nativeStateBefore = isOstNativeMarketId(order.marketId, order.source)
          ? await getNativeMarketState(env, order.marketId, order.baseYesPrice != null ? order.baseYesPrice : order.yesPrice)
          : null;
        const entryPrice = cleanProbability(order.price != null ? order.price : (side === 'NO' ? order.noPrice : order.yesPrice));
        const shares = Math.max(0, cleanNumber(order.shares, entryPrice > 0 ? cleanNumber(order.stake, 0) / entryPrice : 0) || 0);
        const bidPrice = nativeStateBefore ? nativeTradePriceFromState(nativeStateBefore, side, 'sell') : cleanProbability(body.sellPrice != null ? body.sellPrice : order.sellPrice);
        const serverPayout = bidPrice != null && shares > 0 ? shares * bidPrice : cleanNumber(order.potentialReturn, 0);
        const requestedPayout = cleanNumber(body.payoutOst, null);
        const payoutOst = Math.max(0, Math.min(Number.isFinite(requestedPayout) && requestedPayout >= 0 ? requestedPayout : serverPayout, serverPayout));
        order.status = 'cashed-out';
        order.cashedOut = true;
        order.cashoutKind = cleanText(body.cashoutKind || 'bot-cashout', 40);
        order.cashoutSig = cleanText(body.signature || '', 128);
        order.cashoutOst = payoutOst;
        order.cashoutAt = Date.now();
        order.resolvedAt = Date.now();
        if (bidPrice != null) {
          order.sellPrice = bidPrice;
          order.sellValue = payoutOst;
          order.finalYesPrice = side === 'YES' ? bidPrice : 1 - bidPrice;
          order.finalNoPrice = side === 'NO' ? bidPrice : 1 - bidPrice;
        }
        if (nativeStateBefore) {
          order.nativeMarketMaker = true;
          order.counterparty = 'ost-native-vault';
          order.liquidityProvider = 'ost-native-market-maker';
          order.shareRedeemer = 'ost-native-vault';
          order.quoteAction = 'sell-bid';
          order.quoteModel = 'ost-native-bid-ask-v2';
          order.quotePrice = bidPrice;
          order.bidPrice = bidPrice;
          order.vaultSpread = cleanNumber(nativeStateBefore.vaultSpread || nativeStateBefore.vaultEdge, 0);
          order.vaultEdge = cleanNumber(nativeStateBefore.vaultEdge || nativeStateBefore.vaultSpread, 0);
          order.vaultFlow = 'share-buyback';
          order.vaultGrossInOst = 0;
          order.vaultGrossOutOst = payoutOst;
          order.sharesCreated = 0;
          order.sharesRedeemed = shares;
        }
        // Apply only the fields this cash-out changed, onto the FRESH bucket
        // (compare-and-swap), so a concurrent write is never overwritten.
        const patch = {};
        for (const k of Object.keys(order)) if (JSON.stringify(order[k]) !== JSON.stringify(before[k])) patch[k] = order[k];
        const saved = await recordBucketUpdate(env, walletKey, bucket => {
          const i = findOrder(bucket);
          if (i < 0) return { write: false, notFound: true };
          bucket[i] = Object.assign({}, bucket[i], patch);
          return { value: bucket, order: bucket[i] };
        });
        if (saved.notFound) return json({ error: 'order_not_found', orderId }, 404);
        if (!saved.stored) return json({ ok: false, error: 'store_busy', code: 'store_busy', retryable: true }, 503);
        Object.assign(order, saved.order || {});
        const marketState = await applyNativePositionToMarketState(env, order, order.yesPrice);
        const flowRecord = recentFlowRecordForPosition(order);
        if (flowRecord) {
          const recent = await kvGet(env, 'positions:recent', []);
          await kvPut(env, 'positions:recent', mergeNewest(recent, flowRecord, 100), 60 * 60 * 24 * 7);
        }
        publishPositionRealtime(env, order, marketState, flowRecord);
        return json({ ok: true, order, marketState, flowRecord: flowRecord !== order ? flowRecord : null }, 200, { 'cache-control': 'no-store' });
      }

      return json({ error: 'unknown_bot_endpoint', path, hint: 'GET /bot/v1/health for docs' }, 404);
    }

    return json({ error: 'not_found', message: 'Unknown endpoint. GET /health for the full endpoint list.' }, 404);
  }
};

// Contract C4: nothing escapes the router as an opaque platform error. A thrown
// Durable Object call (reset / overload) becomes a readable, CORS-enabled 503
// the client can act on; anything else a CORS-enabled 500. Money handlers
// catch their own post-broadcast errors and always answer with the signature.
export default {
  async fetch(request, env, ctx) {
    try {
      return await OST_ROUTER.fetch(request, env, ctx);
    } catch (err) {
      const msg = String((err && err.message) || err || '');
      const isGate = /durable object|reset because|code was updated|overloaded|exceeded|network connection lost|internal error in durable/i.test(msg);
      return json({
        ok: false,
        error: isGate ? 'gate_reset' : 'internal_error',
        code: isGate ? 'gate_reset' : 'internal_error',
        retryable: true,
        message: isGate
          ? 'An OST service restarted mid-request. Check your balance before retrying — money calls never pay twice.'
          : 'Something went wrong on the OST server. Try again in a moment.',
        detail: msg.slice(0, 160)
      }, isGate ? 503 : 500, { 'cache-control': 'no-store' });
    }
  }
};
