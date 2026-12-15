// Per-wallet record buckets (positions:<w>, wallet:events:<w>) — run: node --test "test/*.mjs"
// Drives the real router against a SQLite-backed D1 fake and a KV fake with metadata.
// Two query-string imports of index.js are two module instances, i.e. two isolates.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync, sign, createHash, randomBytes } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';

let n = 0;
const isolate = async () => (await import('../src/index.js?iso=' + (++n))).default;

function fakeEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER, updated_at INTEGER)');
  const kv = new Map();
  const ctl = { d1Down: false, kvPutDown: false, lag: 0 };
  const tick = () => new Promise(r => setTimeout(r, Math.random() * ctl.lag));
  const stmt = (sql, a = []) => ({
    bind: (...b) => stmt(sql, b),
    first: async () => { await tick(); if (ctl.d1Down) throw new Error('D1_ERROR'); return db.prepare(sql).get(...a) || null; },
    all: async () => { await tick(); if (ctl.d1Down) throw new Error('D1_ERROR'); return { results: db.prepare(sql).all(...a) }; },
    run: async () => { await tick(); if (ctl.d1Down) throw new Error('D1_ERROR'); const r = db.prepare(sql).run(...a); return { meta: { changes: Number(r.changes) } }; }
  });
  return {
    ctl, kv,
    d1Put: (k, v, at) => db.prepare('INSERT OR REPLACE INTO kv VALUES (?,?,NULL,?)').run(k, JSON.stringify(v), at),
    d1Get: (k) => { const r = db.prepare('SELECT v FROM kv WHERE k=?').get(k); return r ? JSON.parse(r.v) : null; },
    legacyKv: (k, v) => kv.set(k, { s: JSON.stringify(v), metadata: null }),
    WALLET_AUTH_MODE: 'enforce',
    DB: { prepare: (s) => stmt(s), exec: async () => {} },
    OST_KV: {
      get: async (k, o) => { await tick(); const e = kv.get(k); return e ? ((o && (o.type || o)) === 'json' ? JSON.parse(e.s) : e.s) : null; },
      getWithMetadata: async (k) => { await tick(); const e = kv.get(k); return { value: e ? JSON.parse(e.s) : null, metadata: e ? e.metadata : null }; },
      put: async (k, s, o) => { await tick(); if (ctl.kvPutDown) throw new Error('KV quota'); kv.set(k, { s: String(s), metadata: (o && o.metadata) || null }); },
      delete: async (k) => { kv.delete(k); }, list: async () => ({ keys: [] })
    }
  };
}
function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { address: new PublicKey(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toBase58(), privateKey };
}
const sigLike = () => new PublicKey(randomBytes(32)).toBase58() + new PublicKey(randomBytes(32)).toBase58().slice(0, 43);
const ctx = { waitUntil() {}, passThroughOnException() {} };
const B = 'https://x.test';
const events = async (w, env, a) => (await (await w.fetch(new Request(`${B}/wallet/events/${a}?limit=300`), env, ctx)).json()).events;
const positions = async (w, env, a) => { const j = await (await w.fetch(new Request(`${B}/positions/${a}`), env, ctx)).json(); return j.positions || j.records || j; };
function post(w, env, who, path, body, o = {}) {
  const text = JSON.stringify(body), ts = o.ts || Date.now(), nonce = randomBytes(8).toString('hex');
  const h = { 'content-type': 'application/json' };
  if (who) {
    const msg = `OST-AUTH|v1|${who.address}|POST|${path}|${createHash('sha256').update(text).digest('hex')}|${ts}|${nonce}`;
    Object.assign(h, { 'x-ost-wallet': who.address, 'x-ost-ts': String(ts), 'x-ost-nonce': nonce, 'x-ost-sig': sign(null, Buffer.from(msg), who.privateKey).toString('base64') });
  }
  return w.fetch(new Request(B + path, { method: 'POST', headers: h, body: o.tamper || text }), env, ctx);
}
const ev = (i, x = {}) => ({ id: 'e' + i, kind: 'send', sig: sigLike(), amount: i, ts: 1e12 + i, ...x });
const ids = (l) => l.map(x => x.id).sort();

test('legacy KV newer than D1: union is served and persisted, then survives a new write', async () => {
  const env = fakeEnv(), W = wallet(), k = 'wallet:events:' + W.address, w = await isolate();
  const [a, b, c] = [ev(1), ev(2), ev(3)];
  env.d1Put(k, [a], 5); env.legacyKv(k, [c, b, a]);
  assert.deepEqual(ids(await events(w, env, W.address)), ['e1', 'e2', 'e3']);
  assert.deepEqual(ids(env.d1Get(k)), ['e1', 'e2', 'e3']);
  assert.equal((await post(w, env, W, '/wallet/events', { wallet: W.address, ...ev(4) })).status, 200);
  assert.deepEqual(ids(await events(await isolate(), env, W.address)), ['e1', 'e2', 'e3', 'e4']);
});
test('first operation after deploy is a WRITE: legacy rows on either side are kept', async () => {
  const env = fakeEnv(), W = wallet(), k = 'wallet:events:' + W.address, w = await isolate();
  env.d1Put(k, [ev(1)], 5); env.legacyKv(k, [ev(2)]);
  await post(w, env, W, '/wallet/events', { wallet: W.address, ...ev(3) });
  assert.deepEqual(ids(env.d1Get(k)), ['e1', 'e2', 'e3']);
});
test('KV-only bucket (D1 row missing) is adopted', async () => {
  const env = fakeEnv(), W = wallet(), k = 'wallet:events:' + W.address;
  env.legacyKv(k, [ev(2), ev(1)]);
  assert.deepEqual(ids(await events(await isolate(), env, W.address)), ['e1', 'e2']);
  assert.deepEqual(ids(env.d1Get(k)), ['e1', 'e2']);
});
test('a stale open copy never re-opens a sold ticket, whichever store holds it', async () => {
  for (const soldIn of ['d1', 'kv']) {
    const env = fakeEnv(), W = wallet(), k = 'positions:' + W.address, sig = sigLike();
    const open = { id: 'T', wallet: W.address, signature: sig, status: 'open', stake: 5, side: 'YES', marketId: 'm', ts: 9e12, syncedAt: 9e12 };
    const sold = { ...open, status: 'sold', cashoutAt: 100, cashoutSig: sigLike(), sellValue: 6, syncedAt: 100 };
    env.d1Put(k, [soldIn === 'd1' ? sold : open], 5); env.legacyKv(k, [soldIn === 'd1' ? open : sold]);
    const list = await positions(await isolate(), env, W.address);
    assert.equal(list.length, 1); assert.equal(list[0].status, 'sold', soldIn);
    assert.equal(env.d1Get(k)[0].status, 'sold');
  }
});
test('40 signed writers over two isolates with legacy data: nothing lost', async () => {
  const env = fakeEnv(), W = wallet(), k = 'wallet:events:' + W.address, two = [await isolate(), await isolate()];
  env.legacyKv(k, [ev(900)]); env.d1Put(k, [ev(901)], 5); env.ctl.lag = 3;
  let ok = 0;
  await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    for (let t = 0; t < 12; t++) { const r = await post(two[i % 2], env, W, '/wallet/events', { wallet: W.address, ...ev(i) }); if (r.status === 200) { ok++; return; } assert.equal(r.status, 503); }
  }));
  assert.equal(ok, 40); assert.equal(env.d1Get(k).length, 42);
});
test('D1 outage: writes land in KV and come back after D1 heals; KV quota loses nothing', async () => {
  const env = fakeEnv(), W = wallet(), k = 'wallet:events:' + W.address;
  env.d1Put(k, [ev(1)], 5); env.ctl.d1Down = true; env.legacyKv(k, [ev(1, { sig: env.d1Get(k)[0].sig })]);
  assert.equal((await post(await isolate(), env, W, '/wallet/events', { wallet: W.address, ...ev(2) })).status, 200);
  env.ctl.d1Down = false;
  assert.deepEqual(ids(await events(await isolate(), env, W.address)), ['e1', 'e2']);
  env.ctl.kvPutDown = true;
  assert.equal((await post(await isolate(), env, W, '/wallet/events', { wallet: W.address, ...ev(3) })).status, 200);
  assert.deepEqual(ids(await events(await isolate(), env, W.address)), ['e1', 'e2', 'e3']);
});
test('POST /wallet/events requires the wallet\'s own signature', async () => {
  const env = fakeEnv(), W = wallet(), X = wallet(), w = await isolate(), body = { wallet: W.address, ...ev(1) };
  for (const [who, o] of [[null, {}], [X, {}], [W, { ts: Date.now() - 11 * 60e3 }], [W, { tamper: JSON.stringify({ ...body, amount: 999 }) }]]) {
    const r = await post(w, env, who, '/wallet/events', body, o), j = await r.json();
    assert.equal(r.status, 401); assert.ok(j.message && j.serverTime);
  }
  assert.equal(env.d1Get('wallet:events:' + W.address), null);
  assert.equal((await post(w, env, W, '/wallet/events', body)).status, 200);
});
test('full 300-row activity read stays cheap', async () => {
  const env = fakeEnv(), W = wallet(), k = 'wallet:events:' + W.address, w = await isolate();
  env.d1Put(k, Array.from({ length: 300 }, (_, i) => ev(i, { label: 'x'.repeat(120) })), 5);
  for (let i = 0; i < 20; i++) await events(w, env, W.address);
  const t = process.cpuUsage(); for (let i = 0; i < 100; i++) await events(w, env, W.address);
  const u = process.cpuUsage(t), ms = (u.user + u.system) / 1e5;
  console.log('cpu per GET incl. harness JSON:', ms.toFixed(2), 'ms'); assert.ok(ms < 10);
});
