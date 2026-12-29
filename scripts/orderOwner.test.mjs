// Offline only. Never call a broker, identity provider or external service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleOrder, handleOrderConfig, handleOrderState } from '../workers/telegram-webhook/src/orders.js';

for (const handler of [handleOrder, handleOrderConfig, handleOrderState]) {
  test(handler.name + ' requires an explicitly configured owner', async t => {
    const network = t.mock.method(globalThis, 'fetch', () => { throw Error('network forbidden'); });
    for (const owner of [undefined, '', '  ', null, false]) {
      const req = new Request('https://local.invalid/', {method: handler === handleOrderConfig ? 'GET' : 'POST'});
      const res = await handler(req, { OWNER_UID: owner, FIREBASE_PROJECT_ID: 'demo-traderpro-stage12' });
      assert.equal(res.status, 403);
      assert.match(JSON.stringify(await res.json()), /не настроен/);
    }
    const req = new Request('https://local.invalid/', {method: handler === handleOrderConfig ? 'GET' : 'POST'});
    const res = await handler(req, { OWNER_UID: 'synthetic-owner', FIREBASE_PROJECT_ID: 'demo-traderpro-stage12' });
    assert.equal(res.status, 403);
    assert.doesNotMatch(JSON.stringify(await res.json()), /не настроен/);
    assert.equal(network.mock.callCount(), 0);
  });
}
