import { getBacktestPageCache, resetBacktestPageCache } from './backtest/pageStateCache';
import { inspectJournalPositions, resolveAccountId } from './positionSync';

test('смена кабинета и выход сбрасывают состояние бэктеста', () => {
  const prior = getBacktestPageCache('alpha');
  prior.result = [1];
  expect(getBacktestPageCache('alpha').result).toEqual([1]);
  const next = getBacktestPageCache('beta');
  prior.result = [2];
  expect(next).toEqual({});
  next.result = [3];
  resetBacktestPageCache();
  expect(getBacktestPageCache('beta')).toEqual({});
});

test('привязка заявки важнее счёта для сверки', async () => {
  const profile = { tinkoffAccountId: 'default' };
  const trade = { orderAccountId: 'original' };
  expect(await resolveAccountId({ profile, trade })).toBe('original');
  expect(await resolveAccountId({ profile })).toBe('default');
  expect(await resolveAccountId({ profile, trade: { pendingOrder: { accountId: 'pending' } } })).toBe('pending');
});

test('один запрос на счёт, отсутствие позиции и докупка не меняют журнал', async () => {
  const trades = [
    { id: 'a', status: 'open', orderAccountId: 'original', ticker: 'DEMO_A' },
    { id: 'b', status: 'partial', orderAccountId: 'original', ticker: 'DEMO_B', lot: 10, remainingVolume: 2, direction: 'long' },
    { id: 'c', status: 'closed', ticker: 'DEMO_A' },
    { id: 'd', status: 'open', ticker: 'DEMO_B' },
  ];
  const fetchPositions = jest.fn().mockResolvedValue([{ ticker: 'DEMO_B', quantity: 30, direction: 'long' }]);
  const notes = await inspectJournalPositions({ trades, token: 'test', fetchPositions });
  expect(fetchPositions).toHaveBeenCalledTimes(1);
  expect(fetchPositions).toHaveBeenCalledWith({ token: 'test', accountId: 'original' });
  expect(notes.get('a')).toMatch(/позиции нет/);
  expect(notes.get('b')).toMatch(/расходится/);
  expect(notes.size).toBe(2);
  expect(trades[0].status).toBe('open');
  fetchPositions.mockRejectedValue(new Error('offline'));
  const failure = await inspectJournalPositions({ trades, token: 'test', fetchPositions });
  expect(failure.get('a')).toMatch(/недоступна/);
});
