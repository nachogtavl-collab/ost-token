// End-to-end money check with a throwaway devnet wallet, through the site's own code.
// PW=<playwright> SITE=http://127.0.0.1:8787/ node scripts/tests/money-e2e.cjs
// Local build only: it creates a wallet and moves devnet tokens. One faucet claim per run.
const { chromium } = require(process.env.PW || 'playwright');
const { Keypair } = require('../../workers/ost-api/node_modules/@solana/web3.js');
const SITE = process.env.SITE || 'http://127.0.0.1:8787/';
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(SITE)) throw new Error('local build only');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0;
const R = (name, ok, detail) => { if (!ok) fails++; console.log((ok ? 'PASS ' : 'FAIL ') + name + '  ' + JSON.stringify(detail === undefined ? '' : detail).slice(0, 420)); };

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const key = Array.from(Keypair.generate().secretKey), friend = Keypair.generate().publicKey.toBase58();
  await ctx.addInitScript((k) => {
    localStorage.setItem('ost_prefs', JSON.stringify({ lang: 'en', currency: 'USD', welcomeVersion: 'currency-picker-v2' }));
    localStorage.setItem('ost.welcome.version', 'currency-picker-v2');
    if (!localStorage.getItem('ost.localWallet.v1')) localStorage.setItem('ost.localWallet.v1', JSON.stringify({ createdAt: Date.now(), secretKey: k }));
  }, key);
  const p = await ctx.newPage(); const errs = [], calls = [], notes = [];
  p.on('pageerror', e => errs.push(String(e).slice(0, 200)));
  p.on('response', async r => { const u = r.url(); if (/ost-api/.test(u) && r.request().method() === 'POST') { let body = ''; if (r.status() >= 400) body = (await r.text().catch(() => '')).slice(0, 200); calls.push(r.status() + ' ' + new URL(u).pathname + (body ? ' ' + body : '')); } });
  await p.goto(SITE, { waitUntil: 'load', timeout: 90000 });
  await p.waitForFunction(() => window.OST_WALLET && window.OST_PLAY && window.OST_BALANCE, null, { timeout: 60000 });
  await p.evaluate(() => { window.__notes = []; const o = window.OST_NOTIFY; if (typeof o === 'function') window.OST_NOTIFY = function (n) { try { window.__notes.push((n.kind || '') + ': ' + (n.title || '') + ' — ' + (n.body || '')); } catch (_) {} return o.apply(this, arguments); }; });
  // run fn in the page, time it, return { ms, v } or { ms, err }
  const run = (fn, arg, ms = 90000) => p.evaluate(async ([src, a, lim]) => {
    const t = performance.now();
    try { const v = await Promise.race([eval('(' + src + ')')(a), new Promise((_, j) => setTimeout(() => j(new Error('timed out after ' + lim / 1000 + ' s')), lim))]); return { ms: Math.round(performance.now() - t), v }; }
    catch (e) { return { ms: Math.round(performance.now() - t), err: String((e && (e.message || e.code)) || e).slice(0, 300), code: e && e.code }; }
  }, [fn.toString(), arg, ms]);
  const bal = async () => (await run(async () => { await OST_BALANCE.refreshNow().catch(() => {}); await OST_PLAY.refresh(true).catch(() => {}); const g = (f) => { try { const v = OST_BALANCE[f](); return typeof v === 'number' ? Math.round(v * 1e4) / 1e4 : null; } catch (_) { return null; } }; return { ost: g('onchainOstc'), ostg: g('onchainOstg'), play: g('play'), sol: g('sol') }; })).v || {};
  try {
    let r = await run(async () => { if (!OST_WALLET.pubkey()) await OST_WALLET.connect('local'); return String(OST_WALLET.pubkey()); });
    R('wallet connects', !r.err && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(r.v || ''), r);
    r = await run(async () => { await window.runOstFaucetFlow(); for (let i = 0; i < 40; i++) { await OST_BALANCE.refreshNow().catch(() => {}); if (OST_BALANCE.onchainOstc() >= 100) return OST_BALANCE.onchainOstc(); await new Promise(s => setTimeout(s, 1500)); } throw new Error('100 OST never arrived'); }, null, 120000);
    R('faucet: 100 OST arrives', !r.err, r);
    let b0 = await bal();
    r = await run(() => OST_BRIDGE_UI.convert('to-ostg', 40)); await sleep(2500); let b1 = await bal();
    R('bridge: 40 OST -> OSTG', !r.err && b1.ostg >= 39.9 && b1.ost <= b0.ost - 39.9, { ms: r.ms, err: r.err, before: b0, after: b1 });
    r = await run(() => OST_PLAY.deposit(30, { waitMs: 20000 })); await sleep(2500); let b2 = await bal();
    R('deposit: 30 OSTG -> play balance', !r.err && b2.play >= 29.9, { ms: r.ms, err: r.err, after: b2 });
    r = await run(() => OST_PLAY.bet('dice', { target: 50, dir: 'under' }, 1, 5));
    const res = (r.v && r.v.results) || [];
    R('dice: 5 server-settled rolls, balance adds up', !r.err && res.length === 5 && Math.abs(r.v.balance - (b2.play + res.reduce((s, x) => s + x.net, 0))) < 1e-4, { ms: r.ms, err: r.err, nets: res.map(x => x.net), balance: r.v && r.v.balance });
    r = await run(async () => { const o = await OST_PLAY.stockOpen('AAPL', 'long', 5); const list = await OST_PLAY.stockPositions(); const id = (o.position && o.position.id) || (list[0] && list[0].id); const c = await OST_PLAY.stockClose(id); return { opened: o.position || o, listed: list.length, closed: c.payout != null ? c.payout : c }; });
    R('stocks: open and close an AAPL mirror', !r.err && r.v.listed >= 1, r);
    r = await run(async () => { const coins = (await (await fetch(OST_API_BASE + '/launchpad/coins')).json()).coins; const c = coins[0]; const buy = await OST_PLAY.memeBuy(c.mint, c.symbol, 3); const h = await OST_PLAY.memeHoldings(); const have = Number(h[c.mint] && (h[c.mint].tokens || h[c.mint].amount || h[c.mint])) || Number(buy.tokensOut); const sell = await OST_PLAY.memeSell(c.mint, have); return { coin: c.symbol, tokens: have, back: sell.ostOut != null ? sell.ostOut : sell }; });
    R('launchpad: buy and sell a coin', !r.err && r.v.tokens > 0, r);
    r = await run(async () => { const m = (window.OST_NATIVE_MARKET_IDS || {}); await OST_PREDICT_MOBILE.openFlagship(); await new Promise(s => setTimeout(s, 2500)); const cur = OST_PREDICT_MOBILE.current && OST_PREDICT_MOBILE.current(); return { market: cur && (cur.id || cur.marketId), title: cur && cur.title, ids: Object.keys(m).slice(0, 3) }; });
    R('markets: BTC 5-minute market opens', !r.err && /btc5m/.test(String(r.v && r.v.market)), r);
    let b3 = await bal();
    r = await run((amt) => OST_PLAY.cashout(amt), Math.max(1, Math.floor(b3.play - 1))); await sleep(3000); let b4 = await bal();
    R('cash out: play balance -> wallet OSTG', !r.err && b4.ostg > b3.ostg, { ms: r.ms, err: r.err, before: b3, after: b4 });
    r = await run((amt) => OST_BRIDGE_UI.convert('to-ost', amt), Math.floor(b4.ostg)); await sleep(2500); let b5 = await bal();
    R('bridge back: OSTG -> OST', !r.err && b5.ost > b4.ost, { ms: r.ms, err: r.err, after: b5 });
    r = await run((to) => OST_SEND.send({ asset: 'OST', to, amount: 5 }), friend); await sleep(2500); let b6 = await bal();
    R('send: 5 OST to a brand-new wallet, no SOL needed', !r.err && b6.ost <= b5.ost - 4.99, { ms: r.ms, err: r.err, after: b6 });
    r = await run((to) => OST_SEND.send({ asset: 'OST', to, amount: 1e9 }), friend);
    R('send: more than the balance is refused before signing', !!r.err && r.ms < 8000, r);
  } catch (e) { R('run', false, String(e).slice(0, 300)); }
  notes.push(...await p.evaluate(() => window.__notes || []).catch(() => []));
  console.log('\n-- notices the user saw'); [...new Set(notes)].forEach(n => console.log('  ' + n.slice(0, 200)));
  console.log('-- server calls that failed'); calls.filter(c => !/^2/.test(c)).forEach(c => console.log('  ' + c));
  console.log('-- page errors', JSON.stringify(errs));
  await b.close(); console.log(fails ? fails + ' FAILED' : 'ALL PASS'); process.exit(fails ? 1 : 0);
})();
