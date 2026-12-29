import { applyBrokerVarMargin, sessionDay, vmClusters } from './varMargin';

// Сделка-фьючерс в том виде, в каком её отдаёт импорт после расчёта «по ценам».
function fut(ticker, direction, legs, rubPerPoint, commission = 0) {
  const sign = direction === 'long' ? 1 : -1;
  const opens = legs.filter((l) => l.type === 'open');
  const opened = opens.reduce((s, l) => s + l.quantity, 0);
  const entry = opens.reduce((s, l) => s + l.price * l.quantity, 0) / opened;
  const pnlPoints = legs.filter((l) => l.type === 'close').reduce((s, l) => s + (l.price - entry) * sign * l.quantity, 0);
  const closed = legs.filter((l) => l.type === 'close').reduce((s, l) => s + l.quantity, 0);
  return {
    ticker, isFuture: true, direction, legs, volume: opened, remainingVolume: opened - closed,
    status: closed >= opened ? 'closed' : 'partial', pnlPoints, commission, rubPerPoint,
    pnl: Math.round((pnlPoints * rubPerPoint - commission) * 100) / 100, existingTradeId: null,
  };
}
const leg = (type, price, quantity, timestampUtc) => ({ type, price, quantity, timestampUtc });
const rpp = (t) => t.rubPerPoint;

test('вечерняя сессия относится к следующему дню', () => {
  expect(sessionDay('2025-07-28T06:00:00Z')).toBe('2025-07-28'); // 09:00 мск
  expect(sessionDay('2025-07-28T17:36:00Z')).toBe('2025-07-29'); // 20:36 мск
  expect(sessionDay('2025-07-28T15:49:00Z')).toBe('2025-07-28'); // 18:49 мск
});

test('связки: от нулевой позиции до нулевой', () => {
  const c = vmClusters([
    { date: '2025-07-18', posStart: -16, posEnd: 20, amount: -10883 },
    { date: '2025-07-17', posStart: 0, posEnd: -16, amount: 4161.56 },
    { date: '2025-07-21', posStart: 20, posEnd: 20, amount: 6796.4 },
    { date: '2025-07-22', posStart: 20, posEnd: 0, amount: 1800 },
    { date: '2025-07-24', posStart: 0, posEnd: -16, amount: 5559.2 },
  ]);
  expect(c.map((x) => [x.from, x.to, x.total, x.complete])).toEqual([
    ['2025-07-17', '2025-07-22', 1874.96, true],
    ['2025-07-24', '2025-07-24', 5559.2, false],
  ]);
});

test('обычный рублёвый фьючерс внутри дня: маржа равна ходу цены, поправка ноль', () => {
  // GZU5: ход −830 пунктов × 1 ₽, комиссия 452,63 → −1 282,63. Брокер начислил −830.
  const t = fut('GZU5', 'long', [leg('open', 12644.93, 15, '2025-07-15T10:28:00Z'), leg('close', 12589.6, 15, '2025-07-15T12:22:00Z')], 1, 452.63);
  t.pnlPoints = -830; t.pnl = -1282.63;
  const { trades, report } = applyBrokerVarMargin([t], [{ date: '2025-07-15', code: 'GZU5', posStart: 0, posEnd: 0, amount: -830 }], rpp);
  expect(trades[0].pnl).toBe(-1282.63);
  expect(trades[0].brokerAdjustment).toBe(0);
  expect(trades[0].brokerVmShared).toBe(false);
  expect(report[0]).toMatchObject({ applied: true, residual: 0 });
});

test('вечный фьючерс через ночь: в результат добавляется фандинг из маржи брокера', () => {
  // Шорт 17 по 2780, закрыт вечером по 2737,5: ход 42,5 × 17 × 10 = 7 225. Брокер: 8 726,44 − 1 105 = 7 621,44.
  // Поправка +396,44; с комиссией 999,87 результат 7 225 − 999,87 + 396,44 = 6 621,57.
  const t = fut('IMOEXF', 'short', [leg('open', 2780, 17, '2025-07-28T06:00:00Z'), leg('close', 2737.5, 17, '2025-07-28T17:36:00Z')], 10, 999.87);
  const { trades } = applyBrokerVarMargin([t], [
    { date: '2025-07-29', code: 'IMOEXF', posStart: -17, posEnd: 0, amount: -1105 },
    { date: '2025-07-28', code: 'IMOEXF', posStart: 0, posEnd: -17, amount: 8726.44 },
  ], rpp);
  expect(trades[0].brokerAdjustment).toBe(396.44);
  expect(trades[0].pnl).toBe(6621.57);
  expect(trades[0].brokerVmShared).toBe(false);
});

test('две сделки в одной связке: сумма сходится с брокером до копейки, деление помечено приблизительным', () => {
  const a = fut('IMOEXF', 'short', [leg('open', 2783, 16, '2025-07-17T06:14:00Z'), leg('close', 2775, 16, '2025-07-18T13:16:00Z')], 10);
  const b = fut('IMOEXF', 'long', [leg('open', 2782, 20, '2025-07-18T13:18:00Z'), leg('close', 2831, 20, '2025-07-22T10:21:00Z')], 10);
  const vm = [
    { date: '2025-07-17', code: 'IMOEXF', posStart: 0, posEnd: -16, amount: 4161.56 },
    { date: '2025-07-18', code: 'IMOEXF', posStart: -16, posEnd: 20, amount: -10883 },
    { date: '2025-07-21', code: 'IMOEXF', posStart: 20, posEnd: 20, amount: 6796.4 },
    { date: '2025-07-22', code: 'IMOEXF', posStart: 20, posEnd: 0, amount: 1800 },
  ];
  const { trades } = applyBrokerVarMargin([a, b], vm, rpp);
  expect(Math.round((trades[0].pnl + trades[1].pnl) * 100) / 100).toBe(1874.96);
  expect(trades.every((t) => t.brokerVmShared)).toBe(true);
  // шорт держали 1 ночь × 16, лонг 2 ночи × 20 → доли 16 : 40
  expect(trades[0].brokerAdjustment / trades[1].brokerAdjustment).toBeCloseTo(16 / 40, 3);
});

test('отчёт 2026 года датирует маржу следующим рабочим днём — распознаётся по позиции', () => {
  const a = fut('IMOEXF', 'long', [leg('open', 2779, 1, '2026-04-02T11:30:12Z'), leg('close', 2763.5, 1, '2026-04-03T09:37:07Z')], 10);
  const b = fut('IMOEXF', 'short', [leg('open', 2763.5, 1, '2026-04-03T09:37:07Z'), leg('close', 2764.5, 1, '2026-04-03T09:45:56Z')], 10);
  const { trades } = applyBrokerVarMargin([a, b], [
    { date: '2026-04-06', code: 'IMOEXF', posStart: 1, posEnd: 0, amount: -120 },
    { date: '2026-04-03', code: 'IMOEXF', posStart: 0, posEnd: 1, amount: -79.88 },
  ], rpp);
  expect(trades[0].brokerAdjustment).toBe(-34.88); // ночь держал только лонг
  expect(trades[1].brokerAdjustment).toBe(0);
});

test('позиция перешла из прошлого отчёта — сделка не трогается, причина записана', () => {
  const t = fut('IMOEXF', 'long', [leg('open', 2700, 2, '2025-06-30T10:00:00Z'), leg('close', 2710, 2, '2025-07-01T10:00:00Z')], 10);
  const { trades, report } = applyBrokerVarMargin([t], [{ date: '2025-07-01', code: 'IMOEXF', posStart: 2, posEnd: 0, amount: 150 }], rpp);
  expect(trades[0].brokerAdjustment).toBeUndefined();
  expect(trades[0].pnl).toBe(200);
  expect(report[0].applied).toBe(false);
});

test('нет раздела с маржой (Excel, загрузка из Т-Банка) — сделки возвращаются как были', () => {
  const t = fut('SiZ6', 'long', [leg('open', 92000, 1, '2026-11-02T08:00:00Z'), leg('close', 92100, 1, '2026-11-02T09:00:00Z')], 1);
  expect(applyBrokerVarMargin([t], [], rpp).trades[0]).toBe(t);
});

test('стоимость пункта неизвестна, сделка в связке одна — результат берётся прямо из маржи брокера', () => {
  // Мини-серебро (цена в долларах): брокер списал 16,51 ₽, комиссия 3,10 → −19,61.
  const t = { ...fut('SVM5', 'long', [leg('open', 32.5, 1, '2025-04-16T08:00:00Z'), leg('close', 32.48, 1, '2025-04-16T09:00:00Z')], 0, 3.1), pnl: null, pnlNeedsSpecs: true, rubPerPoint: undefined };
  const { trades, report } = applyBrokerVarMargin([t], [{ date: '2025-04-16', code: 'SVM5', posStart: 0, posEnd: 0, amount: -16.51 }], rpp);
  expect(trades[0].pnl).toBe(-19.61);
  expect(trades[0].pnlNeedsSpecs).toBe(false);
  expect(report[0]).toMatchObject({ applied: true, fromVm: true });
});
