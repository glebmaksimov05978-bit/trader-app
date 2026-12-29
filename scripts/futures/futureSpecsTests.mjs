import assert from 'node:assert/strict';
import { completeFutureMargin, findExactFuture, parseBrokerFutureSpec } from '../../src/services/marketData/brokerMargin.js';
import { fetchActiveFutureCard } from '../../src/services/marketData/futuresSpecs.js';
import { TinkoffAPI } from '../../src/services/tinkoff.js';

const quote = (units) => ({ units: String(units), nano: 0 });
const incomplete = { ticker: 'TEST', uid: 'contract', initialMarginOnBuy: quote(100), minPriceIncrement: quote(1) };
const complete = { initialMarginOnSell: quote(120), minPriceIncrement: quote(2), minPriceIncrementAmount: quote(20) };
const marginRequest = async (method, body) => {
  assert.ok(method.endsWith('/GetFuturesMargin'));
  assert.equal(body.instrumentId, 'contract');
  return complete;
};
const ready = await completeFutureMargin(marginRequest, incomplete);
const api = new TinkoffAPI('test');
api.request = marginRequest;
assert.deepEqual(await api.withFuturesMargin(incomplete), ready);
assert.deepEqual(parseBrokerFutureSpec(ready), { initialMarginBuy: 100, initialMarginSell: 120, minStep: 2, minStepAmount: 20, lot: 0 });

async function unrelated(method) {
  if (method.endsWith('/FutureBy')) return { instrument: { ticker: 'TEST2' } };
  return { instruments: [{ ticker: 'TEST2', uid: 'other' }] };
}
assert.equal(await findExactFuture(unrelated, 'TEST'), null);
api.request = unrelated;
assert.equal(await api.getFutureByTicker('TEST'), null);

const originalFetch = globalThis.fetch;
const table = (data) => ({ securities: { columns: ['SECID', 'MINSTEP', 'STEPPRICE', 'INITIALMARGIN', 'LOTVOLUME'], data } });
try {
  let catalogueRequests = 0;
  globalThis.fetch = async (url) => {
    if (url.includes('/TEST.json')) return { ok: true, json: async () => table([['TEST', 1, null, 100, 1]]) };
    if (url.includes('/ABSENT.json')) return { ok: false };
    catalogueRequests++;
    return { ok: true, json: async () => table([['TEST2', 3, 30, 200, 1], ['TEST', 2, 20, 120, 1]]) };
  };
  assert.deepEqual(await fetchActiveFutureCard(' test '), { minPriceIncrement: 2, minPriceIncrementAmount: 20, initialMargin: 100, lot: 1 });
  assert.equal(await fetchActiveFutureCard('ABSENT'), null);
  assert.equal(catalogueRequests, 1);
} finally { globalThis.fetch = originalFetch; }
console.log('Проверки точной спецификации фьючерса прошли');
