import test from 'node:test';
import assert from 'node:assert/strict';
import { ticketTruth, historyQuery } from '../src/venue-data.js';
const open = 1784667600000, round = async () => ({ found: true, priceToBeat: 66370.015, closePrice: 66308.465 });
const S = (x) => ({ amount: 1e6, side: 'no', price: 0.6506, market: 'ost-btc5m-' + open, blockTime: open / 1000 + 33, ...x });
const T = 1791640000;
function venue({ closed = true, yes = '1', mid = '0.5', asOf = 0.4, age = 60 } = {}) {
  globalThis.fetch = async (u) => { u = String(u);
    const j = /gamma/.test(u) ? { closed, outcomes: '["Yes","No"]', outcomePrices: JSON.stringify([yes, String(1 - yes)]), clobTokenIds: '["11111111111","22222222222"]' }
      : /midpoint/.test(u) ? { mid } : { data: asOf == null ? [] : [{ timestamp: T - age, price: asOf }] };
    return new Response(JSON.stringify(j)); };
}
test('a won BTC round is worth its shares; a lost one nothing', async () => {
  const w = await ticketTruth(S(), { roundResult: round }); assert.ok(w.maxOst >= 1491310.77 && w.maxOst < 1.54e6);
  assert.equal((await ticketTruth(S({ side: 'yes' }), { roundResult: round })).lost, true);
});
test('BTC: staked outside the round, tied, unknown or a forged tiny price gains nothing', async () => {
  assert.equal(await ticketTruth(S({ blockTime: open / 1000 + 301 }), { roundResult: round }), null);
  assert.equal(await ticketTruth(S(), { roundResult: async () => null }), null);
  assert.equal(await ticketTruth(S(), { roundResult: async () => ({ priceToBeat: 5, closePrice: 5 }) }), null);
  assert.ok((await ticketTruth(S({ price: 0.02 }), { roundResult: round })).maxOst <= 3e6 + 1);
});
test('Polymarket: entry uses the real price at stake time, not the buyer\'s memo', async () => {
  const s = { amount: 100, side: 'yes', price: 0.02, market: '682705', blockTime: T };
  venue(); assert.ok(Math.abs((await ticketTruth(s)).maxOst - 100 / 0.38) < 1e-6);
  venue({ yes: '0' }); assert.equal((await ticketTruth(s)).lost, true);
  venue({ closed: false, mid: '0.6' }); assert.ok(Math.abs((await ticketTruth(s)).maxOst - 100 / 0.38 * 0.62) < 1e-6);
  venue({ asOf: null }); assert.equal(await ticketTruth(s), null);
  venue({ age: 9e5 }); assert.equal(await ticketTruth(s), null);
  venue(); assert.equal(await ticketTruth({ ...s, market: 'ost-eth5m-1' }), null);
});
test('old history queries map to the new API', () => {
  const q = (s) => historyQuery(new URLSearchParams('market=12345678901&' + s), 1.8e12).toString();
  assert.match(q('interval=1d&fidelity=10'), /interval=1d&bucket_seconds=600/);
  assert.match(q('interval=1w&fidelity=1'), /bucket_seconds=300/);
  assert.match(q('interval=1h&fidelity=1'), /start=1799996400&end=1800000000&bucket_seconds=60/);
  assert.match(q('interval=max&fidelity=720'), /interval=max&bucket_seconds=43200/);
  assert.equal(historyQuery(new URLSearchParams('market=x')), null);
});
test('a finished market cannot be bought; an unreachable venue does not block', async () => {
  const { marketEnded } = await import('../src/venue-data.js');
  venue({ closed: true }); assert.equal(await marketEnded('608565'), true);
  venue({ closed: false }); assert.equal(await marketEnded('608565'), false);
  globalThis.fetch = async () => { throw new Error('down'); }; assert.equal(await marketEnded('608565'), false);
});
