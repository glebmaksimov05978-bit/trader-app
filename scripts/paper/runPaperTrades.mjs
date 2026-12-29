// scripts/paper/runPaperTrades.mjs
//
// Робот бумажных сделок, шаг 2: обходит список радара и ОТКРЫВАЕТ виртуальные сделки,
// когда условия стратегии сошлись. Реальных денег не касается — заявку брокеру он
// физически отправить не может, торгового токена у него нет и не будет.
//
// Ведение и закрытие бумажных сделок — следующий шаг, здесь этого ещё нет.
//
// Почему рядом с runAlerts.mjs, а не внутри него: это разные вопросы к рынку. Тот следит
// за УЖЕ открытыми позициями трейдера, этот ищет НОВЫЕ входы по списку наблюдения. Общий
// у них только способ запуска, поэтому оба шага живут в одном workflow — так GitHub
// поднимает окружение один раз на оба, а не дважды.
//
// Главное правило: вход считается ПО ТЕМ ЖЕ функциям, что и бэктест (buildCtx,
// readinessPercent, computeStopPrice/computeTakePrice, calcTrade). Своя копия этой логики
// разъехалась бы с движком при первой же правке, и тогда бумажная статистика отвечала бы
// на другой вопрос, чем исследование, — а вся ценность фичи именно в сравнимости.
//
// Переменные окружения (Secrets репозитория):
//   FIREBASE_SERVICE_ACCOUNT - JSON сервисного аккаунта Firebase, одной строкой
//   ALERT_UIDS               - через запятую: uid пользователей, чей радар обходить
//
// Флаги: --dry — всё посчитать и показать, но в базу ничего не писать.
//        --force — не смотреть на расписание торгов (для проверки вне сессии).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import admin from 'firebase-admin';
import { legacyOwner, paperAccounts, personalFeed, issue, assertFresh } from '../lib/robotAccounts.mjs';
import { paperId } from '../lib/paperId.mjs';
import { failWith, isQuotaError } from '../lib/quota.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

// --- Загрузка исходников приложения в Node ---------------------------------------------
// В src/ лежит браузерный код: относительные импорты без расширений и импорт tinkoff.js,
// который здесь не нужен. Тот же приём, что в runAlerts.mjs: копируем во временную папку,
// дописываем расширения, подменяем ненужный модуль заглушкой.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traderpro-paper-'));
function esmify(src, extra = []) {
  let t = fs.readFileSync(src, 'utf8');
  t = t.replace(/from\s+(['"])(\.\.?\/[^'"]+?)\1/g, (m, q, s) => (/\.[a-z]+$/i.test(s) ? m : `from ${q}${s}.js${q}`));
  for (const [a, b] of extra) t = t.split(a).join(b);
  const out = path.join(tmp, path.basename(src));
  fs.writeFileSync(out, t, 'utf8');
  return pathToFileURL(out).href;
}
esmify(path.join(repoRoot, 'src/services/tinkoff.js'));
for (const f of ['indicators', 'candlestickPatterns', 'patterns', 'marketContext', 'strategy', 'exitRules', 'commission', 'portfolio']) {
  esmify(path.join(repoRoot, `src/services/analytics/${f}.js`));
}
esmify(path.join(repoRoot, 'src/utils/calculator.js'));
const engineUrl = esmify(path.join(repoRoot, 'src/services/backtest/engine.js'), [
  ["from '../analytics/", "from './"], ["from '../../utils/calculator.js'", "from './calculator.js'"],
]);
const candlesUrl = esmify(path.join(repoRoot, 'src/services/marketData/candles.js'), [["from '../tinkoff.js'", "from './tinkoff.js'"]]);
const scheduleUrl = esmify(path.join(repoRoot, 'src/services/marketData/tradingSchedule.js'));
const rollUrl = esmify(path.join(repoRoot, 'src/services/marketData/futuresRoll.js'));
const specsUrl = esmify(path.join(repoRoot, 'src/services/marketData/futuresSpecs.js'));
// alerts.js намеренно оставлен без единой зависимости (см. его шапку) — поэтому его можно
// подтянуть сюда без переписывания путей и заглушек.
const alertsUrl = esmify(path.join(repoRoot, 'src/services/alerts.js'));
const exitRulesUrl = pathToFileURL(path.join(tmp, 'exitRules.js')).href;
const calcUrl = pathToFileURL(path.join(tmp, 'calculator.js')).href;
const commissionUrl = pathToFileURL(path.join(tmp, 'commission.js')).href;
const portfolioUrl = pathToFileURL(path.join(tmp, 'portfolio.js')).href;

const { buildCtx, readinessPercent } = await import(engineUrl);
const { computeStopPrice, computeTakePrice, computeRiskStopPrice } = await import(exitRulesUrl);
const { calcTrade } = await import(calcUrl);
const { commissionRateFor, DEFAULT_TARIFF } = await import(commissionUrl);
const { computeBaskets, capitalForStrategy, getPortfolio } = await import(portfolioUrl);
const { fetchDailyCandles, TIMEFRAMES, DEFAULT_TIMEFRAME } = await import(candlesUrl);
const { shouldWatchNow, marketPhase, anyMarketOpen } = await import(scheduleUrl);
const { fetchActiveFutureCard, fetchStockLot } = await import(specsUrl);
const roll = await import(rollUrl);
const { entryGuard, DEFAULT_MIN_DAYS_TO_EXPIRY } = roll;
const { formatPaperForTelegram, paperTelegramAllowed, paperRepeatKeyboard, formatPaperSignalCard, paperDecisionKeyboard } = await import(alertsUrl);
// Для карточки сигнала: список условий стратегии, риск позиции в рублях, подпись «горизонт · таймфрейм».
const { evaluateStrategy } = await import(pathToFileURL(path.join(tmp, 'strategy.js')).href);
// Снимок входа: какие условия сошлись и значения индикаторов на сигнальной свече — пишется в саму сделку.
const { entrySnapshot } = await import(esmify(path.join(repoRoot, 'src/services/analytics/entrySnapshot.js')));
// Картинка графика к сообщению о входе: таймфрейм стратегии + следующий (scripts/telegram/signalPhoto.mjs).
const { sendSignalPhoto } = await import(pathToFileURL(path.join(repoRoot, 'scripts/telegram/signalPhoto.mjs')).href);
const { positionRisk } = await import(esmify(path.join(repoRoot, 'src/services/analytics/openRisk.js')));
// Паспорт стратегии (горизонт, рабочий таймфрейм, «на сопровождении», наблюдение) — без зависимостей.
const metaUrl = esmify(path.join(repoRoot, 'src/services/analytics/strategyMeta.js'));
// Свои линии трейдера с графика — для условия «цена у моей линии» (модуль без зависимостей).
const { userLevelsForChart } = await import(esmify(path.join(repoRoot, 'src/services/chartDrawings.js')));
const { paperStrategyIdsFor, timeframeFor, captionOf, strategiesForItem, strategyForItem } = await import(metaUrl);
// ГО из Т-Банка (отдельно на покупку и на продажу) — чистый разбор ответа брокера, без зависимостей.
const { completeFutureMargin, findExactFuture, parseBrokerFutureSpec, futuresLeverage } = await import(esmify(path.join(repoRoot, 'src/services/marketData/brokerMargin.js')));
const ordersUrl = pathToFileURL(path.join(repoRoot, 'workers/telegram-webhook/src/orders.js')).href;

const DRY = process.argv.includes('--dry');
const FORCE = process.argv.includes('--force') || process.env.FORCE_CHECK === 'true';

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

// Отправка в Telegram — намеренно «тихая». К моменту вызова бумажная сделка уже записана
// в базу, и сообщение это только уведомление: если токена нет или Telegram недоступен,
// робот должен продолжить работу, а не потерять сделку из-за недоставленного сообщения.
// Под сообщением «открыта» есть одна кнопка — «Повторить реально» (действие трейдера, а не
// решение по сигналу; бумажную сделку по-прежнему ведёт только робот), см. paperRepeatKeyboard.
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

// Стратегия конкретного тикера: своя, если задана при добавлении в радар, иначе активная
// стратегия профиля. Ровно та же логика, что в приложении (RadarLiveContext).

// Параметры контракта нужны, чтобы посчитать объём по риску. Без них у фьючерса убыток на
// контракт считается неверно — а фьючерсы здесь основной инструмент, так что молча
// подставлять единицы нельзя: помечаем такую сделку как посчитанную приблизительно.
// ГО фьючерса у Т-Банка через российского посредника (RELAY_URL/RELAY_KEY, только чтение FutureBy).
// У брокера оно разное для покупки и продажи и меняется — именно его потребует брокер при реальной
// заявке, поэтому объём считаем по нему. Нет посредника или он не ответил — null, робот работает как раньше.
const brokerMarginCache = new Map();
async function brokerFutureMargin(ticker) {
  if (!process.env.RELAY_URL || !process.env.RELAY_KEY) return null;
  if (brokerMarginCache.has(ticker)) return brokerMarginCache.get(ticker);
  let res = null;
  try {
    const { tinkoff } = await import(ordersUrl);
    const env = { RELAY_URL: process.env.RELAY_URL, RELAY_URL_BACKUP: process.env.RELAY_URL_BACKUP, RELAY_KEY: process.env.RELAY_KEY };
    const request = (method, body) => tinkoff(env, method, body);
    const instrument = await findExactFuture(request, ticker);
    res = parseBrokerFutureSpec(await completeFutureMargin(request, instrument));
  } catch (e) {
    console.error(`ГО из Т-Банка по ${ticker} не получено: ${e.message}`);
  }
  brokerMarginCache.set(ticker, res);
  return res;
}

async function loadSpecs(ticker, instrumentType, allowRelay = false) {
  if (instrumentType === 'future') {
    const [card, broker] = await Promise.all([
      fetchActiveFutureCard(ticker),
      allowRelay ? brokerFutureMargin(ticker) : null,
    ]);
    if (!card) {
      return {
        lot: broker?.lot || 1, minStep: broker?.minStep || 0,
        minStepAmount: broker?.minStepAmount || 0, initialMargin: 0, approx: !broker?.lot,
        initialMarginBuy: broker?.initialMarginBuy || 0, initialMarginSell: broker?.initialMarginSell || 0,
        marginSource: broker ? 'tbank' : 'none',
      };
    }
    const hasBrokerStep = broker?.minStep > 0 && broker?.minStepAmount > 0;
    return {
      lot: broker?.lot || card.lot || 1,
      minStep: hasBrokerStep ? broker.minStep : card.minPriceIncrement,
      minStepAmount: hasBrokerStep ? broker.minStepAmount : card.minPriceIncrementAmount,
      // Биржевое ГО — одно число на обе стороны (запасной вариант, если брокер не ответил).
      initialMargin: card.initialMargin || 0,
      initialMarginBuy: broker?.initialMarginBuy || 0,
      initialMarginSell: broker?.initialMarginSell || 0,
      marginSource: broker ? 'tbank' : (card.initialMargin ? 'moex' : 'none'),
      approx: false,
    };
  }
  const lot = await fetchStockLot(ticker);
  return { lot: lot || 1, minStep: 1, minStepAmount: 0, initialMargin: 0, approx: lot == null };
}

// Какими стратегиями проверять запись радара — решает чистая функция strategiesForItem (strategyMeta.js, с тестом):
// у записи, привязанной к стратегии на сопровождении, — только своя; без привязки — все на сопровождении или одна обычная.
const strategiesFor = (item, profile) => strategiesForItem(item, profile);
const strategyFor = (item, profile) => strategyForItem(item, profile);

// Одни и те же свечи нужны нескольким стратегиям (тикер + таймфрейм совпадают): грузим один раз за проход.
// Без этого две стратегии на сопровождении удваивали время робота, и задание упиралось в лимит времени.
const candleCache = new Map();
function cachedCandles(args) {
  const key = `${args.ticker}|${args.instrumentType}|${args.timeframe}|${args.lookbackDays}`;
  if (!candleCache.has(key)) candleCache.set(key, fetchDailyCandles(args).catch((e) => { candleCache.delete(key); throw e; }));
  return candleCache.get(key);
}

async function checkItem({ db, uid, profile, item, openTickers, getAllTrades, strategy: strategyOverride, multi = false, replay = null }) {
  const strategy = strategyOverride || strategyFor(item, profile);
  // Ключ «уже открыта»: в одностратегийном режиме — тикер, в многостратегийном — тикер+стратегия.
  const dedupeKey = (t) => (multi ? `${t}|${strategy?.id || ''}` : t);
  if (!strategy?.conditions?.length) return { skipped: 'у стратегии нет условий' };

  const instrumentType = item.instrumentType || 'stock';
  if (!replay && !FORCE && !shouldWatchNow(instrumentType, profile.alertPrefs)) {
    return { skipped: marketPhase(instrumentType).label };
  }
  // Не больше одной открытой бумажной на тикер — иначе за месяц накопится свалка из
  // повторных входов по одному и тому же сигналу.
  if (openTickers.has(dedupeKey(item.ticker.toUpperCase()))) return { skipped: 'бумажная сделка уже открыта' };

  // Фьючерсы с датой экспирации: в радаре может лежать «корень» (BR — нефть), тогда торгуем
  // ближайшим контрактом с запасом; конкретный контракт у самого конца не открываем вовсе
  // (за несколько дней до экспирации ликвидность уходит и цены ведут себя иначе).
  // Анализ при этом идёт по склеенной истории (candles.js + futuresRoll.js), а сама сделка
  // пишется по конкретному контракту.
  let tradeTicker = item.ticker.toUpperCase();
  let rootTicker = null;
  if (instrumentType === 'future') {
    const minDays = Number(profile.alertPrefs?.futuresMinDaysToExpiry) || DEFAULT_MIN_DAYS_TO_EXPIRY;
    const guard = replay?.guard || await entryGuard(item.ticker, 'future', new Date(), minDays);
    if (!guard.ok) return { skipped: guard.reason };
    tradeTicker = guard.ticker;
    rootTicker = guard.rootTicker || null;
    if (openTickers.has(dedupeKey(tradeTicker))) return { skipped: 'бумажная сделка уже открыта' };
  }

  // Рабочий таймфрейм стратегии (если задан при постановке на сопровождение) важнее таймфрейма записи радара.
  const tfKey = timeframeFor(strategy, item, profile, DEFAULT_TIMEFRAME);
  const tf = TIMEFRAMES[tfKey] || TIMEFRAMES[DEFAULT_TIMEFRAME];
  const candles = replay?.candles || await cachedCandles({
    tinkoffToken: personalFeed(profile, tfKey), includeCurrent: true,
    ticker: item.ticker,
    instrumentType,
    toDate: new Date(),
    timeframe: tfKey,
    lookbackDays: tf.lookbackDays,
  });
  // Нужны минимум два бара: на одном ищем сигнал, по открытию следующего входим.
  if (!candles || candles.length < 2) throw Error('слишком мало свечей');
  if (!replay) assertFresh(candles, tf.minutes);

  // Сигнал считается по ПОСЛЕДНЕМУ ЗАКРЫТОМУ бару, вход — по открытию следующего. Так же
  // считает бэктест, и так же это выглядело бы в жизни: условия видны только на закрытии
  // бара, раньше войти было физически нельзя. Оба бара уже существуют, обе цены реальные.
  const signalBar = candles[candles.length - 2];
  const entryBar = candles[candles.length - 1];

  const baseCtx = buildCtx(candles, signalBar.date, undefined, tf.minutes);
  // Линии считаются на момент последней ЗАКРЫТОЙ свечи (сигнальной), как и остальные условия.
  baseCtx.userLevels = userLevelsForChart(profile, item.ticker, tfKey, candles.slice(0, -1));
  if (!baseCtx.indicators) return { skipped: 'не хватает истории для индикаторов' };

  const long = readinessPercent(strategy, { ...baseCtx, direction: 'long' });
  const short = readinessPercent(strategy, { ...baseCtx, direction: 'short' });
  const threshold = strategy.readinessThreshold ?? 100;
  const okLong = long.total > 0 && long.pct >= threshold;
  const okShort = short.total > 0 && short.pct >= threshold;

  let direction = null, best = null;
  if (okLong && okShort) { direction = long.pct >= short.pct ? 'long' : 'short'; best = direction === 'long' ? long : short; }
  else if (okLong) { direction = 'long'; best = long; }
  else if (okShort) { direction = 'short'; best = short; }
  if (!direction) {
    return {
      skipped: `условия не сошлись на закрытой свече ${new Date(signalBar.date).toISOString().slice(0, 10)}: `
        + `лонг ${long.passed}/${long.total} (${Math.round(long.pct)}%), шорт ${short.passed}/${short.total} (${Math.round(short.pct)}%), нужно ${threshold}%`,
    };
  }

  const entryPrice = entryBar.open;
  const rules = strategy.exitRules || {};
  const priceCtx = { atr: baseCtx.indicators.atr14 ?? null, patterns: baseCtx.patterns };
  const stopPrice = computeStopPrice(direction, entryPrice, rules, priceCtx);
  const takePrice = computeTakePrice(direction, entryPrice, rules, priceCtx);
  // Часть стратегий сознательно торгует БЕЗ стопа (проверено: без стопа + следящий выход
  // заметно лучше классики — см. комментарий у computeRiskStopPrice). Реальный exit-стоп
  // (stopPrice, использованный бы для проверки выхода) в этом случае и должен быть null —
  // сделку закрывает следящий выход, не эта цена. Но calcTrade требует хоть какое-то
  // расстояние, чтобы посчитать «% риска от депозита»: используем тот же откалиброванный
  // ATR-порог, что следящий выход уже считает сам себе. ВАЖНО: этот запасной расчёт идёт
  // только в calcTrade — в саму бумажную сделку ниже пишется настоящий stopPrice
  // (возможно null), а не эта цифра. Иначе движок Сопровождения принял бы её за реальный
  // стоп и стал бы закрывать сделку по касанию — ровно то сочетание («ATR-стоп поверх
  // трейлинга»), которое проверено и оказалось хуже, чем стопа не иметь вовсе.
  const sizingStopPrice = stopPrice ?? computeRiskStopPrice(direction, entryPrice, rules, priceCtx);
  if (sizingStopPrice == null) return { skipped: 'нет ни стопа, ни трейлинга — объём по риску не посчитать' };

  const specs = replay ? await replay.specs() : await loadSpecs(tradeTicker, instrumentType, uid === legacyOwner());
  const sideMargin = direction === 'long' ? specs.initialMarginBuy : specs.initialMarginSell;
  if (!replay && instrumentType === 'future') {
    if (!(specs.minStep > 0 && specs.minStepAmount > 0)) return { skipped: 'нет шага или рублёвой стоимости шага фьючерса' };
    if (!(sideMargin > 0 || specs.initialMargin > 0)) return { skipped: 'нет ГО для направления сделки' };
  }
  const strategies = profile.strategies || [];
  // Журнал читается только здесь — когда сигнал уже сошёлся и объём реально считается (см. loadAllTrades в main).
  const portfolio = getPortfolio(profile);
  const usesBasket = portfolio.enabled && portfolio.baskets.some(b => b.strategyId === strategy.id)
    && strategies.some(s => s.id === strategy.id);
  const computed = usesBasket
    ? computeBaskets({ userProfile: profile, strategies, trades: await getAllTrades() })
    : null;
  const capital = capitalForStrategy({
    strategyId: strategy.id,
    computed,
    fallbackBalance: Number(profile.depositSize) || 0,
  });
  const commRate = commissionRateFor(profile.brokerTariff || DEFAULT_TARIFF, instrumentType).rate;

  const limits = new Map();
  if (!replay) {
    for (const condition of strategy.conditions || []) {
      if (!condition.enabled || (condition.direction && condition.direction !== 'both' && condition.direction !== direction)) continue;
      const defaults = { max_risk_percent: 1, max_margin_usage: 30, min_rr: 2 };
      if (!Object.hasOwn(defaults, condition.id)) continue;
      const minimum = condition.id === 'min_rr';
      const value = Number(condition.param ?? defaults[condition.id]);
      if (!Number.isFinite(value) || value <= 0) return { skipped: 'некорректный лимит стратегии' };
      limits.set(condition.id, minimum
        ? Math.max(value, limits.get(condition.id) ?? 0)
        : Math.min(value, limits.get(condition.id) ?? Infinity));
    }
  }
  const riskLimit = Math.min(Number(profile.maxRiskPerTrade) || 1, limits.get('max_risk_percent') ?? Infinity);
  const marginLimit = Math.min(Number(profile.maxMarginPercent) || 30, limits.get('max_margin_usage') ?? Infinity);
  const sizing = calcTrade({
    entryPrice, stopLoss: sizingStopPrice, takeProfit: takePrice ?? 0,
    depositSize: capital,
    riskPercent: riskLimit,
    lot: specs.lot, minStep: specs.minStep, minStepAmount: specs.minStepAmount,
    initialMargin: specs.initialMargin,
    initialMarginBuy: specs.initialMarginBuy || 0,
    initialMarginSell: specs.initialMarginSell || 0,
    commissionRate: commRate,
    maxMarginPercent: marginLimit,
    instrumentType,
  });
  const requiredRR = limits.get('min_rr');
  if (requiredRR != null && (!sizing?.rrValid || !(sizing.rr >= requiredRR))) {
    return { skipped: `сигнал есть, но R:R ${takePrice && sizing?.rrValid ? sizing.rr : 'не рассчитан'} при минимуме ${requiredRR}` };
  }
  // По правилам риска объём вполне может выйти нулевым: дорогой инструмент + широкий стоп
  // + небольшой депозит. Для НАСТОЯЩЕЙ торговли это честный отказ — денег на такую позицию
  // действительно нет, и округление вниз тут защита, а не придирка.
  //
  // Но бумажная сделка денег не тратит, а смысл её в наблюдении: трейдеру важно видеть,
  // сработала бы стратегия вообще. Реальный случай — фьючерс на индекс при небольшом
  // депозите вообще никогда не попадал в наблюдение, хотя условия по нему сходились.
  // Галочка в Настройках → «Бумажные сделки» разрешает открыть такой сигнал условным
  // объёмом в 1 контракт и пометить, что реально войти в него было бы нельзя.
  const ignoreRiskSizing = profile.alertPrefs?.paperIgnoreRiskSizing === true;
  const riskTooBig = !sizing || !(sizing.contracts > 0);
  if (riskTooBig && (!ignoreRiskSizing || limits.size > 0)) {
    if (!sizing) return { skipped: 'сигнал есть, но для расчёта одного лота нужны положительный капитал и лимит риска' };
    const reasons = [];
    const rub = (amount) => `${amount.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽`;
    if (sizing.contractsByRisk === 0) {
      const riskPerLot = (Math.abs(entryPrice - sizingStopPrice) + (entryPrice + sizingStopPrice) * commRate) * sizing.rubPerPoint;
      reasons.push(`риск одного лота ${rub(riskPerLot)} при лимите ${rub(sizing.riskAmount)}`);
    }
    const reserve = instrumentType === 'future' ? sizing.marginPerContract : entryPrice * specs.lot;
    const marginBudget = capital * marginLimit / 100;
    if (reserve > marginBudget) reasons.push(`на один лот нужно ${rub(reserve)} при лимите загрузки ${rub(marginBudget)}`);
    return { skipped: `сигнал есть, вход пропущен: ${reasons.join('; ') || 'лимит допускает 0 лотов'}` };
  }
  const volume = riskTooBig ? 1 : sizing.contracts;

  // Что именно сошлось и при каких значениях индикаторов — запоминаем в сделке (раньше оставался только счёт «5 из 8»).
  // Тихо: сбой снимка не должен мешать открыть сделку.
  let evalResults = [];
  let snapshot = {};
  try {
    evalResults = evaluateStrategy(strategy, { ...baseCtx, direction }).results;
    snapshot = entrySnapshot({ results: evalResults, indicators: baseCtx.indicators, marketContext: baseCtx.marketContext });
  } catch (e) { console.error(`снимок входа ${tradeTicker}: ${e.message}`); }

  const paper = {
    ticker: tradeTicker,
    // Корень радара (BR), если торгуем конкретным контрактом (BRX6) — для связи сделки с записью радара.
    radarRoot: rootTicker || undefined,
    instrumentType,
    direction,
    entryPrice,
    stopLoss: stopPrice,
    takeProfit: takePrice ?? null,
    volume,
    remainingVolume: volume,
    lot: specs.lot,
    minStep: specs.minStep,
    minStepAmount: specs.minStepAmount,
    commissionRate: commRate,
    ...(!replay ? { paperExitVersion: 3, paperExitRules: rules, depositSize: capital > 0 ? capital : null } : {}),
    // ГО, по которому считался объём: на контракт, стороны сделки, откуда взято (Т-Банк / биржа / нет)
    // и плечо. ГО у брокера меняется, поэтому на момент входа оно запоминается в самой сделке.
    ...(instrumentType === 'future' && sizing ? {
      marginPerContract: sizing.marginPerContract || null,
      marginSide: sizing.marginSide || null,
      marginSource: sideMargin > 0 ? 'tbank' : specs.initialMargin > 0 ? 'moex' : null,
      // Захватить обе стороны и параметры ГО именно на момент живого входа.
      ...(!replay ? { marginSnapshot: {
        at: new Date().toISOString(), source: specs.marginSource || 'none',
        buy: specs.initialMarginBuy || specs.initialMargin || null,
        sell: specs.initialMarginSell || specs.initialMargin || null,
        exchange: specs.initialMargin || null,
        minStep: specs.minStep, minStepAmount: specs.minStepAmount,
      } } : {}),
      leverageAtEntry: sizing.leverage || futuresLeverage(entryPrice * (sizing.rubPerPoint || 0), sizing.marginPerContract) || null,
    } : {}),
    status: 'open',
    openedAt: new Date(entryBar.date).toISOString(),
    entryTimeframe: tfKey,
    // Откуда взялась сделка — чтобы потом можно было честно разобрать каждую.
    entryStrategyId: strategy.id || null,
    entryStrategyName: strategy.name || null,
    entryPercent: Math.round(best.pct),
    entryPassed: best.passed,
    entryTotal: best.total,
    signalBarDate: new Date(signalBar.date).toISOString(),
    ...snapshot,
    radarItemId: item.id,
    // Параметры контракта подтянуть не удалось — объём посчитан приблизительно.
    sizingApprox: specs.approx || undefined,
    // У стратегии стоп сознательно выключен: объём посчитан по ATR-порогу следящего
    // выхода, а не по реальной цене стопа (её нет, stopLoss выше — null). Пометка нужна,
    // чтобы при разборе сделки было видно, откуда взялся объём, если стопа не видно.
    sizingFromTrailAdverse: stopPrice == null || undefined,
    // Объём условный: по риску не набралось и одного контракта, сделка открыта только
    // ради наблюдения. Реально войти в неё при текущем депозите было бы нельзя — это
    // должно быть видно и в интерфейсе, и в уведомлении, чтобы результат такой сделки не
    // принимали за достижимый.
    riskTooBig: riskTooBig || undefined,
  };

  if (DRY || replay) return { opened: paper, dry: true };
  const ref = db.collection('paperTrades').doc(paperId(uid, paper));
  try {
    await ref.create({
    ...paper,
    uid,
    paper: true,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (error) {
    if (error.code === 6 || error.code === 'already-exists') return { skipped: 'сигнал уже обработан' };
    throw error;
  }
  if (uid === legacyOwner() && paperTelegramAllowed(profile.alertPrefs, paper.entryStrategyId, profile.strategies)) {
    // Подробная карточка: стратегия и таймфрейм, вход/стоп/цель в процентах, прибыль к риску,
    // объём и риск в рублях и процентах капитала, какие условия сошлись и какие нет.
    const conditions = evalResults.filter((r) => !r.na).map((r) => ({ label: r.label, passed: !!r.passed }));
    const risk = positionRisk({ ...paper, id: ref.id, stopLoss: sizingStopPrice }, 'paper');
    const riskRub = risk?.riskRub != null ? Math.round(risk.riskRub) : null;
    const riskPct = riskRub != null && capital > 0 ? (riskRub / capital) * 100 : null;
    // Кнопки «Вошёл / Пропустил» — только когда включены в Настройках (бот должен быть обновлён).
    const keyboard = profile.alertPrefs?.paperDecisionButtons === true
      ? paperDecisionKeyboard(ref.id)
      : paperRepeatKeyboard(ref.id);
    // Сначала картинка (тихо: не получилось — сообщение уйдёт и без неё), потом карточка с кнопками.
    if (!DRY) {
      await sendSignalPhoto({
        token: process.env.TELEGRAM_BOT_TOKEN, chatId: process.env.TELEGRAM_CHAT_ID,
        apiBase: process.env.TELEGRAM_API_BASE || 'https://api.telegram.org',
        ticker: paper.ticker, trade: paper, tfKey, signalDate: signalBar.date,
        getCandles: (k) => (k === tfKey ? Promise.resolve(candles) : cachedCandles({
          tinkoffToken: personalFeed(profile, k),
          ticker: item.ticker, instrumentType, toDate: new Date(), timeframe: k, lookbackDays: (TIMEFRAMES[k] || TIMEFRAMES.D1).lookbackDays,
        })),
      });
    }
    await notifyPaper(formatPaperSignalCard({
      trade: paper,
      caption: captionOf({ ...strategy, timeframe: strategy.timeframe || tfKey }) || (tfKey ? tfKey : ''),
      conditions, riskRub, riskPct,
      signalBar: new Date(signalBar.date).toISOString().slice(0, 16).replace('T', ' '),
    }), keyboard);
  }
  return { opened: paper };
}

// Итог проверки пишем прямо в карточку радара — приложение показывает его под тикером.
// Раньше причину «почему не открыл» можно было узнать только из логов GitHub Actions, куда
// трейдер не заходит. Писать в radarItems, а не в новую коллекцию: правила чтения уже есть.
// Тихо: сбой записи статуса не должен мешать самой работе робота.
async function saveRobotCheck(db, item, text, opened) {
  if (DRY || !item?.id) return;
  try {
    await db.collection('radarItems').doc(item.id).update({
      robotCheck: { at: new Date().toISOString(), text: String(text).slice(0, 700), opened },
    }, { lastUpdateTime: item.revision });
  } catch (e) {
    throw e;
  }
}

async function main() {
  const stats = { accounts: 0, items: 0, checked: 0, signals: 0, errors: 0 };
  const errorCounts = new Map();
  const recordError = (phase, error) => {
    const code = error?.code;
    const reason = isQuotaError(error) ? 'firebase-quota'
      : code === 9 || code === 'failed-precondition' ? 'precondition'
      : code === 5 || code === 'not-found' ? 'not-found'
      : code === 7 || code === 'permission-denied' ? 'permission'
      : code === 429 || Number(error?.status) === 429 ? 'http-429'
      : /устарели|слишком мало свечей/.test(error?.message ?? '') ? 'stale-or-missing-candles'
      : 'other';
    const key = phase + '/' + reason;
    errorCounts.set(key, (errorCounts.get(key) || 0) + 1);
    stats.errors++;
    process.exitCode = 1;
  };
  if (!FORCE && !anyMarketOpen()) {
    console.log('Все рынки закрыты — искать входы незачем.');
    return;
  }
  const db = initFirebase();
  const uids = await paperAccounts(db);

  for (const uid of uids) {
    try {
    const profile = (await db.collection('users').doc(uid).get()).data();
    if (!profile || profile.paperAutomation === false) continue;
    candleCache.clear();
    stats.accounts++;

    const radarSnap = await db.collection('radarItems').where('uid', '==', uid).get();
    const items = radarSnap.docs.map((d) => ({ ...d.data(), id: d.id, revision: d.updateTime }));
    stats.items += items.length;
    if (!items.length) { console.log(`[${uid}] радар пуст`); continue; }

    // Уже открытые бумажные — чтобы не заводить вторую по тому же тикеру.
    const paperSnap = await db.collection('paperTrades')
      .where('uid', '==', uid)
      .where('status', 'in', ['open', 'partial'])
      .get();
    // Храним обе формы ключа: «ТИКЕР» (одностратегийный режим) и «ТИКЕР|стратегия» (многостратегийный).
    const openTickers = new Set();
    for (const d of paperSnap.docs) {
      const t = String(d.data().ticker || '').toUpperCase();
      openTickers.add(t);
      openTickers.add(`${t}|${d.data().entryStrategyId || ''}`);
    }

    // Настоящие сделки нужны только для корзин портфеля: капитал стратегии считается по
    // ним, и без них риск считался бы от всего депозита вместо доли корзины.
    // Читаем ЛЕНИВО и один раз за проход: раньше весь журнал читался каждые 15 минут, хотя нужен он только в тот
    // редкий момент, когда сигнал сошёлся (на бесплатном тарифе Firebase это съедало дневной лимит чтений — см. lib/quota.mjs).
    let tradesPromise = null;
    const getAllTrades = () => {
      if (!tradesPromise) {
        tradesPromise = db.collection('trades').where('uid', '==', uid).get().then((snap) => snap.docs.map((d) => ({ ...d.data(), id: d.id, revision: d.updateTime })));
      }
      return tradesPromise;
    };

    console.log(`[${uid}] в радаре ${items.length}, открытых бумажных ${paperSnap.size}`);
    for (const item of items) {
      const { list: strategies, multi } = strategiesFor(item, profile);
      const verdicts = [];
      let anyOpened = false;
      for (const strategy of (strategies.length ? strategies : [null])) {
        const label = multi && strategy ? `«${strategy.name || 'без названия'}»: ` : '';
        try {
          const res = await checkItem({ db, uid, profile, item, openTickers, getAllTrades, strategy, multi });
          stats.checked++;
          if (res.opened) {
            stats.signals++;
            const o = res.opened;
            anyOpened = true;
            openTickers.add(o.ticker);
            openTickers.add(`${o.ticker}|${strategy?.id || ''}`);
            verdicts.push(`${label}открыл ${o.direction === 'short' ? 'шорт' : 'лонг'}`);
            const stopLabel = o.stopLoss != null ? o.stopLoss : (o.sizingFromTrailAdverse ? 'нет — следящий выход' : '—');
            console.log(
              `[${uid}] ${res.dry ? 'ОТКРЫЛ БЫ' : 'открыл'} ${o.ticker} ${o.direction} `
              + `${o.volume} по ${o.entryPrice} [${strategy?.name || '—'}] (стоп ${stopLabel}, цель ${o.takeProfit ?? '—'}, `
              + `условия ${o.entryPassed}/${o.entryTotal})${o.sizingApprox ? ' [объём приблизительный]' : ''}`
              + `${o.riskTooBig ? ' [денег на эту сделку не хватило бы — объём условный]' : ''}`,
            );
          } else {
            verdicts.push(`${label}${res.skipped}`);
            console.log(`[${uid}] ${item.ticker}${label ? ' ' + label : ': '}${res.skipped}`);
          }
        } catch (e) {
          recordError('check-item', e);
          console.error('Ошибка радара', issue(e));
          verdicts.push(label + 'ошибка проверки — ' + issue(e));
        }
      }
      try { await saveRobotCheck(db, item, verdicts.join(' · '), anyOpened); }
      catch (error) { recordError('save-radar', error); }
    }
    } catch (error) { recordError('load-account', error); }
  }
  const diagnostics = [...errorCounts].map(([key, count]) => key + ' ' + count).join(' · ');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    '### Радар' + (DRY ? ' (без записи)' : '') + '\n' +
    'Кабинетов ' + stats.accounts + ' · записей ' + stats.items + ' · проверок ' + stats.checked +
    ' · входов ' + stats.signals + ' · ошибок ' + stats.errors + '\n' +
    (diagnostics ? 'Причины: ' + diagnostics + '\n' : ''));
}

export { roll, initFirebase, checkItem, strategiesFor, timeframeFor, fetchDailyCandles, TIMEFRAMES, shouldWatchNow, loadSpecs };
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main().catch((e) => failWith(e, 1));
