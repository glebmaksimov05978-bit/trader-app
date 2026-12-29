// Проверка доступности публичных данных. Нет заявок, базы, токенов и уведомлений.
// Node 22.15+ или 24. На Windows с доверенной системной цепочкой используйте --use-system-ca.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const base = 'https://iss.moex.com/iss/engines/';
const date = ms => new Date(ms).toISOString().slice(0, 10);

export async function inspectMarket({ request = fetch, now = Date.now(), timeoutMs = 20_000 } = {}) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('Проверка TLS отключена. Результату нельзя доверять.');
  const period = '?from=' + date(now - 14 * 86400000) + '&till=' + date(now);
  const checks = [
    ['stockD1', 'stock/markets/shares/securities/SBER/candles.json' + period + '&interval=24&iss.meta=off&start=0', 'candles', 'close'],
    ['stockH1', 'stock/markets/shares/securities/SBER/candles.json' + period + '&interval=60&iss.meta=off&start=0', 'candles', 'close'],
    ['forts', 'futures/markets/forts/securities.json?iss.meta=off&iss.only=securities,marketdata', 'securities', 'SECID']
  ];
  const results = await Promise.all(checks.map(async ([name, path, key, required]) => {
    const start = Date.now();
    const item = {name, ok:false};
    try {
      const response = await request(base + path, {signal: AbortSignal.timeout(timeoutMs), redirect:'error'});
      item.http = response.status;
      if (!response.ok) item.error = 'HTTP_' + response.status;
      else {
        const part = (await response.json())?.[key];
        const rows = part?.data;
        const col = part?.columns?.indexOf(required) ?? -1;
        if (!Array.isArray(rows) || !rows.length || col < 0 || !rows.every(r => Array.isArray(r) && r[col] != null)) {
          item.error = 'MISSING_SERIES';
        } else {
          item.rows = rows.length;
          if (key === 'candles') {
            const begin = part.columns.indexOf('begin');
            const stamp = begin >= 0 ? rows.at(-1)[begin] : '';
            const day = String(stamp).slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || day > date(now + 86400000) || day < date(now - 5 * 86400000)) item.error = 'CHECK_TRADING_CALENDAR';
            else item.latestDay = day;
          }
          item.ok = !item.error;
        }
      }
    } catch (e) {
      const code = e?.name === 'TimeoutError' ? e.name : e?.cause?.code || e?.name;
      item.error = /^[a-zA-Z0-9_]{1,60}$/.test(code || '') ? code : 'NETWORK';
    }
    item.ms = Date.now() - start;
    return item;
  }));
  return {ok:results.every(x => x.ok), checkedAt:new Date(now).toISOString(), node:process.version, results};
}

export async function handler() {
  const result = await inspectMarket();
  return {statusCode: result.ok ? 200 : 503, headers:{'Content-Type':'application/json'}, body:JSON.stringify(result)};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = await inspectMarket();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
