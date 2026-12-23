import { accountStorage } from './accountStorage';

test.each([
  ['tp.setupDraft.v1', false],
  ['traderpro-calculator-draft', true],
  ['traderpro_last_order_account', false],
  ['tp_report_export_v1', false],
  ['tp.vmSyncAt', false],
])('выход и смена пользователя не смешивают записи %s', (key, session) => {
  const store = session ? sessionStorage : localStorage;
  store.setItem(key, 'legacy');
  const a = accountStorage('alpha', key, session);
  const b = accountStorage('beta', key, session);
  expect(a.read()).toBeNull();
  a.save('a');
  expect(b.read()).toBeNull();
  b.save('b');
  for (const id of [null, undefined, '', '  ']) {
    const guest = accountStorage(id, key, session);
    guest.save('unknown');
    expect(guest.read()).toBeNull();
    guest.clear();
  }
  expect(accountStorage('alpha', key, session).read()).toBe('a');
  expect(accountStorage('beta', key, session).read()).toBe('b');
  expect(accountStorage('alpha', key, !session).read()).toBeNull();
  a.clear();
  expect(a.read()).toBeNull();
  expect(b.read()).toBe('b');
  expect(store.getItem(key)).toBe('legacy');
});
