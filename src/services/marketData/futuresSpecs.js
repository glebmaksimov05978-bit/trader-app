// src/services/marketData/futuresSpecs.js
//
// Resolves a futures contract's tick size and ruble value of that tick (needed to turn
// a price-point P&L into rubles) when Tinkoff's API doesn't have it — typically because
// the contract isn't API-tradeable (e.g. mini contracts like MXI don't return
// minPriceIncrementAmount even though the instrument itself resolves fine).
//
// MOEX ISS only publishes MINSTEP/STEPPRICE for currently-listed (non-expired)
// contracts, so an expired ticker like "MMU5" can't be looked up directly. But tick
// size/value is a property of the contract *type* (its ASSETCODE, e.g. "MXI"), not of
// a specific expiry — MOEX doesn't change it between series of the same product. So we
// resolve the ticker's ASSETCODE via the free securities lookup (works for expired
// tickers too), then read the spec off any currently-active contract sharing that
// ASSETCODE.
const ISS_BASE = 'https://iss.moex.com/iss';

async function resolveAssetCode(ticker) {
  const resp = await fetch(`${ISS_BASE}/securities/${encodeURIComponent(ticker)}.json?iss.meta=off`);
  if (!resp.ok) return null;
  const json = await resp.json();
  const cols = json.description?.columns || [];
  const rows = json.description?.data || [];
  const nameIdx = cols.indexOf('name');
  const valueIdx = cols.indexOf('value');
  const row = rows.find((r) => r[nameIdx] === 'ASSETCODE');
  return row ? row[valueIdx] : null;
}

async function specFromActiveContract(assetCode) {
  const resp = await fetch(
    `${ISS_BASE}/engines/futures/markets/forts/securities.json?iss.meta=off`
    + `&securities.columns=SECID,ASSETCODE,MINSTEP,STEPPRICE`
  );
  if (!resp.ok) return null;
  const json = await resp.json();
  const cols = json.securities?.columns || [];
  const rows = json.securities?.data || [];
  const iAsset = cols.indexOf('ASSETCODE'), iStep = cols.indexOf('MINSTEP'), iStepPrice = cols.indexOf('STEPPRICE');
  const match = rows.find((r) => r[iAsset] === assetCode && r[iStep] && r[iStepPrice]);
  if (!match) return null;
  return { minPriceIncrement: match[iStep], minPriceIncrementAmount: match[iStepPrice] };
}

// Best-effort, free-of-charge fallback for when Tinkoff's API resolves the instrument
// but omits tick value (apiTradeAvailableFlag: false contracts, mostly mini futures).
// Returns null if the contract's type has no currently-active sibling to read specs
// from (e.g. a discontinued product) — caller should fall back to asking the user.
export async function resolveFuturesSpecFromMoex(ticker) {
  try {
    const assetCode = await resolveAssetCode(ticker);
    if (!assetCode) return null;
    return await specFromActiveContract(assetCode);
  } catch {
    return null;
  }
}

// Human-readable identity of an instrument (full name + expiry for futures) from the
// free MOEX securities lookup — works for stocks and futures, listed or expired. The
// Calculator's MOEX source uses it to show the same "what exactly am I trading" badge
// the Tinkoff source shows (real user report: MOEX mode felt blind without it).
export async function fetchMoexSecurityInfo(ticker) {
  try {
    const resp = await fetch(`${ISS_BASE}/securities/${encodeURIComponent(ticker)}.json?iss.meta=off`);
    if (!resp.ok) return null;
    const json = await resp.json();
    const cols = json.description?.columns || [];
    const rows = json.description?.data || [];
    if (!rows.length) return null;
    const nameIdx = cols.indexOf('name');
    const valueIdx = cols.indexOf('value');
    const get = (key) => rows.find((r) => r[nameIdx] === key)?.[valueIdx] ?? null;
    const type = get('TYPE');
    // Perpetual futures carry a formal far-future expiry (2100-01-01) — MOEX
    // publishes it openly on the exchange itself, so it's passed through as-is
    // rather than hidden; Calculator.js formats it without a timezone-shift bug.
    const expirationDate = get('LSTDELDATE') || get('LSTTRADE');
    return {
      ticker: get('SECID') || ticker,
      name: get('CONTRACTNAME') || get('NAME') || get('SHORTNAME') || ticker,
      shortName: get('SHORTNAME'),
      expirationDate,
      isShare: type ? !String(type).includes('futures') : null,
    };
  } catch {
    return null;
  }
}

// Lot size (shares per lot) for a stock — real user request for the Бэктест page's
// real-risk sizing mode: leaving specs at manual defaults (lot=1 for a stock that
// actually trades in lots of 10, say) silently mis-sizes every position, same class of
// "looks configured but isn't" trap as the futures ГО=0 case below. MOEX ISS publishes
// LOTSIZE directly on the shares securities endpoint.
export async function fetchStockLot(ticker) {
  try {
    const resp = await fetch(
      `${ISS_BASE}/engines/stock/markets/shares/securities/${encodeURIComponent(ticker)}.json?iss.meta=off`
      + `&securities.columns=SECID,LOTSIZE`
    );
    if (!resp.ok) return null;
    const json = await resp.json();
    const cols = json.securities?.columns || [];
    const row = json.securities?.data?.[0];
    if (!row) return null;
    const lot = row[cols.indexOf('LOTSIZE')];
    return lot > 0 ? lot : null;
  } catch {
    return null;
  }
}

const FORTS = ISS_BASE + '/engines/futures/markets/forts/securities';
const CARD_QUERY = '?iss.meta=off&iss.only=securities&securities.columns=SECID,MINSTEP,STEPPRICE,INITIALMARGIN,LOTVOLUME';
const positive = (value) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
let activeCards;

async function fetchContractCards(url) {
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!resp.ok) return null;
    const { securities } = await resp.json();
    return securities ?? null;
  } catch { return null; }
}

function selectContractCard(table, ticker) {
  const col = (name) => table?.columns?.indexOf(name) ?? -1;
  const rows = table?.data?.filter((row) => row[col('SECID')] === ticker) || [];
  if (!rows.length) return null;
  const step = rows.find((row) => positive(row[col('MINSTEP')]) && positive(row[col('STEPPRICE')]));
  const field = (name) => rows.map((row) => positive(row[col(name)])).find(Boolean) ?? null;
  return {
    minPriceIncrement: positive(step?.[col('MINSTEP')]),
    minPriceIncrementAmount: positive(step?.[col('STEPPRICE')]),
    initialMargin: field('INITIALMARGIN'),
    lot: field('LOTVOLUME'),
  };
}

// Both requests use the same SECID. A nearby expiry may have different margin and tick value.
export async function fetchActiveFutureCard(ticker) {
  const code = String(ticker || '').trim().toUpperCase();
  if (!code) return null;
  const direct = selectContractCard(await fetchContractCards(FORTS + '/' + encodeURIComponent(code) + '.json' + CARD_QUERY), code);
  if (direct?.minPriceIncrementAmount && direct?.initialMargin && direct?.lot) return direct;
  if (!activeCards || Date.now() >= activeCards.expiresAt) {
    activeCards = { expiresAt: Date.now() + 60000, request: fetchContractCards(FORTS + '.json' + CARD_QUERY) };
  }
  const listed = selectContractCard(await activeCards.request, code);
  if (!direct || !listed) return direct || listed;
  const tick = direct.minPriceIncrementAmount ? direct : listed;
  return {
    minPriceIncrement: tick.minPriceIncrement,
    minPriceIncrementAmount: tick.minPriceIncrementAmount,
    initialMargin: direct.initialMargin ?? listed.initialMargin,
    lot: direct.lot ?? listed.lot,
  };
}
