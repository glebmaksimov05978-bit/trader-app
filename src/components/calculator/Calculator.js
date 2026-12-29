import { accountStorage } from '../../services/accountStorage';
// src/components/calculator/Calculator.js
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { TinkoffAPI, parseFutureInfo, parseShareInfo } from '../../services/tinkoff';
import { calcTrade, scaleToContracts, formatCurrency, formatNumber } from '../../utils/calculator';
import { sideCommission } from '../../services/contractMath';
import { addTrade, getUserTrades, computeLiveBalance } from '../../services/trades';
import { addRadarItem } from '../../services/radar';
import { fetchDailyCandles, availableTimeframes, DEFAULT_TIMEFRAME, TIMEFRAMES } from '../../services/marketData/candles';
import { computeIndicatorsAtEntry } from '../../services/analytics/indicators';
import { computePatternsAtEntry } from '../../services/analytics/patterns';
import { computeMarketContextAtEntry } from '../../services/analytics/marketContext';
import { fetchActiveFutureCard, fetchMoexSecurityInfo } from '../../services/marketData/futuresSpecs';
import { isFuturesRoot, resolveFutureRoot, DEFAULT_MIN_DAYS_TO_EXPIRY } from '../../services/marketData/futuresRoll';
import { evaluateStrategy, getActiveStrategy, getStrategies } from '../../services/analytics/strategy';
import { computeBaskets, capitalForStrategy, getPortfolio } from '../../services/analytics/portfolio';
import { commissionRateFor, DEFAULT_TARIFF, TARIFFS } from '../../services/analytics/commission';
import { guessInstrumentType } from '../../services/import/instrumentResolver';
import { cacheLogo, logoUrlFromName } from '../../services/marketData/instrumentLogos';
import InstrumentIcon from '../shared/InstrumentIcon';
import { fetchOrderConfig, explainOrderUnavailable } from '../../services/broker';
import OrderModal from './OrderModal';
import { computeStopPrice, computeTakePrice, computeRiskStopPrice, exitTypeLabel } from '../../services/analytics/exitRules';
import TechnicalAnalysisBlock, { PATTERN_LABELS, InfoTip } from '../shared/TechnicalAnalysisBlock';
import CandleChart from '../shared/CandleChart';
import StrategyChecklist from '../shared/StrategyChecklist';
import toast from 'react-hot-toast';
import EntryDecisionModal from './EntryDecisionModal';
import { userLevelsForChart } from '../../services/chartDrawings';
import { capacityByDirection, leverageText, leverageValue, leverageOf, rubText } from '../../services/leverageMath';
import { parseBrokerFutureSpec } from '../../services/marketData/brokerMargin';
import { getOpenPaperTrades } from '../../services/paperTrades';
import './Calculator.css';

import Icon from '../shared/Icon';
// MOEX API — бесплатные цены без токена
// Вне часов торгов на MOEX блок marketdata приходит пустым (LAST=null) — это НЕ значит,
// что инструмента не существует, просто сейчас нет живой котировки. Раньше это читалось
// как «инструмент не найден» (реальная жалоба: «тикер же есть, почему недоступен») — на
// самом деле просто нерабочее время. securities.PREVPRICE — цена последнего закрытия,
// она отдаётся всегда, независимо от сессии, поэтому запрашиваем оба блока сразу.
async function getMoexPrice(ticker, type) {
  try {
    const board = type === 'future' ? 'SPBFUT' : 'TQBR';
    const market = type === 'future' ? 'forts' : 'shares';
    const engine = type === 'future' ? 'futures' : 'stock';
    const url = `https://iss.moex.com/iss/engines/${engine}/markets/${market}/boards/${board}/securities/${ticker}.json?iss.meta=off&iss.only=marketdata,securities&marketdata.columns=LAST,LASTTOPREVPRICE&securities.columns=PREVPRICE`;
    const res = await fetch(url);
    const data = await res.json();
    const live = data?.marketdata?.data?.[0]?.[0];
    if (live) return { price: parseFloat(live), stale: false };
    const prev = data?.securities?.data?.[0]?.[0];
    return prev ? { price: parseFloat(prev), stale: true } : null;
  } catch { return null; }
}

const EMOTIONS = ['Спокойный', 'Уверенный', 'Тревожный', 'Усталый', 'Злой', 'Сомневающийся'];

function toLocalDatetimeInput(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function ResultRow({ label, value, color, large }) {
  return (
    <div className="result-row">
      <span className="result-label">{label}</span>
      <span className={`result-value ${large ? 'result-value-lg' : ''}`} style={color ? {color} : {}}>
        {value}
      </span>
    </div>
  );
}

// The Calculator unmounts on every route change — without a draft the trader loses a
// half-filled trade plan just by glancing at the Journal (real user report). Session
// storage (not local) is deliberate: a draft should survive navigation, not a browser
// restart days later with stale prices.
const CALC_DRAFT_KEY = 'traderpro-calculator-draft';
function loadCalcDraft(uid) {
  try { return JSON.parse(accountStorage(uid, CALC_DRAFT_KEY, true).read()) || null; } catch { return null; }
}

export default function Calculator() {
  const { user, userProfile } = useAuth();
  const activeStrategy = getActiveStrategy(userProfile);
  // Корзина активной стратегии, если портфельный режим включён и она в него входит.
  // Нужна только для подписи поля «Депозит» — сам расчёт делает эффект ниже.
  const basketCapital = useMemo(() => {
    const p = getPortfolio(userProfile);
    if (!p.enabled) return null;
    const b = p.baskets.find((x) => x.strategyId === activeStrategy?.id);
    return b ? { sharePct: b.sharePct } : null;
  }, [userProfile, activeStrategy?.id]);
  const draft = useState(() => loadCalcDraft(user?.uid))[0];
  const [instrumentType, setInstrumentType] = useState(draft?.instrumentType || 'future');
  // Real user question 2026-08-17: "зачем MOEX если есть токен" — defaulting to
  // 'tinkoff' unconditionally meant a trader with NO token hit an avoidable "Введите
  // API-токен" error on their very first «Загрузить» click, every single time, until
  // they manually clicked MOEX. Default to whichever source actually works without
  // extra clicks — MOEX only when there's no token to lose out on, Т-Инвестиции
  // otherwise (still switchable by hand; an explicit past choice in the draft wins).
  // Переход из Радара (?ticker=...) всегда открывается на MOEX, даже если в черновике
  // сохранён «Т-Инвестиции» с настоящим токеном. Причина — гонка состояний: автозагрузка
  // ниже жмёт «Загрузить» сама, через мгновение после монтирования, а объект tapi (клиент
  // Т-Инвестиций) создаётся отдельным эффектом и может ещё не успеть собраться — трейдер
  // видел «Введите API-токен» на тикере из радара, хотя токен в Настройках был (реальная
  // жалоба). Смотреть график — не то же самое, что готовить реальную заявку: для этого
  // хватает бесплатного MOEX без гонки, а источник всегда можно переключить вручную.
  const autoLoadFromRadar = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('ticker');
  const [priceSource, setPriceSource] = useState(
    autoLoadFromRadar ? 'moex' : (draft?.priceSource || (userProfile?.tinkoffToken ? 'tinkoff' : 'moex')),
  ); // 'tinkoff' | 'moex'
  const [orderType, setOrderType] = useState(draft?.orderType || 'market'); // 'market' | 'limit'
  const [manualContracts, setManualContracts] = useState(draft?.manualContracts || '');
  // Стратегии с сознательно выключенным стопом (проверено: без стопа + следящий выход
  // заметно лучше классики) всё равно требуют хоть какое-то расстояние для арифметики
  // объёма — «Подставить по стратегии» ниже в этом случае берёт тот же ATR-порог, что
  // считает следящий выход. true означает: число в поле «Стоп-лосс» — НЕ реальная цена
  // выхода, только для расчёта риска. При сохранении сделки это идёт в trade.stopIsSizingOnly,
  // чтобы Сопровождение не приняло его за настоящий стоп и не начало закрывать сделку по
  // касанию — именно та комбинация (ATR-стоп поверх следящего выхода), которая проверена
  // и оказалась хуже, чем стопа не иметь вовсе. Сбрасывается в false, как только трейдер
  // трогает поле руками — тогда это уже его осознанное число, а не подсказка стратегии.
  const [stopIsSizingOnly, setStopIsSizingOnly] = useState(draft?.stopIsSizingOnly || false);
  const [journalAnim, setJournalAnim] = useState(false);
  const [showJournalModal, setShowJournalModal] = useState(false);
  // Вопрос «почему вошли?» после сохранения сделки: { tradeId, ticker, direction, papers } или null.
  const [decisionAsk, setDecisionAsk] = useState(null);
  const [drawReq, setDrawReq] = useState(null); // «Показать фигуру на графике»
  const [showTinkoffModal, setShowTinkoffModal] = useState(false);
  const [showAtrModal, setShowAtrModal] = useState(false);
  const [tinkoffCopied, setTinkoffCopied] = useState('');
  // Отправка заявки из приложения. Настраивается на сервере (личный воркер трейдера) —
  // если он не настроен, конфиг не приедет и кнопки просто не будет: показывать кнопку,
  // которая всегда отвечает ошибкой, хуже, чем не показывать её вовсе.
  const [orderCfg, setOrderCfg] = useState(null);
  const [orderCfgLoaded, setOrderCfgLoaded] = useState(false); // ответ (или отказ) сервера получен — до этого причину не показываем
  const [showOrderModal, setShowOrderModal] = useState(false);
  const [journalExtra, setJournalExtra] = useState({ setup: '', emotion: '', notes: '' });
  const [savingTrade, setSavingTrade] = useState(false);
  const [forcedDir, setForcedDir] = useState(draft?.forcedDir || null);
  const [openedAt, setOpenedAt] = useState(() => toLocalDatetimeInput(new Date()));

  const [form, setForm] = useState({
    ticker: '',
    entryPrice: '',
    stopLoss: '',
    takeProfit: '',
    depositSize: String(userProfile?.depositSize ?? 0),
    riskPercent: userProfile?.maxRiskPerTrade || '1',
    lot: '1',
    minStep: '1',
    minStepAmount: '',
    // ГО, введённое руками (одно число на обе стороны). Пусто — берётся ГО Т-Банка по направлению сделки.
    initialMargin: '',
    // ГО Т-Банка на покупку (лонг) и продажу (шорт): у них разные значения, и они меняются.
    initialMarginBuy: '',
    initialMarginSell: '',
    // Ставка по умолчанию берётся из тарифа Т-Банка в Настройках, а не из выдуманного
    // 0.06% — раньше это число не совпадало ни с одним реальным тарифом брокера.
    commissionRate: String(
      commissionRateFor(userProfile?.brokerTariff || DEFAULT_TARIFF, draft?.instrumentType || 'future').rate,
    ),
    ...(draft?.form || {}),
  });

  // Which ticker the current form numbers (SL/TP, contract specs) belong to — reloading
  // the SAME ticker to refresh its price must not wipe the trader's stop/take, but
  // loading a DIFFERENT one must (stale SL from the previous instrument is a footgun,
  // real user report). Initialized from the draft (not just null) — otherwise a page
  // reload forgot which ticker the restored form belonged to, so loading any new ticker
  // read as "same ticker, don't clear stale prices" and a Brent limit order's 85/83/95
  // stayed on screen after switching to IMOEXF (real user report/screenshot). Mirrored
  // into state (not just the ref) so the analysis-prefetch effect below can depend on
  // "a ticker just resolved" — refs don't trigger effects.
  const loadedTickerRef = useRef(draft?.pricedForTicker || null);
  const [resolvedTicker, setResolvedTicker] = useState(draft?.pricedForTicker || null);
  // Откуда взято загруженное ГО: true — у брокера (Т-Банк, лонг и шорт отдельно), false — биржа (одно число на обе стороны).
  const [marginFromBroker, setMarginFromBroker] = useState(!!draft?.marginFromBroker);

  useEffect(() => {
    try {
      accountStorage(user?.uid, CALC_DRAFT_KEY, true).save(JSON.stringify({
        form, instrumentType, priceSource, orderType, manualContracts, forcedDir, stopIsSizingOnly, marginFromBroker,
        // Which ticker `form.entryPrice`/`stopLoss`/`takeProfit` actually belong to —
        // restored into loadedTickerRef below so a page reload doesn't forget it (see
        // that ref's own comment). Without this, reloading the page then loading a
        // DIFFERENT ticker read loadedTickerRef as empty and treated it as "same
        // ticker, don't clear stale prices" — a Brent limit order's 85/83/95 stayed on
        // screen after switching to IMOEXF, which trades in the thousands (real user
        // report/screenshot).
        pricedForTicker: loadedTickerRef.current,
      }));
    } catch { /* private mode/quota — черновик просто не сохранится */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form, instrumentType, priceSource, orderType, manualContracts, forcedDir, resolvedTicker, stopIsSizingOnly, marginFromBroker, user?.uid]);
  const [result, setResult] = useState(null);
  const [liveTrades, setLiveTrades] = useState([]); // for the "Депозит" default — see computeLiveBalance effect below
  const [instrumentInfo, setInstrumentInfo] = useState(null);
  const [loadingPrice, setLoadingPrice] = useState(false);
  const [tapi, setTapi] = useState(null);
  const [taOpen, setTaOpen] = useState(false);
  const [taState, setTaState] = useState({ loading: false, data: null, error: null });
  const [taTimeframe, setTaTimeframe] = useState(DEFAULT_TIMEFRAME);
  const [taLive, setTaLive] = useState(false);
  // Timestamp of the last successful analysis fetch — the Live badge alone said nothing
  // about whether anything had actually happened since toggling it on (real user
  // report: "непонятно, что вообще произошло при включении").
  const [taUpdatedAt, setTaUpdatedAt] = useState(null);
  // Real user question 2026-08-17: "можно ли загружать сразу все таймфреймы, чтобы
  // переключение было мгновенным" — loading all 5 up front on every ticker isn't the
  // right trade: M5/M15 need a token and are rarely both looked at in the same
  // session, and D1's own lookback (960 days) already means real network cost just for
  // the ONE timeframe someone's actually looking at. The real fix for "switching feels
  // slow" is caching each timeframe's result the FIRST time it's fetched, so flipping
  // back to one you've already viewed this session is instant — no refetch, no
  // spinner — while timeframes you've never opened still load on demand (lazily
  // prefetched the moment you pick them, same as before). Keyed by the same
  // ticker|instrument|timeframe identity used elsewhere (`analysisKey`).
  const taCacheRef = useRef({});
  const hasTinkoffToken = !!userProfile?.tinkoffToken;
  const taTimeframeOptions = useMemo(() => availableTimeframes(hasTinkoffToken), [hasTinkoffToken]);
  // Tracks which "forming" setups were on screen after the last poll, so the next poll
  // can tell "confirmed" / "invalidated" apart from "nothing changed" — a detector run
  // in isolation is stateless by design (see patterns.js), so this diffing has to live
  // here, in the one place that actually watches the same ticker over time.
  const formingKeysRef = useRef(new Set());

  useEffect(() => {
    if (userProfile?.tinkoffToken) setTapi(new TinkoffAPI(userProfile.tinkoffToken));
  }, [userProfile]);

  // Дефолтное поле «Депозит» должно совпадать с тем, что Дашборд/Капитал считают
  // текущим балансом — раньше здесь просто отражалось сырое depositSize из настроек,
  // и трейдер видел на Дашборде «баланс уменьшился», а в Калькуляторе — старое число
  // (real user report). computeLiveBalance — тот же расчёт, что и везде: депозит +
  // P&L сделок, закрытых после того, как депозит последний раз меняли.
  useEffect(() => {
    if (!user) return;
    getUserTrades(user.uid).then(setLiveTrades);
  }, [user]);

  useEffect(() => {
    if (!user) { setOrderCfg(null); return; }
    fetchOrderConfig(userProfile).then((c) => { setOrderCfg(c); setOrderCfgLoaded(true); });
  }, [user, userProfile]);

  // Ставка комиссии по умолчанию — из тарифа в Настройках. При первой загрузке страницы
  // userProfile обычно ещё не готов (профиль тянется асинхронно), поэтому начальное
  // значение в useState выше почти всегда откатывается на DEFAULT_TARIFF. Этот эффект
  // досчитывает ставку, как только тариф действительно известен, — но только пока
  // трейдер сам не поменял поле руками (сравниваем с тем, что подставили автоматически
  // в прошлый раз, а не с прошлым значением тарифа).
  const lastAutoCommission = useRef(null);
  useEffect(() => {
    if (!userProfile) return;
    const { rate } = commissionRateFor(userProfile.brokerTariff || DEFAULT_TARIFF, instrumentType);
    const str = String(rate);
    setForm((f) => {
      if (lastAutoCommission.current != null && f.commissionRate !== lastAutoCommission.current) return f;
      return { ...f, commissionRate: str };
    });
    lastAutoCommission.current = str;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userProfile?.brokerTariff, instrumentType]);

  useEffect(() => {
    if (userProfile) {
      const liveBalance = computeLiveBalance(liveTrades, userProfile.depositSize ?? 0, userProfile.depositSetAt);
      // В портфельном режиме стратегия торгует своей корзиной, а не всем счётом: риск
      // «1% от депозита» иначе означал бы разный риск — пока одна стратегия в просадке,
      // вторая продолжала бы считать процент от денег, которые первая уже проиграла.
      // Это единственное место, где режим влияет на РАСЧЁТ, а не на отображение.
      const computed = computeBaskets({
        userProfile,
        strategies: getStrategies(userProfile),
        trades: liveTrades,
      });
      const capital = capitalForStrategy({
        strategyId: getActiveStrategy(userProfile)?.id,
        computed,
        fallbackBalance: liveBalance,
      });
      setForm(f => ({
        ...f,
        depositSize: String(Math.round(capital)),
        riskPercent: userProfile.maxRiskPerTrade || f.riskPercent,
      }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userProfile, liveTrades]);

  useEffect(() => {
    if (showJournalModal || showTinkoffModal) {
      const prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => { document.body.style.overflow = prevOverflow; };
    }
  }, [showJournalModal, showTinkoffModal]);

  const set = (key, val) => setForm(f => ({ ...f, [key]: val }));

  // Editing the ticker field away from whatever it was last loaded for (including
  // clearing it to empty) immediately drops entry/stop/take, unconditionally — waiting
  // for "Загрузить" left stale numbers from a DIFFERENT instrument on screen computing a
  // confident-looking result with no ticker loaded at all, or with a wildly wrong scale
  // after switching (Brent's 85/83/95 surviving a switch to IMOEXF, which trades in the
  // thousands — real user report/screenshots). Previously kept the entry price for
  // market orders (reasoning: the next fetch overwrites it anyway) — but with an empty
  // ticker there IS no next fetch, so it just sat there stale; real user report asked
  // for all three to go, always, no exception.
  const handleTickerChange = (raw) => {
    const upper = raw.toUpperCase();
    const stillSameTicker = loadedTickerRef.current && upper === loadedTickerRef.current;
    setForm(f => ({
      ...f,
      ticker: upper,
      ...(stillSameTicker ? {} : { entryPrice: '', stopLoss: '', takeProfit: '' }),
    }));
    // Тип инструмента определяем по самому коду тикера, а не оставляем на переключателе.
    // Переключатель по умолчанию стоит на «Фьючерс», и у акции (реальный случай — SVCB)
    // комиссия считалась по фьючерсной ставке тарифа: 0.04% вместо 0.05% на «Трейдере».
    // Этот же неверный тип потом сохранялся в сделку и жил в ней дальше.
    //
    // Перебить осознанный выбор трейдера это не может: кнопки «Фьючерс / Акция» стирают
    // тикер целиком (см. их onClick ниже), так что после ручного переключения тикер в
    // любом случае набирается заново. Валюту не трогаем — у переключателя нет такой
    // кнопки, и молча уводить интерфейс в состояние, которого он не умеет показывать,
    // хуже, чем оставить как есть.
    if (!upper) return;
    const detected = guessInstrumentType(upper);
    if ((detected === 'future' || detected === 'stock') && detected !== instrumentType) {
      setInstrumentType(detected);
    }
  };

  useEffect(() => {
    const r = calcTrade({
      entryPrice: form.entryPrice,
      stopLoss: form.stopLoss,
      takeProfit: form.takeProfit,
      depositSize: form.depositSize,
      riskPercent: form.riskPercent,
      lot: form.lot,
      minStep: form.minStep,
      minStepAmount: form.minStepAmount,
      // Если ГО введено руками — оно главнее; иначе ГО стороны сделки из Т-Банка.
      initialMargin: form.initialMargin,
      initialMarginBuy: form.initialMargin ? 0 : form.initialMarginBuy,
      initialMarginSell: form.initialMargin ? 0 : form.initialMarginSell,
      commissionRate: form.commissionRate,
      maxMarginPercent: parseFloat(userProfile?.maxMarginPercent) || 30,
      instrumentType,
    });
    setResult(r);
  }, [form, instrumentType]);

  // Что можно купить на мои деньги по этому контракту — отдельно лонг и шорт (у брокера ГО на покупку и продажу разные).
  // Считается сразу после выбора контракта, ДО ввода стопа: нужно только ГО, цена и депозит.
  const futureCapacity = useMemo(() => {
    if (instrumentType !== 'future') return null;
    const price = parseFloat(form.entryPrice) || 0;
    const step = parseFloat(form.minStep) || 0;
    const stepAmt = parseFloat(form.minStepAmount) || 0;
    const value = price > 0 && step > 0 && stepAmt > 0 ? (price / step) * stepAmt : 0;
    const manual = parseFloat(form.initialMargin) || 0;
    const buy = manual || parseFloat(form.initialMarginBuy) || 0;
    const sell = manual || parseFloat(form.initialMarginSell) || buy;
    return capacityByDirection({
      deposit: parseFloat(form.depositSize) || 0,
      maxMarginPercent: parseFloat(userProfile?.maxMarginPercent) || 30,
      marginBuy: buy, marginSell: sell, valueRub: value,
    });
  }, [instrumentType, form.entryPrice, form.minStep, form.minStepAmount, form.initialMargin, form.initialMarginBuy, form.initialMarginSell, form.depositSize, userProfile?.maxMarginPercent]);

  const effectiveContracts = manualContracts
    ? Math.max(1, parseInt(manualContracts) || 1)
    : (result?.contracts || 1);

  const capitalPercentage = (rub) => {
    const capital = Number(form.depositSize);
    return capital > 0 ? ` · ${(rub / capital * 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 })}% от капитала` : '';
  };
  const displayResult = useMemo(() => {
    if (!result) return null;
    if (!manualContracts) return result;
    // Пересчёт итогов на введённое число контрактов — одной функцией с расчётом объёма
    // (utils/calculator.js), чтобы рубли за пункт, комиссия и ГО считались везде одинаково.
    return scaleToContracts(result, effectiveContracts, {
      entryPrice: form.entryPrice,
      commissionRate: form.commissionRate,
      depositSize: form.depositSize,
      instrumentType,
    });
  }, [result, manualContracts, effectiveContracts, form, instrumentType]);

  // Re-evaluates the trader's own strategy checklist whenever the ticker analysis or the
  // plan numbers change — plan conditions (R:R, risk %) come from the Calculator's own
  // form, market conditions from the fetched candles. Neither half computes anything new
  // here; this just feeds both into the same evaluator used everywhere else.
  // Умное направление
  const activeDirection = (() => {
    const sl = parseFloat(form.stopLoss);
    const entry = parseFloat(form.entryPrice);
    if (sl && entry) return sl < entry ? 'long' : 'short';
    return forcedDir;
  })();

  // Manual ticks for "Свои условия" (custom checklist items the app can't compute
  // itself — see strategy.js). Reset happens once `resolvedTicker` exists, below.
  const [manualChecks, setManualChecks] = useState({});

  const hasAnyConditions = activeStrategy?.conditions?.length || activeStrategy?.customConditions?.length;
  const strategyResult = useMemo(() => {
    if (!hasAnyConditions) return null;
    if (!taState.data) return null;
    return evaluateStrategy(activeStrategy, {
      indicators: taState.data.indicators,
      patterns: taState.data.patterns,
      marketContext: taState.data.marketContext,
      // Свои линии с графика этого инструмента и таймфрейма — для условия «цена у моей линии».
      userLevels: userLevelsForChart(userProfile, form.ticker, taTimeframe, taState.data.candles),
      // The trader's planned entry (limit price) and direction — price-relative
      // conditions judge the plan, not the current quote, and direction-bound
      // conditions skip the opposite side. See evaluateStrategy.
      direction: activeDirection,
      plan: {
        rr: displayResult?.rr ?? null,
        riskPercent: parseFloat(form.riskPercent) || null,
        marginUsagePercent: displayResult?.marginUsagePercent ?? null,
        entryPrice: parseFloat(form.entryPrice) || null,
      },
      manualChecks,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasAnyConditions, userProfile?.strategy, userProfile?.strategies, userProfile?.activeStrategyId, userProfile?.chartDrawings, taState.data, displayResult, form.riskPercent, form.entryPrice, activeDirection, manualChecks]);

  // Rounded to 1 decimal — same precision shown on screen (formatNumber(rr,1)) — so the
  // big number's color always agrees with the badge below it (see RR badge comment).
  const rrDisplayForColor = displayResult ? Math.round((displayResult.rr || 0) * 10) / 10 : 0;
  const rrColor = !displayResult ? '' : rrDisplayForColor >= 2 ? 'var(--green)' : rrDisplayForColor >= 1 ? 'var(--gold)' : 'var(--red)';

  // Reset "Свои условия" ticks on every new ticker — see manualChecks above.
  useEffect(() => { setManualChecks({}); }, [resolvedTicker]);

  // Клик по инструменту в Радаре (Кабина «Сопровождение») ведёт сюда с ?ticker=XXX —
  // трейдер хочет увидеть график и уровни, а не лезть в Журнал. Подставляем тикер и сразу
  // жмём «Загрузить» сами, один раз за визит по этой ссылке (real user report: раньше
  // клик по радару открывал Журнал вместо графика инструмента).
  const [searchParams] = useSearchParams();
  const autoLoadTickerRef = useRef(searchParams.get('ticker')?.toUpperCase() || null);
  const pendingLevelsRef = useRef(null); // стоп и цель из адреса — ждут, пока загрузится цена
  useEffect(() => {
    if (loadingPrice || !pendingLevelsRef.current) return;
    const { sl, tp } = pendingLevelsRef.current;
    pendingLevelsRef.current = null;
    setForm((f) => ({ ...f, ...(sl ? { stopLoss: String(sl) } : {}), ...(tp ? { takeProfit: String(tp) } : {}) }));
  }, [loadingPrice]);
  useEffect(() => {
    const t = autoLoadTickerRef.current;
    if (!t) return;
    autoLoadTickerRef.current = null;
    const type = searchParams.get('type');
    if (type === 'stock' || type === 'future' || type === 'currency') setInstrumentType(type);
    handleTickerChange(t);
    // Из короткой заявки Сопровождения приходят стоп и цель (?sl=…&tp=…): направление Калькулятор выводит сам —
    // стоп ниже цены = лонг, выше = шорт.
    // Подставляются ПОСЛЕ загрузки цены: загрузка нового тикера сама очищает стоп и цель (см. loadInstrument).
    const sl = parseFloat(searchParams.get('sl'));
    const tp = parseFloat(searchParams.get('tp'));
    if (sl > 0 || tp > 0) pendingLevelsRef.current = { sl: sl > 0 ? sl : null, tp: tp > 0 ? tp : null };
    // form ещё не перерисовался с новым тикером — loadInstrument читает form.ticker,
    // поэтому даём React один тик на применение setForm выше. loadInstrument объявлен
    // ниже по коду той же функции, но вызывается только здесь, в эффекте, уже после
    // рендера — к этому моменту переменная точно инициализирована.
    setTimeout(() => loadInstrument(), 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Контракт у самого конца жизни: ликвидность уходит, цены ведут себя иначе — предупреждаем
  // сразу при загрузке, до расчёта сделки (то же правило, по которому робот не открывает входы).
  useEffect(() => {
    const exp = instrumentInfo?.expirationDate;
    if (instrumentType !== 'future' || !exp) return;
    const d = new Date(`${String(exp).slice(0, 10)}T23:59:59+03:00`);
    if (Number.isNaN(d.getTime()) || d.getUTCFullYear() >= 2099) return;
    const daysLeft = Math.floor((d.getTime() - Date.now()) / 86400000);
    if (daysLeft < DEFAULT_MIN_DAYS_TO_EXPIRY) {
      toast.error(`Контракт истекает ${daysLeft < 0 ? 'уже' : `через ${daysLeft} дн.`} — новую позицию лучше открывать в следующем контракте`, { duration: 7000 });
    }
  }, [instrumentInfo?.expirationDate, instrumentType]);

  const loadInstrument = useCallback(async () => {
    if (!form.ticker) { toast.error('Введите тикер'); return; }
    let ticker = form.ticker.toUpperCase();
    // «Корень» (BR — нефть) — не контракт: торговать нужно конкретным (BRX6/BRZ6…). Подставляем
    // ближайший с запасом до экспирации и говорим об этом, а не ищем на бирже тикер «BR».
    if (instrumentType === 'future' && isFuturesRoot(ticker)) {
      try {
        const r = await resolveFutureRoot(ticker);
        const c = r?.tradable || r?.nearest;
        if (c) {
          toast(`${ticker} → контракт ${c.secid} (до экспирации ${c.daysLeft} дн.)`, { icon: 'ℹ' });
          ticker = c.secid;
          setForm((f) => ({ ...f, ticker: c.secid }));
        }
      } catch { /* не вышло — пойдём как есть, дальше будет понятная ошибка биржи */ }
    }
    const isNewTicker = loadedTickerRef.current && loadedTickerRef.current !== ticker;

    setLoadingPrice(true);
    try {
      if (priceSource === 'moex') {
        // MOEX — цена, имя/экспирация контракта, а для фьючерсов ещё и ГО/шаг цены/лот
        // с бесплатного ISS API (если контракт сейчас торгуется — иначе вручную).
        const moex = await getMoexPrice(ticker, instrumentType);
        if (!moex) { toast.error('Инструмент не найден на MOEX'); return; }
        const { price, stale } = moex;
        fetchMoexSecurityInfo(ticker).then((info) => { if (info) setInstrumentInfo(info); });
        if (orderType === 'market') set('entryPrice', String(price));
        // Market orders always get a fresh price above; limit orders keep whatever the
        // trader typed UNLESS the ticker actually changed — a stale entry price from a
        // different instrument (e.g. Brent's 85 left in place after switching to
        // IMOEXF, which trades in the thousands) fed calcTrade meaningless numbers that
        // still printed a confident-looking result (real user report/screenshot).
        if (isNewTicker) setForm(f => ({ ...f, entryPrice: orderType === 'limit' ? '' : f.entryPrice, stopLoss: '', takeProfit: '' }));
        if (instrumentType === 'future') {
          const card = await fetchActiveFutureCard(ticker);
          // Сделки идут через Т-Банк, а его ГО отличается от биржевого (и для лонга, и для шорта своё). Поэтому, если в Настройках сохранён
          // токен, ГО берём у брокера, даже когда цену смотрим по MOEX; биржевое — только запасной вариант.
          let broker = null;
          if (tapi) {
            try { broker = parseBrokerFutureSpec(await tapi.withFuturesMargin(await tapi.getFutureByTicker(ticker))); }
            catch { broker = null; }
          }
          setMarginFromBroker(!!(broker?.initialMarginBuy || broker?.initialMarginSell));
          const hasBrokerStep = broker?.minStep > 0 && broker?.minStepAmount > 0;
          const minStep = hasBrokerStep ? broker.minStep : card?.minPriceIncrement;
          const minStepAmount = hasBrokerStep ? broker.minStepAmount : card?.minPriceIncrementAmount;
          const fmtNum = (n) => n > 0 ? String(n) : '';
          setForm(f => ({
            ...f,
            lot: String(broker?.lot || card?.lot || 1),
            minStep: fmtNum(minStep),
            minStepAmount: fmtNum(minStepAmount),
            initialMargin: fmtNum(card?.initialMargin),
            initialMarginBuy: fmtNum(broker?.initialMarginBuy),
            initialMarginSell: fmtNum(broker?.initialMarginSell),
          }));
          const quote = stale ? 'цена последнего закрытия' : 'MOEX, задержка цены 15 мин';
          const marginMissing = !(card?.initialMargin > 0) && !(broker?.initialMarginBuy > 0 && broker?.initialMarginSell > 0);
          const missing = [!minStepAmount && 'рублёвая стоимость шага', marginMissing && 'ГО по обеим сторонам'].filter(Boolean);
          toast.success(missing.length ? `${ticker}: ${price} (${quote}). Проверьте ${missing.join(' и ')}` : `${ticker}: ${price} (${quote})`);
        } else {
          toast.success(stale
            ? `${ticker}: ${price} ₽ — рынок сейчас закрыт, это цена последнего закрытия`
            : `${ticker}: ${price} ₽ (MOEX, задержка 15 мин)`);
        }
        loadedTickerRef.current = ticker;
        setResolvedTicker(ticker);
      } else {
        // Тинькофф
        if (!tapi) { toast.error('Введите API-токен в настройках'); return; }
        let raw = instrumentType === 'stock'
          ? await tapi.getShareByTicker(ticker)
          : await tapi.getFutureByTicker(ticker);
        if (!raw) { toast.error(`Инструмент ${ticker} не найден`); return; }
        // ГО на покупку и продажу: если в ответе по инструменту его нет — берём отдельным запросом.
        if (instrumentType !== 'stock') raw = await tapi.withFuturesMargin(raw);
        const info = instrumentType === 'stock' ? parseShareInfo(raw) : parseFutureInfo(raw);
        const brokerSpec = instrumentType === 'future' ? parseBrokerFutureSpec(raw) : null;
        const missingBrokerSpec = brokerSpec && !(brokerSpec.minStep > 0 && brokerSpec.minStepAmount > 0
          && brokerSpec.initialMarginBuy > 0 && brokerSpec.initialMarginSell > 0);
        const card = missingBrokerSpec ? await fetchActiveFutureCard(ticker) : null;
        const hasBrokerStep = brokerSpec?.minStep > 0 && brokerSpec?.minStepAmount > 0;
        setInstrumentInfo(info);
        setMarginFromBroker(instrumentType !== 'stock' && (info.initialMarginOnBuy > 0 || info.initialMarginOnSell > 0));
        // Логотип пришёл в этом же ответе Т-Банка — кладём в общий кэш, чтобы Радар,
        // каталог и Журнал показывали его без обращения к Т-Банку сами.
        cacheLogo({ ticker, instrumentType, basicAsset: info.basicAsset, logoName: info.logoName });
        const price = await tapi.getLastPrice(info.figi);
        const fmtNum = (n) => n ? String(n).replace(',', '.') : '';
        setForm(f => ({
          ...f,
          entryPrice: (orderType === 'market' && price) ? String(price) : (isNewTicker && orderType === 'limit') ? '' : f.entryPrice,
          stopLoss: isNewTicker ? '' : f.stopLoss,
          takeProfit: isNewTicker ? '' : f.takeProfit,
          lot: String(info.lot || 1),
          minStep: fmtNum(brokerSpec ? (hasBrokerStep ? brokerSpec.minStep : card?.minPriceIncrement) : info.minPriceIncrement),
          minStepAmount: fmtNum(brokerSpec ? (hasBrokerStep ? brokerSpec.minStepAmount : card?.minPriceIncrementAmount) : info.minPriceIncrementAmount),
          // Т-Банк отдаёт ГО отдельно на покупку и на продажу; подставляется по направлению сделки.
          initialMargin: fmtNum(card?.initialMargin),
          initialMarginBuy: fmtNum(brokerSpec?.initialMarginBuy),
          initialMarginSell: fmtNum(brokerSpec?.initialMarginSell),
        }));
        if (price) toast.success(`${info.ticker}: ${price} ₽`);
        loadedTickerRef.current = ticker;
        setResolvedTicker(ticker);
      }
    } catch (e) {
      toast.error('Ошибка: ' + e.message);
    } finally {
      setLoadingPrice(false);
    }
  }, [tapi, form.ticker, instrumentType, priceSource, orderType]);

  // Switching the order type to "по рынку" implies "I want the market's price now" —
  // before this, the stale limit price silently stayed in the field until the trader
  // re-clicked «Загрузить» (real user report).
  const prevOrderTypeRef = useRef(orderType);
  useEffect(() => {
    const prev = prevOrderTypeRef.current;
    prevOrderTypeRef.current = orderType;
    if (prev === orderType || orderType !== 'market') return;
    if (!loadedTickerRef.current || loadedTickerRef.current !== (form.ticker || '').toUpperCase()) return;
    (async () => {
      try {
        if (priceSource === 'moex') {
          const price = await getMoexPrice(loadedTickerRef.current, instrumentType);
          if (price) set('entryPrice', String(price));
        } else if (tapi && instrumentInfo?.figi) {
          const price = await tapi.getLastPrice(instrumentInfo.figi);
          if (price) set('entryPrice', String(price));
        }
      } catch { /* цену обновим при следующем «Загрузить» */ }
    })();
  }, [orderType]); // eslint-disable-line react-hooks/exhaustive-deps

  // Stale analysis for a different ticker would be misleading — clear it as soon as the
  // trader edits the ticker field or switches instrument, so they never see SBER's
  // figures while looking at GAZP. Closing the panel too (not just wiping its data)
  // matters: leaving `taOpen` true with `taState.data` null used to render an empty
  // card with nothing in it — a blank patch of screen the trader couldn't explain
  // (real user report).
  useEffect(() => {
    setTaState({ loading: false, data: null, error: null });
    setTaLive(false);
    setTaOpen(false);
    formingKeysRef.current = new Set();
    taCacheRef.current = {}; // different instrument — every cached timeframe is stale now
  }, [form.ticker, instrumentType]);

  // Real user report 2026-08-17: switching just the analysis TIMEFRAME (same ticker,
  // same instrument) used to run through the reset above too, closing the panel and
  // jumping the page back up to the ticker field — jarring, since nothing about WHICH
  // instrument changed, only which timeframe of it. A timeframe switch still clears the
  // now-stale candles (M15 numbers must never linger under a D1 label) but leaves an
  // already-open panel open, showing its own loading state in place instead of
  // collapsing — the prefetch effect below fills the fresh data back in without the
  // trader needing to re-click or losing their scroll position.
  const prevTaTimeframeRef = useRef(taTimeframe);
  useEffect(() => {
    if (prevTaTimeframeRef.current === taTimeframe) return;
    prevTaTimeframeRef.current = taTimeframe;
    // Real user request 2026-08-17: cache each timeframe's result the first time it's
    // fetched (see taCacheRef above) so flipping BACK to one already viewed this
    // session is instant, no loading flash at all — only a genuinely never-seen
    // timeframe shows the spinner while the prefetch effect below fills it in.
    const cached = taCacheRef.current[analysisKey];
    setTaState(cached ? { loading: false, data: cached, error: null } : { loading: taOpen, data: null, error: null });
    setTaLive(false);
    formingKeysRef.current = new Set();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taTimeframe]);

  // Scrolls the analysis panel into view. Two effects, because the panel can open in
  // two different states: with the background prefetch above, the common case now is
  // that taState.data is ALREADY there the instant taOpen flips true (real user
  // report: this made the open feel abrupt instead of smooth) — nothing is going to
  // grow under the animation, so this can just be one clean smooth scroll straight to
  // the final position. If prefetch hasn't finished yet (data still null), the panel
  // opens on a loading spinner first — animating toward that tiny card while it's
  // about to grow a lot once data arrives would target a spot that's since drifted
  // and land wrong (the original bug this two-effect split fixed), so THAT case snaps
  // instantly to the spinner and lets the second effect do the smooth correction once
  // loading finishes and the DOM has reached its final height.
  const taPanelRef = useRef(null);
  useEffect(() => {
    if (!taOpen) return;
    const alreadyLoaded = !taState.loading && !!taState.data;
    taPanelRef.current?.scrollIntoView({ behavior: alreadyLoaded ? 'smooth' : 'auto', block: 'start' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taOpen]);
  useEffect(() => {
    if (taOpen && !taState.loading && taState.data) {
      taPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [taOpen, taState.loading, taState.data]);

  // If the trader loses their token, or a timeframe becomes unavailable for some other
  // reason, don't leave the selector pointed at a now-invalid choice.
  useEffect(() => {
    if (!taTimeframeOptions.some((tf) => tf.key === taTimeframe)) setTaTimeframe(DEFAULT_TIMEFRAME);
  }, [taTimeframeOptions, taTimeframe]);

  // Identity of the candles this taState currently holds — lets a later call tell
  // "I already have this exact ticker+timeframe+instrument loaded" from "this is
  // stale, go fetch." Without it, opening the panel the first time on a given
  // timeframe always showed a loading flash before snapping (jarring — real user
  // report, caught on slow-motion video); the background prefetch below fills this
  // in ahead of time so the click usually finds it already warm.
  const loadedAnalysisKeyRef = useRef(null);
  const analysisKey = `${(form.ticker || '').toUpperCase()}|${instrumentType}|${taTimeframe}`;

  // `silent` is true for background prefetching and live-polling ticks — those
  // shouldn't flash the loading spinner or steal focus by (re)opening the panel;
  // only the first, manual click does that. `force` skips the "already have this"
  // cache check — real user report 2026-08-17: «Подставить по стратегии» used
  // whatever ATR/уровни were already on screen even if the price had since moved on,
  // computing a stop/take from stale data. It now force-refreshes first (see that
  // button's handler below) instead of trusting a snapshot that might be minutes old.
  // Returns the freshly computed `{indicators, patterns, marketContext, candles}` (or
  // the cached one, or null) so a caller can use it directly — reading `taState.data`
  // right after calling this would still see the OLD value, since setState doesn't
  // apply mid-function.
  const loadAnalysis = async (silent = false, force = false) => {
    if (!form.ticker) { if (!silent) toast.error('Введите тикер'); return null; }
    const key = analysisKey;
    if (!force && loadedAnalysisKeyRef.current === key && taState.data && !taState.loading) {
      // Already have exactly this — a manual click just opens/scrolls to it instead
      // of re-fetching and flashing "Загружаем свечи..." for data already on screen.
      if (!silent) setTaOpen(true);
      return taState.data;
    }
    // A DIFFERENT timeframe than what's currently in taState, but one already fetched
    // earlier this session — instant from cache, no spinner, no network call.
    if (!force && taCacheRef.current[key]) {
      const cached = taCacheRef.current[key];
      setTaState({ loading: false, data: cached, error: null });
      loadedAnalysisKeyRef.current = key;
      if (!silent) setTaOpen(true);
      return cached;
    }
    if (!silent) { setTaOpen(true); setTaState({ loading: true, data: null, error: null }); }
    try {
      const now = new Date();
      const candles = await fetchDailyCandles({
        ticker: form.ticker.toUpperCase(),
        instrumentType,
        toDate: now,
        tinkoffToken: userProfile?.tinkoffToken,
        timeframe: taTimeframe,
      });
      const indicators = computeIndicatorsAtEntry(candles, now);
      const patterns = computePatternsAtEntry(candles, now, { timeframeMinutes: TIMEFRAMES[taTimeframe]?.minutes });
      const marketContext = computeMarketContextAtEntry(candles, now);
      if (!indicators) throw new Error('Нет исторических свечей по этому тикеру');
      const freshData = { indicators, patterns, marketContext, candles };
      setTaState({ loading: false, data: freshData, error: null });
      setTaUpdatedAt(new Date());
      loadedAnalysisKeyRef.current = key;
      taCacheRef.current[key] = freshData;
      diffFormingStatuses(patterns);
      return freshData;
    } catch (e) {
      // Real bug caught live 2026-08-17: this used to only update taState on a NON-
      // silent failure, leaving loading:true forever whenever a silent background
      // fetch (e.g. the timeframe-switch prefetch below) threw — invisible before,
      // because the panel used to close outright on timeframe change; now that it
      // stays open and shows its own loading spinner in place (see the taTimeframe
      // effect above), a silently-swallowed error left that spinner stuck spinning
      // with no way out. Always clear the spinner; only the intrusive toast stays
      // silent — the in-panel error text is fine to show since the trader IS looking
      // at this panel right now if it's open.
      setTaState({ loading: false, data: null, error: e.message || 'Не удалось загрузить данные' });
      return null;
    }
  };

  // Quietly fetches the currently-selected timeframe's analysis as soon as a ticker
  // resolves (loadInstrument success — tracked via resolvedTicker state, not just the
  // ref, so this effect can react to it) or the timeframe selector changes — so by the
  // time the trader actually clicks «Технический анализ», it's already warm and opens
  // in one smooth motion instead of loading-then-jumping (real user report, caught on
  // slow-motion video: first open on a given timeframe was visibly janky, second was
  // smooth — because the second one hit the browser's own cache indirectly; this makes
  // the FIRST open behave like the second). Only the ONE currently-selected timeframe,
  // not all five — prefetching every timeframe up front would fire off 4 API calls
  // nobody asked for on every ticker load.
  useEffect(() => {
    if (resolvedTicker && resolvedTicker === (form.ticker || '').toUpperCase()) {
      loadAnalysis(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedTicker, taTimeframe]);

  // Compares this poll's forming candidates against the last poll's (by `levelPrice`,
  // since a pattern's own price is the only stable identity across time) and toasts on
  // the two transitions a trader actually cares about: a forming setup just confirmed,
  // or it just fell apart. "Still forming, nothing new" produces no notification — that
  // would be noise on every single poll.
  const diffFormingStatuses = (patterns) => {
    const candidates = patterns?.candidates || [];
    const nowForming = new Set(candidates.filter((c) => c.status === 'forming' && c.levelPrice != null)
      .map((c) => `${c.pattern}-${c.levelPrice.toFixed(2)}`));
    const nowConfirmedKeys = new Set(candidates.filter((c) => c.status === 'confirmed' && c.levelPrice != null)
      .map((c) => `${c.pattern}-${c.levelPrice.toFixed(2)}`));

    for (const prevKey of formingKeysRef.current) {
      if (nowForming.has(prevKey)) continue; // still forming, nothing to report
      const [pattern] = prevKey.split('-');
      const label = PATTERN_LABELS[pattern] || pattern;
      if ([...nowConfirmedKeys].some((k) => k.startsWith(pattern))) {
        toast.success(`Сетап «${label}» подтвердился`);
      } else {
        toast(`Сетап «${label}» отменился — цена ушла дальше`);
      }
    }
    formingKeysRef.current = nowForming;
  };

  // Live polling for the technical-analysis panel — separate from the price
  // autorefresh below (that one's about the trade price, this one's about pattern
  // status). Poll interval scales with the chosen timeframe: no point re-checking
  // daily candles every 30 seconds, and M5 needs to be checked far more often than D1
  // for "forming" status to mean anything. Only runs while this tab is open — a known,
  // already-discussed limitation (real push notifications need a server, later).
  useEffect(() => {
    if (!taLive || !form.ticker) return;
    const minutes = TIMEFRAMES[taTimeframe]?.minutes || 1440;
    const intervalMs = Math.max(30000, Math.min(600000, minutes * 10000));
    const interval = setInterval(() => loadAnalysis(true), intervalMs);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taLive, form.ticker, instrumentType, taTimeframe]);

  // Автообновление (только Тинькофф + рыночная)
  useEffect(() => {
    if (!tapi || !instrumentInfo?.figi || priceSource !== 'tinkoff' || orderType !== 'market') return;
    const interval = setInterval(async () => {
      try {
        const price = await tapi.getLastPrice(instrumentInfo.figi);
        if (price) setForm(f => ({ ...f, entryPrice: String(price) }));
      } catch {}
    }, 30000);
    return () => clearInterval(interval);
  }, [tapi, instrumentInfo, priceSource, orderType]);

  // Сохранение в журнал
  // overrides — используются, когда сделка попадает в Журнал не по плану из формы, а по
  // РЕАЛЬНО исполненной заявке брокера (кнопка «Купить сразу»): цена и объём приходят от
  // брокера, а не из того, что трейдер напланировал в Калькуляторе. Без этого механизма
  // «Купить сразу» отправляла заявку, а Журнал о ней ничего не знал — надо было заводить
  // сделку заново руками, переписывая ту же цену, что приложение уже точно знает.
  const handleSaveToJournal = async (overrides = {}) => {
    if (!user || !displayResult) return;
    setSavingTrade(true);
    try {
      const deposit = parseFloat(form.depositSize) || 0;
      const openedAtDate = overrides.openedAtDate || new Date(openedAt);
      const entryPriceFinal = overrides.entryPrice ?? parseFloat(form.entryPrice);
      const volumeFinal = overrides.volume ?? effectiveContracts;
      const savedTickerForAsk = (form.ticker || instrumentInfo?.ticker || '').toUpperCase();
      const savedDirForAsk = activeDirection || displayResult.direction;
      const savedRef = await addTrade(user.uid, {
        ticker: form.ticker || instrumentInfo?.ticker || '',
        date: openedAtDate.toISOString().split('T')[0],
        openedAt: openedAtDate.toISOString(),
        status: overrides.status || 'open',
        direction: activeDirection || displayResult.direction,
        entryPrice: entryPriceFinal,
        // Задуманная цена входа остаётся отдельно от того, по чему реально исполнилось —
        // так «разбор сделки» сможет честно сравнить план с фактом, а не подменить один
        // другим.
        intendedEntryPrice: parseFloat(form.entryPrice) || null,
        exitPrice: null,
        stopLoss: parseFloat(form.stopLoss) || null,
        // true — число выше не заявка на выход, а ATR-порог только для расчёта объёма
        // (у стратегии стоп сознательно выключен). Сопровождение должно вести сделку
        // следящим выходом, а не закрывать её по касанию этой цены.
        stopIsSizingOnly: stopIsSizingOnly || undefined,
        takeProfit: parseFloat(form.takeProfit) || null,
        volume: volumeFinal,
        lot: parseFloat(form.lot) || 1,
        // Without instrumentType/isFuture the Journal treats every Calculator trade as a
        // stock — futures then look up candles on the shares board and show "нет
        // исторических свечей" (real user report). Contract specs ride along so closing
        // the trade later can convert points to rubles without re-fetching them.
        instrumentType,
        isFuture: instrumentType === 'future',
        minStep: parseFloat(form.minStep) || null,
        minStepAmount: parseFloat(form.minStepAmount) || null,
        // Плечо и ГО на момент открытия — подписываются в Журнале, Сопровождении и отчёте: ГО у контракта потом меняется, а то, с каким
        // плечом сделка открывалась, должно остаться как было. Плечо считается по ФАКТИЧЕСКОЙ цене входа (при проскальзывании она другая).
        ...(instrumentType === 'future' && displayResult.marginPerContract > 0 ? {
          marginPerContract: displayResult.marginPerContract,
          marginSide: displayResult.marginSide || null,
          marginSource: form.initialMargin ? 'manual' : (marginFromBroker ? 'tbank' : 'moex'),
          leverageAtEntry: leverageValue(leverageOf(entryPriceFinal * (displayResult.rubPerPoint || 0), displayResult.marginPerContract)),
        } : {}),
        // Комиссия из плана верна только для ПЛАНОВОЙ цены/объёма — если заявка
        // исполнилась по другой цене (проскальзывание) или по другому объёму (частичное
        // исполнение), пересчитываем на реальных числах той же формулой.
        // Сюда пишется только уже уплаченное — комиссия ВХОДА по фактической цене и объёму, до копеек; комиссию выхода
        // добавит закрытие. Раньше писалась комиссия «за круг» (и закрытие прибавляло её второй раз), а при исполнении
        // по другой цене она считалась как «цена × лот» — для фьючерсов неверно.
        commission: sideCommission(
          { instrumentType, lot: parseFloat(form.lot) || 1, minStep: parseFloat(form.minStep) || 0, minStepAmount: parseFloat(form.minStepAmount) || 0 },
          entryPriceFinal, volumeFinal, parseFloat(form.commissionRate) || 0.0005,
        ),
        entryCommissionIncluded: true,
        // Firestore не принимает undefined как значение поля — null, а не пропуск ключа.
        commissionRate: parseFloat(form.commissionRate) || null,
        depositSize: deposit,
        depositPercent: deposit > 0 ? Math.round((displayResult.riskAmount / deposit) * 100 * 10) / 10 : 0,
        rr: displayResult.rr,
        pnl: null,
        setup: journalExtra.setup,
        emotion: journalExtra.emotion,
        notes: journalExtra.notes,
        source: overrides.source || 'calculator',
        // Заявка, которой открыта сделка, — чтобы позже можно было найти её в истории
        // операций брокера, а не только в журнале приложения.
        ...(overrides.orderId ? { orderId: overrides.orderId, orderAccountId: overrides.orderAccountId || null } : {}),
        // Заявка принята, но ещё не исполнена: в Журнале она лежит как «ждёт исполнения», а статус
        // у брокера приложение проверяет само (services/pendingOrders.js).
        ...(overrides.pendingOrder ? { pendingOrder: overrides.pendingOrder } : {}),
        orderType,
        // The timeframe the trader was actually analysing on when they opened the trade —
        // the Journal's auto-timeframe uses this over its duration-based guess.
        entryTimeframe: taTimeframe || null,
        // How well the trade matched the trader's own strategy at the moment they hit
        // "В журнал" — the checklist itself (StrategyChecklist) already computes this
        // live but never persisted it anywhere, so there was no way to later ask "did
        // trades with a higher match rate actually do better for me." Recorded as a
        // plain snapshot (passed/total/%), not tied to which strategy version made it —
        // if the strategy changes later this still reflects what was true at entry.
        strategyMatchAtEntry: strategyResult?.total
          ? { passed: strategyResult.passed, total: strategyResult.total, percent: Math.round((strategyResult.passed / strategyResult.total) * 100) }
          : null,
        // Какой именно стратегией открыта сделка. Раньше сохранялось только совпадение
        // (сколько условий из скольких), но не сама стратегия — и «Сопровождение», где
        // можно переключать стратегию ведения, не могло сказать, совпадает ли она с той,
        // по которой в сделку заходили. Старые сделки этих полей не имеют — интерфейс
        // просто молчит, а не выдумывает.
        entryStrategyId: activeStrategy?.id || null,
        entryStrategyName: activeStrategy?.name || null,
      });
      toast.success(overrides.status === 'pending'
        ? 'Заявка ждёт исполнения — записана в Журнал с пометкой, приложение само проверит её'
        : overrides.source === 'order'
          ? `Заявка исполнена и записана в Журнал: ${volumeFinal} × ${entryPriceFinal}`
          : 'Сделка открыта в журнале');
      setShowJournalModal(false);
      // Журнал решений: короткий вопрос «почему вошли?». Выключается в Настройках; вместе с ним
      // подгружаем открытые бумажные сигналы по этому тикеру и направлению — вход можно привязать к ним.
      if (userProfile?.decisionPrompt !== false && savedRef?.id && overrides.status !== 'pending') {
        getOpenPaperTrades(user.uid).catch(() => []).then((list) => {
          const papers = (list || []).filter((p) => String(p.ticker || '').toUpperCase() === savedTickerForAsk
            && (p.direction === 'short' ? 'short' : 'long') === savedDirForAsk);
          setDecisionAsk({ tradeId: savedRef.id, ticker: savedTickerForAsk, direction: savedDirForAsk, papers });
        });
      }
      setJournalExtra({ setup: '', emotion: '', notes: '' });
      // The draft is meant to survive navigating away mid-plan (Журнал and back) — not
      // to outlive the plan actually being acted on. Leaving yesterday's ticker/SL/TP
      // sitting in the form after it's already a real trade in the journal read as the
      // app forgetting to clean up after itself (real user report).
      try { accountStorage(user?.uid, CALC_DRAFT_KEY, true).clear(); } catch { /* ignore */ }
      setForm(f => ({
        ...f, ticker: '', entryPrice: '', stopLoss: '', takeProfit: '',
        initialMargin: '', initialMarginBuy: '', initialMarginSell: '', minStep: '1', minStepAmount: '', lot: '1',
      }));
      setInstrumentInfo(null);
      setMarginFromBroker(false);
      setForcedDir(null);
      setManualContracts('');
      loadedTickerRef.current = null;
      setResolvedTicker(null);
      setTaOpen(false);
      setTaState({ loading: false, data: null, error: null });
    } catch (e) {
      toast.error('Ошибка сохранения: ' + e.message);
    } finally {
      setSavingTrade(false);
    }
  };

  // Заявка исполнилась «Купить сразу» → сразу пишем в Журнал по РЕАЛЬНОЙ цене и объёму
  // из ответа брокера, а не по тому, что было напланировано в форме. Раньше это было
  // отдельным ручным шагом («заведите сделку как обычно») — то самое «непонятно,
  // фиксируем ли мы сделку в реальности или просто в журнале», о чём говорил трейдер.
  const handleOrderPlaced = (res) => {
    const lotsExecuted = res?.order?.lotsExecuted;
    const executedPrice = res?.order?.executedPrice;
    if (lotsExecuted > 0 && executedPrice != null) {
      handleSaveToJournal({
        entryPrice: executedPrice,
        volume: lotsExecuted,
        openedAtDate: new Date(),
        source: 'order',
        orderId: res?.order?.orderId || null,
        orderAccountId: res?.preview?.accountId || null,
      });
    }
    // Заявка не исполнилась мгновенно (висящая лимитная): позиции ещё нет, поэтому «открыто по цене
    // X» писать нельзя. Вместо этого в Журнал кладётся запись со статусом «ждёт исполнения» и
    // номером заявки — приложение само проверит у брокера, чем она кончилась, и превратит её в
    // открытую сделку (или пометит «не исполнена»).
    else if (res?.order?.orderId) {
      handleSaveToJournal({
        status: 'pending',
        entryPrice: res?.preview?.price ?? parseFloat(form.entryPrice),
        volume: res?.preview?.lots ?? effectiveContracts,
        openedAtDate: new Date(),
        source: 'order',
        orderId: res.order.orderId,
        orderAccountId: res?.preview?.accountId || null,
        pendingOrder: {
          orderId: res.order.orderId,
          accountId: res?.preview?.accountId || null,
          lots: res?.preview?.lots ?? null,
          price: res?.preview?.price ?? null,
          orderType: res?.preview?.orderType || orderType,
          placedAt: new Date().toISOString(),
        },
      });
    }
  };

  const handleJournalClick = () => {
    // Анимация
    setJournalAnim(true);
    setTimeout(() => setJournalAnim(false), 700);
    // Если настройка "запрашивать" включена (по умолчанию) — модалка
    if (userProfile?.askJournalExtra === true) {
      setShowJournalModal(true);
    } else {
      handleSaveToJournal();
    }
  };

  return (
    <div className="page">
      <style>{`
        input[type=number]::-webkit-outer-spin-button,
        input[type=number]::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
        input[type=number] { -moz-appearance: textfield; }
        .btn-ai-hover { transition: transform 0.2s, box-shadow 0.2s; }
        .btn-ai-hover:hover { transform: translateY(-2px); box-shadow: 0 8px 20px color-mix(in srgb, var(--accent-primary) 40%, transparent); }
        @keyframes flyToJournal {
          0%   { transform: scale(1) translate(0, 0); opacity: 1; }
          30%  { transform: scale(1.3) translate(-5px, -8px); opacity: 1; }
          100% { transform: scale(0.2) translate(-120px, 40px); opacity: 0; }
        }
        .journal-fly { animation: flyToJournal 0.7s cubic-bezier(0.4, 0, 0.2, 1) forwards; display:inline-block; }
        .calc-modal-overlay {
          position:fixed;inset:0;background:rgba(0,0,0,0.7);backdrop-filter:blur(8px);
          -webkit-backdrop-filter:blur(8px);
          z-index:1000;display:flex;align-items:center;justify-content:center;
          padding:20px; overflow-y:auto;
        }
        .calc-modal {
          background:var(--bg-surface);border:1px solid var(--border-medium);
          border-radius:24px;padding:28px;width:100%;max-width:520px;
          max-height:calc(100vh - 40px); overflow-y:auto;
          animation:modalPop 0.25s cubic-bezier(0.16,1,0.3,1);
          margin:auto;
        }
        @keyframes modalPop { from{transform:scale(0.95);opacity:0} to{transform:scale(1);opacity:1} }
      `}</style>

      <div className="page-header">
        <h1 className="page-title">Калькулятор сделки</h1>
        <p className="page-subtitle">Автоматический расчёт параметров позиции</p>
      </div>

      {/* Тип инструмента */}
      <div style={{display:'flex', gap:8, marginBottom:16, flexWrap:'wrap'}}>
        {[['future','Фьючерс'],['stock','Акция']].map(([val, label]) => (
          <button key={val}
            className={val === instrumentType ? 'btn btn-primary' : 'btn btn-secondary'}
            onClick={() => {
              setInstrumentType(val);
              setManualContracts('');
              setInstrumentInfo(null);
              setMarginFromBroker(false);
              setForcedDir(null);
              setForm(f => ({ ...f, ticker:'', entryPrice:'', stopLoss:'', takeProfit:'', initialMargin:'', initialMarginBuy:'', initialMarginSell:'', minStep:'1', minStepAmount:'', lot:'1' }));
            }}
          >{label}</button>
        ))}

        {/* Разделитель */}
        <div style={{width:1, background:'var(--border-subtle)', margin:'0 4px'}}/>

        {/* Источник цены */}
        {[['tinkoff','Т-Инвестиции'],['moex','MOEX']].map(([val, label]) => (
          <button key={val}
            className={val === priceSource ? 'btn btn-secondary' : 'btn btn-ghost'}
            style={{fontSize:13, border: val === priceSource ? '1px solid var(--accent-primary)' : undefined, color: val === priceSource ? 'var(--accent-primary)' : undefined}}
            // Switching source used to wipe the entry price and force a limit order —
            // meant to avoid a stale Tinkoff quote bleeding into a MOEX calc, but it
            // broke the whole plan the trader had just built (real user report: "расчёт
            // слетает"). Just switch the source; «Загрузить» already refreshes the price
            // from wherever's now selected, same as changing the ticker does.
            onClick={() => setPriceSource(val)}
          >{label}</button>
        ))}
      </div>

      {priceSource === 'moex' && (
        <div style={{background:'rgba(245,158,11,0.1)',border:'1px solid rgba(245,158,11,0.3)',borderRadius:10,padding:'8px 14px',marginBottom:16,fontSize:12,color:'var(--gold)'}}>
          MOEX: цена с задержкой ~15 минут. Работает без токена Т-Инвестиций. Для фьючерсов шаг цены подтягивается автоматически (если контракт сейчас торгуется), иначе вводится вручную. ГО берётся у Т-Банка, если в Настройках сохранён токен; без токена — биржевое (у брокера оно обычно выше), и это подписано.
        </div>
      )}

      <div className="calc-layout">
        <div className="calc-input-panel">
          <div className="card">
            {/* Инструмент */}
            <div className="calc-section-title">Инструмент</div>
            <div className="input-group" style={{marginBottom:12}}>
              <label className="input-label">Тикер</label>
              <div style={{display:'flex', gap:8}}>
                <input className="input" value={form.ticker}
                  onChange={e => handleTickerChange(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && loadInstrument()}
                  placeholder={instrumentType === 'future' ? 'SRZ6, IMOEXF...' : 'VTBR, SBER...'}
                  style={{flex:1}} />
                <button className="btn btn-secondary" onClick={loadInstrument} disabled={loadingPrice} style={{whiteSpace:'nowrap'}}>
                  {loadingPrice ? <div className="spinner" style={{width:14,height:14}}/> : <Icon name="refresh" size={14} />} Загрузить
                </button>
              </div>
            </div>
            {instrumentInfo && (
              <div className="instrument-info" style={{display:'flex', alignItems:'center', gap:8, flexWrap:'wrap'}}>
                <InstrumentIcon ticker={instrumentInfo.ticker} logoUrl={logoUrlFromName(instrumentInfo.logoName)} size={22} />
                <span className="badge badge-purple">{instrumentInfo.ticker}</span>
                <span className="text-sm text-secondary">{instrumentInfo.name}</span>
                {instrumentInfo.isShare
                  ? <span className="text-xs text-muted">Акция MOEX</span>
                  : instrumentInfo.expirationDate && (
                    <span className="text-xs text-muted">
                      {/* Not new Date(...).toLocaleDateString() — a date-only ISO string
                          parses as UTC midnight, and any browser west of Greenwich shows
                          the day before once shifted to local time (caught live: showed
                          "31.12.2099" instead of the exchange's actual "01.01.2100").
                          Reading the YYYY-MM-DD digits directly sidesteps timezone
                          conversion entirely — shown as-is, including for perpetual
                          futures, since MOEX itself publishes this date openly (user
                          call: don't hide exchange-published data, even if it reads
                          as a formality for a contract that never really expires). */}
                      Экспирация: {(() => {
                        const m = String(instrumentInfo.expirationDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
                        return m ? `${m[3]}.${m[2]}.${m[1]}` : new Date(instrumentInfo.expirationDate).toLocaleDateString('ru-RU');
                      })()}
                    </span>
                  )
                }
                {priceSource === 'tinkoff' && orderType === 'market' && (
                  <span className="text-xs" style={{color:'var(--green)'}}>авто 30с</span>
                )}
              </div>
            )}
            {/* Отдельная, менее нагруженная кнопка — технический анализ не относится
                к загрузке цены, поэтому не толпится рядом с ней */}
            <div style={{display:'flex', gap:6, marginTop:10, flexWrap:'wrap'}}>
              {taTimeframeOptions.map((tf) => (
                <button key={tf.key}
                  onClick={() => setTaTimeframe(tf.key)}
                  style={{
                    padding:'4px 10px', borderRadius:8, fontSize:11, fontFamily:'inherit', cursor:'pointer',
                    border: `1px solid ${taTimeframe === tf.key ? 'var(--accent-primary)' : 'var(--border-subtle)'}`,
                    background: taTimeframe === tf.key ? 'color-mix(in srgb, var(--accent-primary) 12%, transparent)' : 'transparent',
                    color: taTimeframe === tf.key ? 'var(--accent-primary)' : 'var(--text-muted)',
                  }}
                >{tf.label}</button>
              ))}
              {!hasTinkoffToken && (
                <span className="text-xs text-muted" style={{alignSelf:'center'}} title="М5 и М15 доступны только с токеном Т-Инвестиций (Настройки)">
                  М5/М15 — нужен токен
                </span>
              )}
            </div>
            <div style={{display:'flex', gap:6, marginTop:6}}>
              <button
                onClick={() => loadAnalysis()}
                disabled={taState.loading}
                style={{
                  flex:1, padding:'9px 14px',
                  background:'transparent', border:'1px dashed var(--border-medium)',
                  borderRadius:10, color:'var(--text-secondary)',
                  fontFamily:'inherit', fontSize:13, cursor:'pointer',
                  display:'flex', alignItems:'center', justifyContent:'center', gap:6,
                  transition:'all 0.15s',
                }}
                onMouseEnter={e => { e.currentTarget.style.borderColor = 'var(--accent-primary)'; e.currentTarget.style.color = 'var(--accent-primary)'; }}
                onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--border-medium)'; e.currentTarget.style.color = 'var(--text-secondary)'; }}
              >
                {taState.loading ? <div className="spinner" style={{width:13,height:13}}/> : <Icon name="chart" size={14} />} Технический анализ по тикеру
              </button>
              <button
                onClick={() => setTaLive((v) => !v)}
                disabled={!form.ticker}
                title={taLive ? 'Остановить автообновление' : 'Включить автообновление панели (пока открыта эта вкладка браузера)'}
                style={{
                  padding:'9px 12px', borderRadius:10, cursor: form.ticker ? 'pointer' : 'not-allowed',
                  border: `1px solid ${taLive ? 'var(--red)' : 'var(--border-medium)'}`,
                  background: taLive ? 'rgba(239,68,68,0.12)' : 'transparent',
                  color: taLive ? 'var(--red)' : 'var(--text-secondary)',
                  fontFamily:'inherit', fontSize:13, fontWeight:600, whiteSpace:'nowrap',
                }}
              >
                {taLive ? 'Live' : 'Live'}
              </button>
            </div>
            {taLive && (
              <div className="text-xs text-muted" style={{marginTop:6}}>
                Автообновление включено — работает, пока эта вкладка браузера открыта.
                {taUpdatedAt && (
                  <span style={{color:'var(--green)', marginLeft:6}}>
                    Обновлено в {taUpdatedAt.toLocaleTimeString('ru-RU', {hour:'2-digit', minute:'2-digit', second:'2-digit'})}
                  </span>
                )}
              </div>
            )}

            <div className="divider" />

            {/* Тип заявки */}
            <div className="calc-section-title">Тип заявки</div>
            <div style={{display:'flex', gap:8, marginBottom:16}}>
              {[['market','По рынку'],['limit','Лимитная']].map(([val, label]) => (
                <button key={val}
                  className={val === orderType ? 'btn btn-primary' : 'btn btn-secondary'}
                  style={{flex:1, fontSize:13}}
                  onClick={() => {
                    setOrderType(val);
                    if (val === 'limit') set('entryPrice', '');
                  }}
                >{val === 'market' ? <Icon name="bolt" size={14} /> : <Icon name="target" size={14} />} {label}</button>
              ))}
            </div>
            {orderType === 'limit' && (
              <div style={{background:'color-mix(in srgb, var(--accent-primary) 8%, transparent)',border:'1px solid color-mix(in srgb, var(--accent-primary) 20%, transparent)',borderRadius:10,padding:'8px 14px',marginBottom:12,fontSize:12,color:'var(--accent-primary)'}}>
                Лимитная: введите цену по которой хотите войти. Расчёт ведётся от неё.
              </div>
            )}

            <div className="divider" />

            {/* Направление */}
            <div className="calc-section-title">Направление</div>
            <div style={{display:'flex', gap:8, marginBottom:16}}>
              <button className="btn" style={{flex:1,
                background: activeDirection === 'long' ? 'linear-gradient(135deg,#10b981,#059669)' : 'var(--bg-surface-2)',
                color: activeDirection === 'long' ? '#fff' : 'var(--text-secondary)',
                border: activeDirection === 'long' ? 'none' : '1px solid var(--border-medium)',
                fontWeight:600, transition:'all 0.2s'}}
                onClick={() => setForcedDir('long')}
              >↑ Лонг</button>
              <button className="btn" style={{flex:1,
                background: activeDirection === 'short' ? 'linear-gradient(135deg,#ef4444,#dc2626)' : 'var(--bg-surface-2)',
                color: activeDirection === 'short' ? '#fff' : 'var(--text-secondary)',
                border: activeDirection === 'short' ? 'none' : '1px solid var(--border-medium)',
                fontWeight:600, transition:'all 0.2s'}}
                onClick={() => setForcedDir('short')}
              >↓ Шорт</button>
            </div>

            <div className="divider" />

            {/* Цены */}
            <div className="calc-section-title">Цены</div>
            <div style={{display:'grid', gridTemplateColumns:'1fr 1fr 1fr', gap:10, marginBottom:16}}>
              <div className="input-group">
                <label className="input-label">
                  {orderType === 'limit' ? 'Цена заявки' : 'Цена входа'}
                </label>
                <input className="input" type="number" value={form.entryPrice}
                  onChange={e => set('entryPrice', e.target.value)}
                  placeholder={orderType === 'limit' ? 'Ваша цена' : '0'}
                  style={{borderColor: orderType === 'limit' ? 'color-mix(in srgb, var(--accent-primary) 50%, transparent)' : undefined}} />
              </div>
              <div className="input-group">
                <label className="input-label">
                  Стоп-лосс
                  {stopIsSizingOnly && form.stopLoss && (
                    <span className="text-xs" style={{fontWeight:400, color:'var(--gold)'}} title="Это не заявка на выход — у стратегии стоп сознательно выключен, здесь только ATR-порог для расчёта объёма. Сделку закрывает следящий выход.">
                      {' '}(только для объёма)
                    </span>
                  )}
                </label>
                <input className="input" type="number" value={form.stopLoss}
                  onChange={e => { set('stopLoss', e.target.value); setStopIsSizingOnly(false); }}
                  placeholder="0" />
              </div>
              <div className="input-group">
                <label className="input-label">Тейк-профит</label>
                <input className="input" type="number" value={form.takeProfit} onChange={e => set('takeProfit', e.target.value)} placeholder="0" />
              </div>
            </div>

            {/* Not auto-filled on load — the trader deliberately kept stop/take fully
                manual ("слишком индивидуальная штука"). This button offers the active
                strategy's saved exit rule as a starting number without touching the
                field until asked; % и ATR compute instantly from entryPrice, "у уровня"
                needs the тех.анализ panel loaded first (real EMA200/S-R data, not a
                guess), and "сигнал"/"время" rules have no price at all — explained, not
                silently skipped. */}
            {activeStrategy?.exitRules && form.entryPrice && activeDirection && (
              <div style={{marginBottom:16}}>
                <button type="button" className="btn btn-secondary btn-sm" disabled={taState.loading} onClick={async () => {
                  const entry = parseFloat(form.entryPrice);
                  const rules = activeStrategy.exitRules;
                  const needsLiveData = rules.stopType === 'atr' || rules.takeType === 'atr' || rules.stopType === 'level' || rules.takeType === 'level';
                  // Real user report 2026-08-17: this used to trust whatever ATR/уровни
                  // were already sitting in taState.data, even if the trader had been
                  // looking at this window for a while and the price had since moved —
                  // stop/take got computed from a stale snapshot. Force a fresh fetch
                  // right before computing (silent — no need to reopen/scroll the panel
                  // just because this button was clicked) instead of trusting old data.
                  let liveData = taState.data;
                  if (needsLiveData) {
                    liveData = await loadAnalysis(true, true);
                    if (!liveData) {
                      toast.error('Не удалось обновить технический анализ — ATR и уровни считаются оттуда');
                      return;
                    }
                  }
                  const priceCtx = { atr: liveData?.indicators?.atr14 ?? null, patterns: liveData?.patterns ?? null };
                  const stopPrice = computeStopPrice(activeDirection, entry, rules, priceCtx);
                  const takePrice = computeTakePrice(activeDirection, entry, rules, priceCtx);
                  // У стратегии стоп может быть сознательно выключен (проверено: без стопа
                  // + следящий выход заметно лучше классики). Раньше в этом случае поле
                  // просто оставалось пустым с формулировкой «не задан в стратегии» — и
                  // объём по риску посчитать было нечем. Теперь если реального стопа нет,
                  // но включён следящий выход, берём тот же ATR-порог, что он считает сам
                  // себе (computeRiskStopPrice), и явно помечаем: это число ТОЛЬКО для
                  // расчёта объёма, сделку закрывает следящий выход, а не эта цена —
                  // stopIsSizingOnly не даёт Сопровождению принять её за настоящий стоп.
                  const riskStopPrice = stopPrice ?? computeRiskStopPrice(activeDirection, entry, rules, priceCtx);
                  const notes = [];
                  // A plain `.`-decimal string, NOT formatNumber()'s ru-RU-locale output
                  // (comma decimal, non-breaking-space thousands) — an <input type="number">
                  // silently blanks itself on an invalid string like "2 646,00" (real bug
                  // caught live: toast said the number computed, the field stayed empty).
                  if (riskStopPrice != null) {
                    set('stopLoss', riskStopPrice.toFixed(2));
                    setStopIsSizingOnly(stopPrice == null);
                    if (stopPrice == null) notes.push('стоп: у стратегии выключен — подставлен ATR-порог только для расчёта объёма, закрывает сделку следящий выход');
                  } else {
                    setStopIsSizingOnly(false);
                    notes.push(`стоп: ${rules.stopType === 'none' ? 'ни стопа, ни следящего выхода нет — риск посчитать нечем' : `«${exitTypeLabel(rules.stopType, rules.stopLevelSource)}» — нет фиксированной цены`}`);
                  }
                  if (takePrice != null) { set('takeProfit', takePrice.toFixed(2)); }
                  else notes.push(`тейк: ${rules.takeType === 'none' ? 'не задан в стратегии' : `«${exitTypeLabel(rules.takeType, rules.takeLevelSource)}» — нет фиксированной цены`}`);
                  if (riskStopPrice == null && takePrice == null) toast.error('Ни для стопа, ни для тейка нет числа: ' + notes.join('; '));
                  else if (notes.length) toast(`Подставлено частично — ${notes.join('; ')}`, { icon: 'ℹ' });
                  else toast.success('Стоп/тейк подставлены по стратегии — можно поправить руками');
                }}>
                  Подставить по стратегии «{activeStrategy.name}»
                </button>
              </div>
            )}

            <div className="divider" />

            {/* Управление риском */}
            <div className="calc-section-title">Управление риском</div>
            <div className="calc-grid-2" style={{marginBottom:16}}>
              <div className="input-group">
                <label className="input-label">
                  {basketCapital ? 'Капитал корзины (₽)' : 'Депозит (₽)'}
                </label>
                <input className="input" type="number" value={form.depositSize} onChange={e => set('depositSize', e.target.value)} />
                {/* Без этой подписи трейдер увидел бы в поле сумму меньше своего депозита
                    и решил, что приложение потеряло деньги — ровно та же путаница, из-за
                    которой поле вообще стали заполнять живым балансом. */}
                {basketCapital && (
                  <div className="input-hint">
                    Портфельный режим: доля стратегии «{activeStrategy?.name || 'активная'}»
                    ({basketCapital.sharePct}% счёта). Риск считается от неё, а не от всего депозита.
                  </div>
                )}
              </div>
              <div className="input-group">
                <label className="input-label">Риск на сделку (%)</label>
                <div className="input-prefix">
                  <span className="input-prefix-text">%</span>
                  <input className="input" type="number" value={form.riskPercent} onChange={e => set('riskPercent', e.target.value)} placeholder="1" />
                </div>
              </div>
            </div>

            <div className="divider" style={{margin:'24px 0'}} />

            {/* Параметры контракта */}
            <div className="calc-section-title">Параметры контракта</div>
            <div className="calc-grid-2" style={{marginBottom: instrumentType === 'future' ? 12 : 0}}>
              <div className="input-group">
                <label className="input-label">Лот (лотность)</label>
                <input className="input" type="number" value={form.lot} onChange={e => set('lot', e.target.value)} placeholder="1" />
              </div>
              {instrumentType === 'future' && (
                <div className="input-group">
                  <label className="input-label">ГО (₽ на контракт)</label>
                  <input className="input" type="number" value={form.initialMargin} onChange={e => set('initialMargin', e.target.value)} placeholder="авто" />
                </div>
              )}
            </div>
            {instrumentType === 'future' && !form.initialMargin && (form.initialMarginBuy || form.initialMarginSell) && (
              <div className="text-xs text-muted" style={{marginBottom:12}}>
                ГО на контракт ({marginFromBroker ? 'Т-Банк' : 'биржа'}): лонг {rubText(parseFloat(form.initialMarginBuy) || 0)} · шорт {rubText(parseFloat(form.initialMarginSell) || 0)}.
                В расчёт берётся ГО стороны вашей сделки; число, введённое выше руками, главнее.
              </div>
            )}
            {instrumentType === 'future' && futureCapacity && (
              <div className="calc-capacity" data-testid="calc-capacity">
                <div className="calc-capacity-title">
                  На ваши деньги — {formatCurrency(futureCapacity.depositUsed)}, под ГО не больше {futureCapacity.maxMarginPercent} %
                  {' '}· ГО: {form.initialMargin ? 'введено вручную' : marginFromBroker ? 'Т-Банк' : 'биржа'}
                </div>
                {[['long', 'ЛОНГ'], ['short', 'ШОРТ']].map(([k, name]) => {
                  const side = futureCapacity[k];
                  return (
                    <div key={k} className={`calc-capacity-row ${k}`}>
                      <span className="calc-capacity-dir">{name}</span>
                      <span className="calc-capacity-n">
                        {side.maxByLimit > 0 ? <>до <b>{side.maxByLimit}</b> контр.</> : <b>не хватает денег</b>}
                      </span>
                      <span className="calc-capacity-sub">
                        плечо <b>{leverageText(side.leverage) || '—'}</b> · ГО {rubText(side.margin)} за контракт
                        {side.maxByLimit === 0 && side.maxPhysical > 0 ? ` · по лимиту не проходит, но весь депозит под ГО вместил бы ${side.maxPhysical}` : ''}
                      </span>
                    </div>
                  );
                })}
                <div className="calc-capacity-note">
                  Это предел по ГО, а не рекомендация: сколько брать, решает стоп и риск на сделку (считается ниже). Плечо = стоимость контракта ÷ ГО — на столько % от ГО сдвигает счёт ход цены на 1 %.
                </div>
              </div>
            )}
            {instrumentType === 'future' && (
              <div className="calc-grid-2" style={{marginBottom:12}}>
                <div className="input-group">
                  <label className="input-label">Шаг цены</label>
                  <input className="input" type="number" value={form.minStep} onChange={e => set('minStep', e.target.value)} placeholder="1" />
                </div>
                <div className="input-group">
                  <label className="input-label">Стоимость шага (₽)</label>
                  <input className="input" type="number" value={form.minStepAmount} onChange={e => set('minStepAmount', e.target.value)} placeholder="авто" />
                </div>
              </div>
            )}
            <div className="input-group">
              <label className="input-label">
                Комиссия за сторону сделки
                <span className="text-xs text-muted" style={{fontWeight:400}}> (0.0005 = 0.05%)</span>
              </label>
              <input className="input" type="number" step="0.0001" value={form.commissionRate} onChange={e => set('commissionRate', e.target.value)} />
              <div className="input-hint">
                Подставлено по тарифу «{TARIFFS[userProfile?.brokerTariff || DEFAULT_TARIFF]?.label}» из{' '}
                <Link to="/settings">Настроек</Link> — можно поправить для конкретной сделки.
              </div>
            </div>
          </div>
        </div>

        {/* Правая колонка */}
        <div className="calc-results-panel">
          {result && displayResult && result.contracts > 0 ? (
            <>
              <div className="calc-key-metrics">
                {/* Контракты */}
                <div className={`calc-metric-card ${displayResult.direction === 'long' ? 'green' : 'red'}`}>
                  <div className="calc-metric-label">{instrumentType === 'stock' ? 'Лотов' : 'Контрактов'}</div>
                  <div style={{display:'flex',alignItems:'center',gap:6,background:'var(--bg-surface-2)',border:manualContracts?'1px solid var(--gold)':'1px solid rgba(255,255,255,0.12)',borderRadius:10,padding:'6px 10px',marginBottom:8,position:'relative',zIndex:10}}>
                    <input type="number" min="1" value={manualContracts}
                      onChange={e => setManualContracts(e.target.value)}
                      onClick={e => e.stopPropagation()}
                      placeholder="Введите..."
                      style={{flex:1,background:'none',border:'none',outline:'none',fontFamily:'inherit',fontSize:16,fontWeight:700,color:manualContracts?'var(--gold)':'var(--text-primary)',padding:0,width:'60px',MozAppearance:'textfield',WebkitAppearance:'none',pointerEvents:'all',cursor:'text',position:'relative',zIndex:10}}
                    />
                    <span style={{fontSize:11,color:'var(--text-muted)'}}>шт.</span>
                    {manualContracts && <button onClick={() => setManualContracts('')} style={{background:'none',border:'none',cursor:'pointer',color:'var(--text-muted)',fontSize:13,padding:0}}>✕</button>}
                  </div>
                  <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',background:'var(--bg-surface-2)',borderRadius:8,padding:'4px 10px'}}>
                    <span style={{fontSize:11,color:'var(--text-muted)'}}>авто:</span>
                    <span style={{fontSize:20,fontWeight:800,color:manualContracts?'var(--text-muted)':'var(--text-primary)'}}>{result.contracts}</span>
                    <span style={{fontSize:11,color:'var(--text-muted)'}}>шт.</span>
                  </div>
                </div>

                {/* RR — real user report 2026-08-17: the badge could show "2.0" (the
                    displayed value, rounded to 1 decimal) in yellow "Приемлемый"
                    instead of green "Отличный", because the color threshold compared
                    against the RAW 2-decimal rr (e.g. 1.97 displays as "2.0" but fails
                    a >=2 check). Round to the SAME precision as what's on screen
                    before comparing, so the badge always agrees with the number next
                    to it. */}
                {(() => {
                  const rrDisplay = Math.round((displayResult.rr || 0) * 10) / 10;
                  const cls = !displayResult.rrValid && displayResult.rr !== 0 ? 'red' : rrDisplay >= 2 ? 'green' : rrDisplay >= 1 ? 'gold' : 'red';
                  return (
                    <div className={`calc-metric-card ${cls}`}>
                      <div className="calc-metric-label">РИСК / ПРИБЫЛЬ</div>
                      <div style={{fontSize:28,fontWeight:800,color:rrColor}}>{displayResult.rr > 0 ? `1:${formatNumber(displayResult.rr, 1)}` : '—'}</div>
                      {!displayResult.rrValid && displayResult.rr !== 0 ? <div style={{fontSize:11,color:'var(--red)'}}>TP не там!</div>
                        : rrDisplay >= 2 ? <div style={{fontSize:11,color:'var(--green)'}}>Отличный</div>
                        : rrDisplay >= 1 ? <div style={{fontSize:11,color:'var(--gold)'}}>Приемлемый</div>
                        : null}
                    </div>
                  );
                })()}

                {/* ГО */}
                <div className={`calc-metric-card ${(displayResult.marginUsagePercent||0) > (displayResult.maxMarginPercent||30) ? 'red' : 'blue'}`}>
                  <div className="calc-metric-label">{instrumentType==='stock' ? 'СТОИМОСТЬ ПОЗИЦИИ' : 'ГО (ЗАМОРОЗКА)'}</div>
                  <div style={{fontSize:20,fontWeight:800}}>{instrumentType==='stock' ? formatCurrency(displayResult.positionValue) : rubText(displayResult.totalMargin)}</div>
                  <div style={{fontSize:11,color:(displayResult.marginUsagePercent||0)>(displayResult.maxMarginPercent||30)?'var(--red)':''}}>{displayResult.marginUsagePercent||0}% / лимит {displayResult.maxMarginPercent||30}%</div>
                  {instrumentType==='future' && displayResult.leverage > 0 && (
                    <div style={{fontSize:11,color:'var(--text-muted)'}}>
                      Плечо {leverageText(displayResult.leverage)} · ГО {rubText(displayResult.marginPerContract)} на {displayResult.marginSide==='short' ? 'шорт' : displayResult.marginSide==='long' ? 'лонг' : 'контракт'}
                    </div>
                  )}
                  <div className="divider" style={{margin:'6px 0'}}/>
                  <div style={{fontSize:11,color:'var(--text-muted)'}}>Стоимость позиции:</div>
                  <div style={{fontSize:13,fontWeight:700}}>{formatCurrency(displayResult.positionValue)}</div>
                </div>
              </div>

              {/* Кнопки */}
              <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
                {/* «В журнал» руками — только тем, у кого Т-Банк не подключён. С токеном сделка попадает в Журнал сама:
                    при заявке из приложения сразу, при сделке в приложении брокера — автоимпортом. Ручная запись рядом с
                    этим только плодит дубли и сделки, которых у брокера не было. */}
                {!userProfile?.tinkoffToken && (
                <button className="btn btn-primary" style={{flex:1, overflow:'hidden'}} onClick={handleJournalClick}>
                  <span className={journalAnim ? 'journal-fly' : ''} style={{marginRight:6, display:'inline-flex', verticalAlign:'middle'}}><Icon name="journal" size={15} /></span>В журнал
                </button>
                )}
                <button className="btn btn-ai-hover" style={{flex:1,background:'linear-gradient(135deg,var(--accent-primary),var(--accent-primary))',color:'#fff',border:'none',borderRadius:12,fontWeight:600,fontSize:14}}
                  onClick={() => {
                    const p = new URLSearchParams({from:'calculator',ticker:form.ticker||'',name:instrumentInfo?.name||'',direction:displayResult.direction||'',entry:form.entryPrice||'',sl:form.stopLoss||'',tp:form.takeProfit||'',contracts:String(effectiveContracts),rr:String(displayResult.rr||''),riskAmount:String(displayResult.riskAmount||''),totalLoss:String(displayResult.totalLoss||''),totalProfit:String(displayResult.totalProfit||''),commission:String(displayResult.commission||''),breakeven:String(displayResult.breakeven||''),deposit:form.depositSize||'',type:instrumentType});
                    window.location.href = '/advisor?' + p.toString();
                  }}
                >В AI</button>
                <button
                  className="btn"
                  style={{flex:1,background:'linear-gradient(135deg,#ffdd2d,#f5a623)',color:'#1a1a1a',border:'none',borderRadius:12,fontWeight:700,fontSize:14,display:'flex',alignItems:'center',justifyContent:'center',gap:6}}
                  onClick={() => setShowTinkoffModal(true)}
                >
                  <span style={{
                    display:'inline-flex', alignItems:'center', justifyContent:'center',
                    width:18, height:18, borderRadius:5,
                    background:'#1a1a1a', color:'#ffdd2d',
                    fontWeight:800, fontSize:11, fontFamily:"'Syne',sans-serif", flexShrink:0,
                  }}>T</span>
                  В Т-Банк
                </button>
                {/* Отправка заявки прямо отсюда — то самое «купить, не заходя в Т-Банк».
                    Кнопка появляется, только если сервер настроен И тикер в белом списке:
                    иначе она гарантированно ответила бы отказом, а кнопка, которая всегда
                    отказывает, хуже отсутствующей. Ничего не отправляется по нажатию —
                    открывается окно подтверждения, где сервер сначала показывает, что
                    именно уйдёт. */}
                {orderCfg?.enabled && form.ticker
                  && (orderCfg.wildcard || orderCfg.whitelist?.includes(form.ticker.toUpperCase())) && (
                  <button
                    className="btn btn-secondary"
                    style={{flex:1}}
                    onClick={() => setShowOrderModal(true)}
                  >
                    {activeDirection === 'short' ? 'Продать' : 'Купить'} сразу
                  </button>
                )}
                {/* Real user request: no way to move a ticker being planned in the
                    Calculator into the Radar watchlist without retyping it by hand in
                    Journal's separate "+ Добавить в радар" form. */}
                <button
                  className="btn btn-secondary"
                  style={{flex:1}}
                  disabled={!user || !form.ticker}
                  onClick={async () => {
                    try {
                      await addRadarItem(user.uid, { ticker: form.ticker, instrumentType, timeframe: taTimeframe });
                      toast.success(`${form.ticker.toUpperCase()} добавлен в радар`);
                    } catch {
                      toast.error('Не удалось добавить в радар');
                    }
                  }}
                >В радар</button>
              </div>
              {/* Кнопка «Купить/Продать сразу» скрыта — говорим почему, а не молчим. */}
              {form.ticker && orderCfgLoaded && explainOrderUnavailable(orderCfg, userProfile, form.ticker) && (
                <div className="text-xs text-muted" style={{ marginTop: 8, lineHeight: 1.5 }}>
                  Купить сразу недоступно: {explainOrderUnavailable(orderCfg, userProfile, form.ticker)}
                </div>
              )}

              {/* Детализация */}
              <div className="card">
                <div className="section-title"><div className="section-title-icon"><Icon name="journal" size={15} /></div>Детализация</div>
                <ResultRow label="Риск на сделку" value={formatCurrency(displayResult.riskAmount)} color="var(--red)" />
                <ResultRow label="Тиков до SL" value={formatNumber(displayResult.ticksToSL)} />
                <ResultRow label="Тиков до TP" value={displayResult.ticksToTP > 0 ? formatNumber(displayResult.ticksToTP) : '—'} />
                <ResultRow label="Убыток на контракт" value={formatCurrency(displayResult.lossPerContract)} color="var(--red)" />
                <ResultRow label="Прибыль на контракт" value={displayResult.profitPerContract > 0 ? formatCurrency(displayResult.profitPerContract) : '—'} color="var(--green)" />
                <ResultRow label="Комиссия" value={formatCurrency(displayResult.commission)} />
                <ResultRow label="Точка безубытка" value={displayResult.breakeven.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 6 })} />
                {/* No extra <div className="divider"/> here — every .result-row already
                    draws its own border-bottom, so an explicit divider right after one
                    doubled up into two visible lines back to back (real user report/
                    photo). The row's own border is separation enough. */}
                <ResultRow label="Макс. убыток (с комис.)" value={formatCurrency(displayResult.totalLoss) + capitalPercentage(displayResult.totalLoss)} color="var(--red)" large />
                {displayResult.totalProfit > 0 && <ResultRow label="Потенц. прибыль (с комис.)" value={formatCurrency(displayResult.totalProfit) + capitalPercentage(displayResult.totalProfit)} color="var(--green)" large />}
              </div>

              {/* ATR moved above "Использование капитала" (real user request: swap for
                  visual symmetry) — its own card, shown once a TA fetch has actually
                  run so no fabricated ATR appears before that. flex:1 on the LAST card
                  below absorbs whatever height difference is left against the taller
                  left-hand input form, instead of leaving dead space under it. */}
              {taState.data?.indicators?.atr14 != null && form.stopLoss && form.entryPrice && (
                <div className="card" style={{cursor:'pointer'}} onClick={() => setShowAtrModal(true)}>
                  <div className="section-title"><div className="section-title-icon"><Icon name="chart" size={15} /></div>Волатильность (ATR)</div>
                  {(() => {
                    const stopDist = Math.abs(parseFloat(form.entryPrice) - parseFloat(form.stopLoss));
                    const atrMult = stopDist / taState.data.indicators.atr14;
                    const color = atrMult < 0.5 ? 'var(--red)' : atrMult > 4 ? 'var(--gold)' : 'var(--green)';
                    const note = atrMult < 0.5 ? 'узко' : atrMult > 4 ? 'широко' : 'разумно';
                    return (
                      <div className="risk-gauge-labels">
                        <span className="text-sm text-secondary">Ваш стоп в ATR</span>
                        <span style={{fontWeight:700,fontSize:14,color}}>{formatNumber(atrMult, 1)}× ({note}) →</span>
                      </div>
                    );
                  })()}
                </div>
              )}

              {/* Прогресс-бар — last card in the column, flex:1 so it (not empty page
                  space below it) absorbs any extra height the taller input form on the
                  left forces onto this stretched grid row. justifyContent:'flex-start'
                  (not 'center' — real user report 2026-08-17): centering short content
                  inside a tall stretched card left equally large gaps ABOVE and BELOW
                  it, which read as broken/off — flush-top matches every other card in
                  this column (title starts right at the top), leftover height just
                  becomes one gap at the bottom instead of two split gaps. */}
              <div className="card" style={{flex:1, display:'flex', flexDirection:'column', justifyContent:'flex-start'}}>
                <div className="section-title"><div className="section-title-icon"><Icon name="bolt" size={15} /></div>Использование капитала</div>
                <div className="risk-gauge-bar">
                  <div className="risk-gauge-fill" style={{width:`${Math.min(displayResult.marginUsagePercent||0,100)}%`,background:(displayResult.marginUsagePercent||0)>50?'linear-gradient(90deg,#f59e0b,#ef4444)':(displayResult.marginUsagePercent||0)>25?'linear-gradient(90deg,var(--accent-primary),#f59e0b)':'linear-gradient(90deg,var(--accent-primary),#10b981)'}}/>
                </div>
                <div className="risk-gauge-labels">
                  <span className="text-sm text-secondary">{instrumentType==='stock'?'Позиция':'ГО'}: {instrumentType==='stock' ? formatCurrency(displayResult.positionValue) : rubText(displayResult.totalMargin)}</span>
                  <span style={{fontWeight:700,fontSize:14,color:(displayResult.marginUsagePercent||0)>50?'var(--red)':'var(--text-primary)'}}>{displayResult.marginUsagePercent||0}%</span>
                </div>
                <div className="text-xs text-muted" style={{marginTop:6,color:(displayResult.marginUsagePercent||0)>70?'var(--gold)':(displayResult.marginUsagePercent||0)>40?'var(--gold)':'var(--green)'}}>
                  {(displayResult.marginUsagePercent||0)>70?'Высокая загрузка — рискованно':(displayResult.marginUsagePercent||0)>40?'Умеренная загрузка':'Нормальная загрузка'}
                </div>
              </div>
            </>
          ) : result ? (
            <div className="card" style={{textAlign:'center',padding:'48px 24px'}}>
              <div className="empty-state">
                <div className="empty-state-icon"><Icon name="warning" size={40} /></div>
                <div className="empty-state-title">Риск слишком мал для 1 контракта</div>
                <div className="empty-state-text">
                  При таком стоп-лоссе убыток на {instrumentType === 'stock' ? 'лот' : 'контракт'} превышает сумму риска ({formatCurrency(Math.round((parseFloat(form.depositSize)||0) * (parseFloat(form.riskPercent)||0) / 100))}).
                  Увеличьте риск на сделку, сузьте стоп-лосс или уменьшите лотность контракта.
                </div>
              </div>
            </div>
          ) : (
            <div className="card" style={{textAlign:'center',padding:'48px 24px'}}>
              <div className="empty-state">
                <div className="empty-state-icon"><Icon name="calculator" size={40} /></div>
                <div className="empty-state-title">Введите параметры</div>
                <div className="empty-state-text">Введите цену входа, стоп-лосс, размер депозита и риск — результат появится автоматически</div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Живая панель технического анализа — module 4, "живая панель" из архитектуры */}
      {taOpen && (
        <div ref={taPanelRef} className="card" style={{marginTop:16}}>
          <div className="section-title">
            <div className="section-title-icon"><Icon name="chart" size={15} /></div>
            Технический анализ {form.ticker ? `— ${form.ticker.toUpperCase()}` : ''}
          </div>
          {taState.data?.candles?.length > 0 && (
            <CandleChart
              drawingTools
              drawRequest={drawReq}
              candles={taState.data.candles}
              patterns={taState.data.patterns}
              ticker={form.ticker.toUpperCase()}
              instrumentType={instrumentType}
              timeframe={taTimeframe}
              timeframeOptions={taTimeframeOptions}
              onTimeframeChange={setTaTimeframe}
              planLines={{
                entry: form.entryPrice ? Number(form.entryPrice) : null,
                stop: form.stopLoss ? Number(form.stopLoss) : null,
                take: form.takeProfit ? Number(form.takeProfit) : null,
              }}
            />
          )}
          <TechnicalAnalysisBlock
            state={taState}
            onRefresh={() => loadAnalysis()}
            onDrawPattern={(list) => { setDrawReq({ key: Date.now(), list }); setTimeout(() => { try { document.querySelector('.cc-draw')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* не критично */ } }, 60); }}
            title={`На данный момент (${TIMEFRAMES[taTimeframe]?.label || taTimeframe})${taUpdatedAt ? ` · обновлено в ${taUpdatedAt.toLocaleTimeString('ru-RU', {hour:'2-digit', minute:'2-digit'})}` : ''}`}
          />
        </div>
      )}

      {taOpen && strategyResult && (
        <StrategyChecklist
          strategyName={activeStrategy?.name}
          result={strategyResult}
          readinessThreshold={activeStrategy?.readinessThreshold}
          onToggleManual={(id) => setManualChecks(m => ({ ...m, [id]: !m[id] }))}
        />
      )}
      {taOpen && taState.data && !activeStrategy?.conditions?.length && (
        <div className="card" style={{marginTop:16, textAlign:'center', padding:'20px'}}>
          <div className="text-sm text-secondary">
            Стратегия ещё не настроена — соберите чек-лист условий во вкладке{' '}
            <a href="/strategies" style={{color:'var(--accent-primary)'}}>Стратегии → Правила</a>,
            и здесь появится счётчик «N из M».
          </div>
        </div>
      )}

      {/* Portaled to document.body — every other inline modal in this app (rendered
          inside a .page div, which gets a transform from its own fadeIn animation) had
          its position:fixed silently contained by .page's box instead of the real
          viewport, an easy-to-miss CSS spec gotcha found and fixed for ImportModal
          earlier — doing it right from the start here instead of adding another
          instance of the same bug. */}
      {showAtrModal && taState.data?.indicators?.atr14 != null && createPortal(
        <div className="modal-overlay" onClick={() => setShowAtrModal(false)}>
          <div className="modal" style={{maxWidth:440}} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3 className="modal-title">Волатильность (ATR)</h3>
              <button className="modal-close" onClick={() => setShowAtrModal(false)}>✕</button>
            </div>
            <div className="modal-body">
              <p style={{fontSize:13, color:'var(--text-secondary)', lineHeight:1.55, marginBottom:16}}>
                ATR — типичная амплитуда движения цены за период (не направление, просто «насколько сильно качает»).
                Помогает понять, разумный ли у вас стоп: намного уже ATR — легко выбьет обычным шумом; намного шире — платите риском больше необходимого.
              </p>
              <ResultRow label={`ATR (14, ${taTimeframe})`} value={formatNumber(taState.data.indicators.atr14, 2)} />
              {form.stopLoss && form.entryPrice && (() => {
                const stopDist = Math.abs(parseFloat(form.entryPrice) - parseFloat(form.stopLoss));
                const atrMult = stopDist / taState.data.indicators.atr14;
                const color = atrMult < 0.5 ? 'var(--red)' : atrMult > 4 ? 'var(--gold)' : 'var(--green)';
                const note = atrMult < 0.5 ? 'узко — риск выбить шумом' : atrMult > 4 ? 'широко — риска больше обычного' : 'в разумных пределах';
                return <ResultRow label="Ваш стоп в ATR" value={`${formatNumber(atrMult, 1)}× (${note})`} color={color} />;
              })()}
            </div>
            <div className="modal-footer">
              <button className="btn btn-primary" onClick={() => setShowAtrModal(false)}>Понятно</button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Модалка Т-Банк */}
      <OrderModal uid={user?.uid}
        open={showOrderModal}
        onClose={() => setShowOrderModal(false)}
        userProfile={userProfile}
        accounts={orderCfg?.accounts}
        intent={form.ticker ? {
          ticker: form.ticker.toUpperCase(),
          instrumentType,
          direction: activeDirection === 'short' ? 'sell' : 'buy',
          lots: effectiveContracts,
          price: parseFloat(form.entryPrice) || null,
        } : null}
        autoRecordsToJournal
        onPlaced={handleOrderPlaced}
      />

      {showTinkoffModal && displayResult && (
        <div className="calc-modal-overlay" onClick={() => setShowTinkoffModal(false)}>
          <div className="calc-modal" onClick={e => e.stopPropagation()}>
            {/* Заголовок */}
            <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:20}}>
              <div>
                <div style={{fontSize:18,fontWeight:700,color:'var(--text-primary)',display:'flex',alignItems:'center',gap:8}}>
                  <span style={{
                    display:'inline-flex', alignItems:'center', justifyContent:'center',
                    width:24, height:24, borderRadius:7,
                    background:'linear-gradient(135deg,#ffdd2d,#f5a623)', color:'#1a1a1a',
                    fontWeight:800, fontSize:13, fontFamily:"'Syne',sans-serif", flexShrink:0,
                  }}>T</span>
                  Открыть в Т-Банке
                </div>
                <div style={{fontSize:12,color:'var(--text-muted)',marginTop:2}}>Скопируй параметры и введи в приложении</div>
              </div>
              <button onClick={() => setShowTinkoffModal(false)} style={{background:'none',border:'none',cursor:'pointer',color:'var(--text-muted)',fontSize:20}}>✕</button>
            </div>

            {/* Параметры */}
            <div style={{display:'flex',flexDirection:'column',gap:8,marginBottom:20}}>
              {[
                ['Тикер', form.ticker || '—'],
                ['Направление', activeDirection === 'long' ? '↑ Лонг' : '↓ Шорт'],
                ['Тип заявки', orderType === 'market' ? 'По рынку' : 'Лимитная'],
                ...(orderType === 'limit' ? [['Цена заявки', form.entryPrice || '—']] : []),
                ['Контрактов', String(effectiveContracts)],
                ['Стоп-лосс', form.stopLoss || '—'],
                ...(form.takeProfit ? [['Тейк-профит', form.takeProfit]] : []),
              ].map(([label, value]) => (
                <div key={label} style={{
                  display:'flex', alignItems:'center', justifyContent:'space-between',
                  background:'var(--bg-surface-2)',
                  border:'1px solid var(--border-subtle)',
                  borderRadius:12, padding:'10px 14px',
                }}>
                  <span style={{fontSize:13,color:'var(--text-muted)'}}>{label}</span>
                  <div style={{display:'flex',alignItems:'center',gap:8}}>
                    <span style={{fontSize:14,fontWeight:700,color:'var(--text-primary)'}}>{value}</span>
                    <button
                      onClick={() => {
                        navigator.clipboard.writeText(value).catch(()=>{});
                        setTinkoffCopied(label);
                        setTimeout(() => setTinkoffCopied(''), 1500);
                      }}
                      style={{
                        background: tinkoffCopied === label ? 'rgba(16,185,129,0.15)' : 'var(--bg-surface-3)',
                        border: `1px solid ${tinkoffCopied === label ? 'rgba(16,185,129,0.4)' : 'var(--border-subtle)'}`,
                        borderRadius:8, padding:'4px 10px',
                        cursor:'pointer', fontSize:11, fontFamily:'inherit',
                        color: tinkoffCopied === label ? 'var(--green)' : 'var(--text-muted)',
                        transition:'all 0.15s', whiteSpace:'nowrap',
                      }}
                    >
                      {tinkoffCopied === label ? '✓ Скопировано' : 'Копировать'}
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {/* Кнопка открыть */}
            <button
              style={{
                width:'100%', padding:'14px', border:'none', borderRadius:14,
                background:'linear-gradient(135deg,#ffdd2d,#f5a623)',
                color:'#1a1a1a', fontFamily:'inherit', fontSize:15, fontWeight:700,
                cursor:'pointer', boxShadow:'0 4px 16px rgba(245,166,35,0.3)',
                transition:'transform 0.2s',
                display:'flex', alignItems:'center', justifyContent:'center', gap:8,
              }}
              onMouseEnter={e => e.currentTarget.style.transform='translateY(-1px)'}
              onMouseLeave={e => e.currentTarget.style.transform=''}
              onClick={() => {
                const ticker = form.ticker || '';
                const isFuture = instrumentType === 'future';
                const website = isFuture
                  ? `https://www.tbank.ru/invest/futures/${ticker}/`
                  : `https://www.tbank.ru/invest/stocks/${ticker}/`;
                // Прямая навигация даёт iOS/Android шанс перехватить Universal Link
                // и открыть установленное приложение Т-Инвестиций вместо браузера.
                window.location.href = website;
              }}
            >
              <span style={{
                display:'inline-flex', alignItems:'center', justifyContent:'center',
                width:20, height:20, borderRadius:6,
                background:'#1a1a1a', color:'#ffdd2d',
                fontWeight:800, fontSize:12, fontFamily:"'Syne',sans-serif",
                flexShrink:0,
              }}>T</span>
              Открыть {form.ticker || 'инструмент'} в Т-Банке →
            </button>
            <p style={{textAlign:'center',fontSize:11,color:'var(--text-muted)',marginTop:8}}>
              Откроется приложение или сайт Т-Банка
            </p>
            <p style={{textAlign:'center',fontSize:11,color:'var(--text-muted)',marginTop:4}}>
              Если откроется не та страница — тикер «{form.ticker || '—'}» уже скопирован, найдите его поиском
            </p>
          </div>
        </div>
      )}

      <EntryDecisionModal ask={decisionAsk} onClose={() => setDecisionAsk(null)} />

      {/* Модалка "В журнал" */}
      {showJournalModal && (
        <div className="calc-modal-overlay" onClick={() => setShowJournalModal(false)}>
          <div className="calc-modal" onClick={e => e.stopPropagation()}>
            <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:20}}>
              <div>
                <div style={{fontSize:18,fontWeight:700,color:'var(--text-primary)'}}>Открыть сделку</div>
                <div style={{fontSize:13,color:'var(--text-muted)',marginTop:2}}>
                  {form.ticker} · {activeDirection === 'long' ? '↑ Лонг' : '↓ Шорт'} · {form.entryPrice} ₽ · {effectiveContracts} шт.
                </div>
              </div>
              <button onClick={() => setShowJournalModal(false)} style={{background:'none',border:'none',cursor:'pointer',color:'var(--text-muted)',fontSize:20}}>✕</button>
            </div>

            <div className="flex flex-col gap-3">
              <div className="input-group">
                <label className="input-label">Время открытия</label>
                <input className="input" type="datetime-local" value={openedAt}
                  onChange={e => setOpenedAt(e.target.value)} />
              </div>

              <div className="input-group">
                <label className="input-label">Сетап / стратегия</label>
                <input className="input" value={journalExtra.setup}
                  onChange={e => setJournalExtra(p => ({...p, setup: e.target.value}))}
                  placeholder="Пробой уровня, откат к MA..." />
              </div>

              <div className="input-group">
                <label className="input-label">Эмоциональное состояние</label>
                <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
                  {EMOTIONS.map(e => (
                    <button key={e}
                      style={{padding:'6px 12px',borderRadius:20,border:'1px solid var(--border-subtle)',background:journalExtra.emotion===e?'color-mix(in srgb, var(--accent-primary) 20%, transparent)':'var(--bg-surface-2)',color:journalExtra.emotion===e?'var(--accent-primary)':'var(--text-secondary)',cursor:'pointer',fontSize:12,fontFamily:'inherit',transition:'all 0.15s'}}
                      onClick={() => setJournalExtra(p => ({...p, emotion: p.emotion === e ? '' : e}))}
                    >{e}</button>
                  ))}
                </div>
              </div>

              <div className="input-group">
                <label className="input-label">Заметки</label>
                <textarea className="input" value={journalExtra.notes}
                  onChange={e => setJournalExtra(p => ({...p, notes: e.target.value}))}
                  placeholder="Что ожидаю от сделки..."
                  rows={3} style={{resize:'vertical'}} />
              </div>
            </div>

            <div style={{display:'flex',gap:8,marginTop:20}}>
              <button className="btn btn-secondary" style={{flex:1}} onClick={() => { setJournalExtra({setup:'',emotion:'',notes:''}); handleSaveToJournal(); }}>
                Пропустить и сохранить
              </button>
              <button className="btn btn-primary" style={{flex:1}} onClick={handleSaveToJournal} disabled={savingTrade}>
                {savingTrade ? <><div className="spinner" style={{width:14,height:14}}/> Сохранение...</> : 'Открыть сделку'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
