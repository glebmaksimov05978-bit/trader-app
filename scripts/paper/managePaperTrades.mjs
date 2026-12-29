// scripts/paper/managePaperTrades.mjs
//
// Робот бумажных сделок, шаг 3: ведёт уже ОТКРЫТЫЕ бумажные сделки и закрывает их сам —
// по стопу/цели, если они есть, или следящим выходом, если стратегия сознательно
// торгует без стопа. Открытие новых бумажных сделок — scripts/paper/runPaperTrades.mjs,
// это отдельный робот.
//
// Главное правило то же, что и у открытия: считается ТЕМИ ЖЕ функциями, что и бэктест —
// computeLiveState в режиме 'shadow'. У бумажной сделки нет трейдера, который мог бы
// вмешаться, поэтому режим 'shadow' (движок исполняет КАЖДЫЙ свой сигнал сам) — это не
// гипотеза для сравнения, как в Сопровождении у настоящей сделки, а буквально то, что с
// бумажной сделкой происходит: решения принимает только движок.
//
// P&L считается той же функцией, что и в Журнале/Сопровождении — computeClosePnl из
// tradeClose.js, а не второй копией формулы. Сам tradeClose.js тянет ещё updateTrade
// (браузерный Firestore) и computeTradePostmortem (разбор сделки, работает с
// браузерными источниками свечей) — оба тут не нужны и заменены пустыми заглушками,
// как tinkoff.js в остальных роботах; сама формула P&L при этом ни разу не копируется.
//
// Флаги: --dry — посчитать и показать, но в базу ничего не писать.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import admin from 'firebase-admin';
import { legacyOwner, paperAccounts, personalFeed, issue, assertFresh } from '../lib/robotAccounts.mjs';
import { failWith } from '../lib/quota.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traderpro-paper-manage-'));
function esmify(src, extra = []) {
  let t = fs.readFileSync(src, 'utf8');
  t = t.replace(/from\s+(['"])(\.\.?\/[^'"]+?)\1/g, (m, q, s) => (/\.[a-z]+$/i.test(s) ? m : `from ${q}${s}.js${q}`));
  for (const [a, b] of extra) t = t.split(a).join(b);
  const out = path.join(tmp, path.basename(src));
  fs.writeFileSync(out, t, 'utf8');
  return pathToFileURL(out).href;
}
esmify(path.join(repoRoot, 'src/services/tinkoff.js'));
// Заглушки для двух браузерных зависимостей tradeClose.js — сама формула P&L
// (computeClosePnl) их не вызывает, но ES-модуль обязан разрешить все свои import
// в момент загрузки, даже неиспользуемые в конкретном вызове.
fs.writeFileSync(path.join(tmp, 'trades.js'), `
export async function updateTrade() {}
export function resolveOpenedAt(t) {
  if (t.openedAt) return t.openedAt.seconds ? new Date(t.openedAt.seconds * 1000) : new Date(t.openedAt);
  if (t.date) return new Date(t.date);
  return null;
}
`);
fs.writeFileSync(path.join(tmp, 'tradePostmortem.js'), 'export async function computeTradePostmortem() { return null; }\n');
const analyticsUrls = {};
for (const f of ['indicators', 'candlestickPatterns', 'patterns', 'marketContext', 'strategy', 'exitRules', 'commission']) {
  analyticsUrls[f] = esmify(path.join(repoRoot, `src/services/analytics/${f}.js`));
}
esmify(path.join(repoRoot, 'src/utils/calculator.js'));
// engine.js не импортируется отсюда напрямую — его на диск кладёт сам esmify(), а
// использует его livePosition.js (следующая строка) своим относительным импортом.
esmify(path.join(repoRoot, 'src/services/backtest/engine.js'), [
  ["from '../analytics/", "from './"], ["from '../../utils/calculator.js'", "from './calculator.js'"],
]);
const liveUrl = esmify(path.join(repoRoot, 'src/services/backtest/livePosition.js'), [["from './engine'", "from './engine.js'"]]);
const candlesUrl = esmify(path.join(repoRoot, 'src/services/marketData/candles.js'), [["from '../tinkoff.js'", "from './tinkoff.js'"]]);
const rollUrl = esmify(path.join(repoRoot, 'src/services/marketData/futuresRoll.js'));
// Осторожно: общий шаг esmify() выше уже сам дописывает ".js" к путям без расширения —
// заменять нужно ПОСЛЕ этого дописывания, иначе строка для поиска не совпадёт ни с чем.
esmify(path.join(repoRoot, 'src/services/contractMath.js')); // формула рублей за пункт — её импортирует tradeClose.js
const closeUrl = esmify(path.join(repoRoot, 'src/services/tradeClose.js'), [
  ["from './trades.js'", "from './trades.js'"], ["from './tradePostmortem.js'", "from './tradePostmortem.js'"],
  ["from './analytics/strategy.js'", "from './strategy.js'"], ["from './analytics/commission.js'", "from './commission.js'"],
]);

const { computeLiveState } = await import(liveUrl);
const { fetchDailyCandles, TIMEFRAMES, DEFAULT_TIMEFRAME } = await import(candlesUrl);
const { expiryOfContract } = await import(rollUrl);
// alerts.js намеренно без единой зависимости (см. его шапку) — подтягивается без заглушек.
const alertsUrl = esmify(path.join(repoRoot, 'src/services/alerts.js'));
const { computeClosePnl } = await import(closeUrl);
// Ход цены за время сделки — записывается в закрытую сделку, чтобы сравнивать стратегии по доле забранного хода.
const excUrl = esmify(path.join(repoRoot, 'src/services/analytics/excursion.js'));
const { excursionPct } = await import(excUrl);
const { formatPaperForTelegram, paperTelegramAllowed, paperRepeatKeyboard } = await import(alertsUrl);
const { commissionRateFor, DEFAULT_TARIFF } = await import(analyticsUrls.commission);

const DRY = process.argv.includes('--dry');

function initFirebase() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('Нет FIREBASE_SERVICE_ACCOUNT');
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
  const db = admin.firestore();
  // Firestore Admin ОТВЕРГАЕТ поля со значением undefined целиком («Cannot use "undefined" as a
  // Firestore value»). Робот бумажных сделок собирает документ с полями вида `x || undefined`,
  // поэтому запись открытия падала у КАЖДОГО сигнала — тихо, шаг помечен continue-on-error, а в
  // сухом прогоне и тестах записи нет вовсе (найдено 2026-10-07: ни одной бумажной сделки за всё
  // время работы). Настройка ниже просто выбрасывает такие поля при записи.
  db.settings({ ignoreUndefinedProperties: true });
  return db;
}

// Тихая отправка: к этому моменту изменение по сделке уже записано в базу, и потеря
// сообщения не должна ломать работу робота. Кнопок нет сознательно — бумажную сделку
// целиком ведёт робот, решения человека там нет (см. formatPaperForTelegram).
async function notifyPaper(text, keyboard = null) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  try {
    const res = await fetch(`${process.env.TELEGRAM_API_BASE || 'https://api.telegram.org'}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true,
        ...(keyboard ? { reply_markup: keyboard } : {}),
      }),
    });
    const data = await res.json();
    if (!data.ok) console.error(`Telegram: ${data.description || res.status}`);
  } catch (e) {
    console.error(`Telegram: ${e.message}`);
  }
}

// Индекс бара, ближайшего к дате и не позже неё — тот же приём, что в Cockpit.js и
// runAlerts.mjs при восстановлении картины «на момент входа».
function indexAtOrBefore(candles, date) {
  const target = new Date(date).getTime();
  let found = -1;
  for (let i = 0; i < candles.length; i++) {
    if (new Date(candles[i].date).getTime() <= target) found = i; else break;
  }
  return found;
}

function strategyForTrade(trade, profile) {
  if (trade.paperExitRules) return { id: trade.entryStrategyId, exitRules: trade.paperExitRules };
  const all = profile.strategies || [];
  if (trade.entryStrategyId) return all.find(s => s.id === trade.entryStrategyId) || null;
  return all.find(s => s.id === profile.activeStrategyId) || all[0] || profile.strategy || null;
}

/**
 * ЧИСТОЕ решение: что произошло с бумажной сделкой к текущему бару. Ни сети, ни базы —
 * на вход свечи и сделка, на выход патч и список событий. Вынесено отдельно, чтобы это
 * можно было прогнать на выдуманных свечах тестом: без такого разделения проверить
 * бухгалтерию частичных фиксаций и закрытия можно было бы только на живой базе.
 *
 * Идемпотентность держится на `paperFillsApplied`: режим 'shadow' каждый раз
 * переигрывает историю сделки с самого входа и заново выдаёт ВЕСЬ список срабатываний,
 * поэтому применяем только те, которых ещё не было в прошлый проход. Цены прошлых баров
 * не меняются, значит префикс списка от запуска к запуску один и тот же.
 *
 * @returns {{skipped: string} | {events: string[], patch: object}}
 */
export function planPaperUpdate({ trade, rules, candles, entryIndex, commRate }) {
  // Полное закрытие по стопу/цели приходит из state.exit, а он, в отличие от частичных
  // фиксаций, НЕ попадает в paperFillsApplied — счётчик считает только срабатывания из
  // state.fired. Значит повторный проход по уже закрытой сделке добавил бы вторую
  // закрывающую ступень и задвоил P&L. В бою до этого не доходит (главный цикл выбирает
  // только open/partial), но держаться на такой неявной защите нельзя — проверяем явно.
  if (trade.status === 'closed') return { skipped: 'уже закрыта' };

  const legacyPaperFills = !(trade.paperExitVersion >= 2);
  const wholeLotTargets = trade.paperExitVersion >= 3;
  const state = computeLiveState({
    candles, entryIndex,
    direction: trade.direction === 'short' ? 'short' : 'long',
    entryPrice: parseFloat(trade.entryPrice),
    rules,
    // У бумажной сделки нет трейдера, который мог бы вмешаться: решения принимает только
    // движок, поэтому 'shadow' — это не гипотеза для сравнения, как у настоящей сделки в
    // «Сопровождении», а буквально то, что с ней происходит.
    stopPrice: trade.stopLoss != null ? parseFloat(trade.stopLoss) : null,
    takePrice: trade.takeProfit != null ? parseFloat(trade.takeProfit) : null,
    mode: 'shadow',
    legacyPaperFills,
    atr: legacyPaperFills ? null : trade.entryIndicators?.atr14 ?? null,
    entryRsi14: legacyPaperFills ? null : trade.entryIndicators?.rsi14 ?? null,
  });

  const originalVolume = parseFloat(trade.volume) || 1;
  const alreadyApplied = trade.paperFillsApplied || 0;
  const newFires = (state.fired || []).slice(alreadyApplied);

  const legs = Array.isArray(trade.legs) ? [...trade.legs] : [];
  let pnlAdd = 0, commissionAdd = 0;
  const events = [];

  let targetFraction = wholeLotTargets
    ? (state.fired || []).slice(0, alreadyApplied).reduce((sum, fire) => sum + fire.fraction, 0)
    : 0;
  for (const fire of newFires) {
    const closed = legs.filter(l => l.type === 'close').reduce((n,l) => n + Number(l.quantity), 0);
    const left = originalVolume - closed;
    if (left <= 0) break;
    let qty;
    if (wholeLotTargets) {
      targetFraction += fire.fraction;
      if (state.exit && fire.index === state.exit.index) continue;
      // Округляем общую цель, сохраняя один лот для полного выхода.
      const target = Math.min(originalVolume - 1, Math.round(targetFraction * originalVolume));
      qty = target - closed;
      if (qty <= 0) continue;
    } else {
      qty = Math.min(left, Math.max(1, Math.round(fire.fraction * originalVolume)));
    }
    const result = computeClosePnl({ trade, exitPrice: fire.price, qty, commRate });
    if (!result) return { skipped: 'не удалось посчитать частичное закрытие' };
    pnlAdd += result.pnl;
    commissionAdd += result.commission;
    legs.push({
      type: 'close', side: trade.direction === 'long' ? 'sell' : 'buy',
      price: fire.price, quantity: qty, commission: result.commission,
      timestampUtc: new Date(fire.date).toISOString(), dealNumber: null, source: 'paper',
    });
    events.push(`зафиксировал ${qty} по ${fire.price} (${fire.reason})`);
  }

  const closedSoFar = legs.filter((l) => l.type === 'close').reduce((s, l) => s + (l.quantity || 0), 0);
  const remainingAfterFires = Math.max(0, originalVolume - closedSoFar);

  let patch = null;
  if (remainingAfterFires === 0 && events.length) {
    const last = legs[legs.length - 1];
    patch = { status: 'closed', remainingVolume: 0, closeDate: last.timestampUtc, closedAt: last.timestampUtc, exitPrice: last.price };
  } else if (state.exit && remainingAfterFires > 0) {
    // У объекта выхода есть index и цена, но НЕТ даты: движок собирает его как
    // `{ index: i, ...intrabar }`, а checkIntrabarExit/updateTrailAndCheckExit возвращают
    // только { price, reason }. (У частичных фиксаций из state.fired дата есть — там её
    // кладут явно.) Читать state.exit.date означало получить undefined и уронить робота
    // на первой же закрытой сделке — поймано тестом. Берём дату из свечи по индексу.
    const exitDate = candles[state.exit.index]?.date ?? candles[candles.length - 1].date;
    const exitAt = new Date(exitDate).toISOString();
    const qty = remainingAfterFires;
    const result = computeClosePnl({ trade, exitPrice: state.exit.price, qty, commRate });
    if (!result) return { skipped: 'не удалось посчитать полное закрытие' };
    pnlAdd += result.pnl;
    commissionAdd += result.commission;
    legs.push({
      type: 'close', side: trade.direction === 'long' ? 'sell' : 'buy',
      price: state.exit.price, quantity: qty, commission: result.commission,
      timestampUtc: exitAt, dealNumber: null, source: 'paper',
    });
    events.push(`закрыл остаток ${qty} по ${state.exit.price} (${state.exit.reason})`);
    // Максимальный ход в свою и в чужую сторону за время сделки: нужен отчёту, чтобы отвечать
    // «какую часть хода стратегия забрала», а не только «сколько рублей получилось».
    const exc = excursionPct({
      candles, fromIndex: entryIndex, toIndex: state.exit.index,
      direction: trade.direction === 'short' ? 'short' : 'long', entryPrice: parseFloat(trade.entryPrice),
    });
    patch = {
      status: 'closed',
      remainingVolume: 0,
      closeDate: exitAt,
      closedAt: exitAt,
      exitPrice: state.exit.price,
      ...(exc ? { maxFavorablePct: exc.maxFavorablePct, maxAdversePct: exc.maxAdversePct } : {}),
    };
  } else if (remainingAfterFires < originalVolume) {
    patch = { status: 'partial', remainingVolume: remainingAfterFires };
  }

  if (!events.length) return { skipped: 'без изменений' };

  return {
    events,
    patch: {
      ...(patch || {}),
      legs,
      pnl: Math.round(((trade.pnl ?? 0) + pnlAdd) * 100) / 100,
      commission: Math.round(((trade.commission ?? 0) + commissionAdd) * 100) / 100,
      paperFillsApplied: alreadyApplied + newFires.length,
    },
  };
}

/**
 * ЧИСТОЕ решение: контракт истёк, а бумажная сделка по нему ещё открыта — закрываем остаток
 * по цене последнего бара. Иначе после экспирации свечи по контракту прекращаются, «новых
 * баров ещё нет» вечно, и сделка висит открытой, показывая цену месячной давности.
 * Закрытие помечено причиной «экспирация», чтобы в статистике его было видно отдельно.
 */
export function planExpiryClose({ trade, lastBar, commRate }) {
  if (trade.status === 'closed') return { skipped: 'уже закрыта' };
  const originalVolume = parseFloat(trade.volume) || 1;
  const legs = Array.isArray(trade.legs) ? [...trade.legs] : [];
  const closedSoFar = legs.filter((l) => l.type === 'close').reduce((s, l) => s + (l.quantity || 0), 0);
  const qty = Math.max(0, originalVolume - closedSoFar);
  const exitAt = new Date(lastBar.date).toISOString();
  let pnlAdd = 0, commissionAdd = 0;
  if (qty > 0) {
    const result = computeClosePnl({ trade, exitPrice: lastBar.close, qty, commRate });
    if (!result) return { skipped: 'не удалось посчитать результат' };
    pnlAdd = result.pnl; commissionAdd = result.commission;
    legs.push({
      type: 'close', side: trade.direction === 'long' ? 'sell' : 'buy',
      price: lastBar.close, quantity: qty, commission: result.commission,
      timestampUtc: exitAt, dealNumber: null, source: 'paper',
    });
  }
  return {
    events: [`контракт истёк — закрыл остаток ${qty} по ${lastBar.close} (экспирация)`],
    patch: {
      status: 'closed', remainingVolume: 0, closeDate: exitAt, closedAt: exitAt,
      exitPrice: lastBar.close, exitReason: 'expiry',
      legs, pnl: Math.round(((trade.pnl ?? 0) + pnlAdd) * 100) / 100, commission: Math.round(((trade.commission ?? 0) + commissionAdd) * 100) / 100,
    },
  };
}

// Обвязка вокруг чистого решения выше: сходить за свечами, применить результат к базе.
async function manageTrade({ db, uid, profile, trade }) {
  const strategy = strategyForTrade(trade, profile);
  if (!strategy) throw Error('Стратегия сделки недоступна');

  const tfKey = trade.entryTimeframe || DEFAULT_TIMEFRAME;
  const tf = TIMEFRAMES[tfKey] || TIMEFRAMES[DEFAULT_TIMEFRAME];
  const candles = await fetchDailyCandles({
    ticker: trade.ticker, instrumentType: trade.instrumentType || 'stock',
    toDate: new Date(), timeframe: tfKey, tinkoffToken: personalFeed(profile, tfKey), includeCurrent: true,
    lookbackDays: Math.max(tf.lookbackDays, Math.ceil((Date.now() - Date.parse(trade.openedAt)) / 86400000) + 10),
  });
  if (!candles?.length) throw Error('нет свечей');

  // Фьючерс, которого уже нет в списке действующих и по которому свечи прекратились, истёк:
  // сделку нужно закрыть, а не ждать бар, который не появится. Сбой списка биржи — не повод
  // закрывать (expiry остаётся undefined), поэтому ловим исключение и идём дальше.
  const lastBar = candles[candles.length - 1];
  const entryIndex = indexAtOrBefore(candles, trade.openedAt);
  if (entryIndex < 0) throw Error('нет свечей входа');
  const commRate = trade.commissionRate
    ?? commissionRateFor(profile.brokerTariff || DEFAULT_TARIFF, trade.instrumentType || 'stock').rate;
  const plan = planPaperUpdate({
    trade, rules: strategy.exitRules || {}, candles, entryIndex, commRate,
  });
  // Сначала исполняются все пропущенные выходы, затем экспирация остатка.
  if (plan.patch?.status !== 'closed' && (trade.instrumentType || 'stock') === 'future' && Date.now() - new Date(lastBar.date).getTime() > 36 * 3600 * 1000) {
    const expiry = await expiryOfContract(trade.ticker);
    if (expiry === null) {
      const commRateX = trade.commissionRate
        ?? commissionRateFor(profile.brokerTariff || DEFAULT_TARIFF, 'future').rate;
      const expPlan = planExpiryClose({ trade: { ...trade, ...plan.patch }, lastBar, commRate: commRateX });
      if (plan.patch && expPlan.patch) expPlan.patch = { ...plan.patch, ...expPlan.patch };
      if (expPlan.skipped) return expPlan;
      if (DRY) return { ...expPlan, dry: true };
      await db.collection('paperTrades').doc(trade.id).update({
        ...expPlan.patch, updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { lastUpdateTime: trade.revision });
      if (uid === legacyOwner() && paperTelegramAllowed(profile.alertPrefs, trade.entryStrategyId, profile.strategies)) {
        await notifyPaper(formatPaperForTelegram({
          title: `${trade.ticker} ${trade.direction === 'short' ? 'шорт' : 'лонг'} — закрыта по экспирации`,
          lines: [...expPlan.events, `Итог по сделке: ${expPlan.patch.pnl} ₽.`],
          trade,
        }));
      }
      return expPlan;
    }
  }

  if (plan.skipped) return plan;

  if (DRY) return { ...plan, dry: true };
  await db.collection('paperTrades').doc(trade.id).update({
    ...plan.patch,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { lastUpdateTime: trade.revision });
  if (uid === legacyOwner() && paperTelegramAllowed(profile.alertPrefs, trade.entryStrategyId, profile.strategies)) {
    const closed = plan.patch.status === 'closed';
    const left = plan.patch.remainingVolume ?? trade.remainingVolume;
    await notifyPaper(formatPaperForTelegram({
      title: `${trade.ticker} ${trade.direction === 'short' ? 'шорт' : 'лонг'} — ${closed ? 'закрыта' : 'частичная фиксация'}`,
      lines: [
        ...plan.events,
        closed
          ? `Итог по сделке: ${plan.patch.pnl} ₽.`
          : `В рынке осталось ${left}, накоплено ${plan.patch.pnl} ₽.`,
      ],
      trade,
    }));
  }
  return plan;
}

async function main() {
  const stats = { open: 0, updated: 0, errors: 0 };
  const db = initFirebase();
  const uids = await paperAccounts(db);

  for (const uid of uids) {
    try {
    const profile = (await db.collection('users').doc(uid).get()).data();
    if (!profile || profile.paperAutomation === false) continue;
    const snap = await db.collection('paperTrades')
      .where('uid', '==', uid)
      .where('status', 'in', ['open', 'partial'])
      .get();
    console.log(`[${uid}] бумажных в работе: ${snap.size}`);

    stats.open += snap.size;
    for (const doc of snap.docs) {
      const trade = { ...doc.data(), id: doc.id, revision: doc.updateTime };
      try {
        const res = await manageTrade({ db, uid, profile, trade });
        if (res.events?.length) {
          stats.updated++;
          console.log(`[${uid}] ${trade.ticker}: ${res.events.join('; ')}${res.dry ? ' [сухой прогон]' : ''}`);
        } else {
          console.log(`[${uid}] ${trade.ticker}: ${res.skipped}`);
        }
      } catch (e) {
        process.exitCode = 1;
        stats.errors++;
        console.error('Ошибка сопровождения', issue(e));
      }
    }
    } catch { stats.errors++; process.exitCode = 1; console.error('Ошибка чтения данных одного кабинета'); }
  }
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    '### Сопровождение' + (DRY ? ' (без записи)' : '') + '\n' +
    'Открытых ' + stats.open + ' · изменений ' + stats.updated + ' · ошибок ' + stats.errors + '\n');
}

export { strategyForTrade, commissionRateFor, DEFAULT_TARIFF, expiryOfContract };

// main() запускается только когда файл вызвали напрямую. Без этой проверки тест, который
// импортирует planPaperUpdate, немедленно поднимал бы Firebase и падал на отсутствии ключа.
const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) main().catch((e) => failWith(e, 1));
