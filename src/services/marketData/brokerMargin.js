// src/services/marketData/brokerMargin.js
//
// Гарантийное обеспечение (ГО) и «плечо» фьючерса из ответа брокера (Т-Банк, метод FutureBy).
//
// Зачем отдельный модуль. У Т-Банка ГО РАЗНОЕ для покупки и для продажи (initial_margin_on_buy /
// initial_margin_on_sell) и меняется со временем (у Роснефти на 12.10.2026: лонг 7 439 ₽, шорт
// 9 455 ₽; у большинства контрактов разница около 3%). Биржа (MOEX ISS) отдаёт одно число без
// деления на стороны. Поэтому объём и загрузку капитала нужно считать по ГО СТОРОНЫ сделки, а
// одно «среднее» число — только запасной вариант.
//
// Модуль чистый и без зависимостей: его подгружают роботы (GitHub Actions) и тесты.

const money = (v) => (v ? Number(v.units || 0) + Number(v.nano || 0) / 1e9 : 0);

/**
 * @param {object} instrument - поле `instrument` из ответа InstrumentsService/FutureBy
 * @returns {{initialMarginBuy:number, initialMarginSell:number, dlongClient:number|null,
 *            dshortClient:number|null, shortEnabled:boolean|null, buyAvailable:boolean|null,
 *            sellAvailable:boolean|null}|null} — null, если брокер не прислал ни того, ни другого ГО
 */
export function parseBrokerFutureMargin(instrument) {
  if (!instrument) return null;
  const buy = money(instrument.initialMarginOnBuy);
  const sell = money(instrument.initialMarginOnSell);
  if (!(buy > 0) && !(sell > 0)) return null;
  return {
    // Если брокер прислал только одну сторону — вторую заполняем ею же (лучше, чем «ГО нет»).
    initialMarginBuy: buy > 0 ? buy : sell,
    initialMarginSell: sell > 0 ? sell : buy,
    dlongClient: money(instrument.dlongClient) || null,
    dshortClient: money(instrument.dshortClient) || null,
    shortEnabled: instrument.shortEnabledFlag ?? null,
    buyAvailable: instrument.buyAvailableFlag ?? null,
    sellAvailable: instrument.sellAvailableFlag ?? null,
  };
}

export function parseBrokerFutureSpec(instrument) {
  if (!instrument) return null;
  const margin = (value) => !value?.currency || value.currency.toLowerCase() === 'rub' ? money(value) : 0;
  return {
    initialMarginBuy: margin(instrument.initialMarginOnBuy),
    initialMarginSell: margin(instrument.initialMarginOnSell),
    minStep: money(instrument.minPriceIncrement),
    minStepAmount: margin(instrument.minPriceIncrementAmount),
    lot: Number(instrument.lot) || 0,
  };
}

const service = 'InstrumentsService/';
const tickerMatches = (instrument, ticker) => instrument?.ticker?.toUpperCase() === ticker;
const valueIsPositive = (value) => Number.isFinite(money(value)) && money(value) > 0;

export async function findExactFuture(request, ticker) {
  const code = String(ticker || '').trim().toUpperCase();
  if (!code) return null;
  try {
    const { instrument } = await request(service + 'FutureBy', {
      idType: 'INSTRUMENT_ID_TYPE_TICKER', classCode: 'SPBFUT', id: code,
    });
    if (tickerMatches(instrument, code)) return instrument;
  } catch { /* У части контрактов прямой поиск по классу недоступен. */ }
  const result = await request(service + 'FindInstrument', {
    query: code, instrumentKind: 'INSTRUMENT_TYPE_FUTURES',
  });
  const exact = result?.instruments?.find((item) => tickerMatches(item, code) && (item.uid || item.figi));
  if (!exact) return null;
  const { instrument } = await request(service + 'FutureBy', {
    idType: exact.uid ? 'INSTRUMENT_ID_TYPE_UID' : 'INSTRUMENT_ID_TYPE_FIGI', id: exact.uid || exact.figi,
  });
  return tickerMatches(instrument, code) ? instrument : null;
}

export async function completeFutureMargin(request, instrument) {
  const id = instrument?.uid || instrument?.figi;
  if (!id) return instrument;
  const spec = parseBrokerFutureSpec(instrument);
  if (spec.minStep > 0 && spec.minStepAmount > 0 && spec.initialMarginBuy > 0 && spec.initialMarginSell > 0) return instrument;
  try {
    const margin = await request(service + 'GetFuturesMargin', { instrumentId: id });
    const extra = parseBrokerFutureSpec(margin);
    if (!extra) return instrument;
    const updated = { ...instrument };
    if (extra.initialMarginBuy > 0) updated.initialMarginOnBuy = margin.initialMarginOnBuy;
    if (extra.initialMarginSell > 0) updated.initialMarginOnSell = margin.initialMarginOnSell;
    if (extra.minStep > 0 && extra.minStepAmount > 0) {
      updated.minPriceIncrement = margin.minPriceIncrement;
      updated.minPriceIncrementAmount = margin.minPriceIncrementAmount;
    } else if (extra.minStepAmount > 0 && spec.minStep > 0 && !valueIsPositive(instrument.minPriceIncrementAmount)) {
      updated.minPriceIncrementAmount = margin.minPriceIncrementAmount;
    }
    return updated;
  } catch {
    return instrument;
  }
}

/** Плечо контракта по ГО стороны: стоимость контракта в рублях / ГО. 0, если считать не из чего. */
export function futuresLeverage(contractValueRub, marginRub) {
  const v = Number(contractValueRub);
  const m = Number(marginRub);
  return v > 0 && m > 0 ? v / m : 0;
}
