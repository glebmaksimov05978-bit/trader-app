// src/components/cockpit/Cockpit.js
//
// «Сопровождение» — третья фаза сделки, которой в приложении не было. Калькулятор
// отвечает на вопрос «стоит ли заходить», Журнал — «что получилось», а эта вкладка
// показывает открытую позицию изнутри прямо сейчас.
//
// Ключевое правило: здесь НЕ считаются ни правила выхода, ни деньги. Состояние сделки
// приходит из движка бэктеста (computeBothLines → engine.js), цифры позиции — из тех же
// полей журнала, что показывает Журнал. Иначе панель и бэктест начнут расходиться, и
// доверять будет нечему.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { useAuth } from '../../context/AuthContext';
import { addTrade, getUserTrades, resolveOpenedAt, computeLiveBalance } from '../../services/trades';
import { computeBaskets } from '../../services/analytics/portfolio';
import { getOpenPaperTrades, getPaperTrades, updatePaperTrade } from '../../services/paperTrades';
import { groupPaperByStrategy, paperStrategyKey } from '../../services/analytics/paperGroups';
import Icon from '../shared/Icon';
import { fetchDailyCandles, availableTimeframes, describeLoadError, TIMEFRAMES } from '../../services/marketData/candles';
import { addTrainerTrade, getTrainerTrades, updateTrainerTrade } from '../../services/trainer/trainerTrades';
import { refreshLiveTrades, liveKeyOf, LIVE_EVENT_TEXT } from '../../services/trainer/liveCandles';
import TrialTradeView from './TrialTradeView';
import NewsPanel from './NewsPanel';
import { getCockpitPrefs, CHART_HEIGHTS } from '../../services/cockpitPrefs';
import { createLiveOrder } from '../../services/trainer/liveSim';
import { computePatternsAtEntry } from '../../services/analytics/patterns';
import { computeIndicatorsAtEntry } from '../../services/analytics/indicators';
import { computeMarketContextAtEntry } from '../../services/analytics/marketContext';
import { catalogEntry } from '../../services/marketData/instrumentCatalog';
import TechnicalAnalysisBlock from '../shared/TechnicalAnalysisBlock';
import StrategyChecklist from '../shared/StrategyChecklist';
import { getActiveStrategy, getStrategies, evaluateStrategy, CONDITION_CATALOG } from '../../services/analytics/strategy';
import { followedStrategies, setObserve, isObserved } from '../../services/analytics/strategyMeta';
import { resolveTaView, chartLayersFor } from '../../services/analytics/taView';
import { userLevelsForChart, atrOf } from '../../services/chartDrawings';
import { commissionRateFor, DEFAULT_TARIFF } from '../../services/analytics/commission';
import { computeBothLines, computeLiveState } from '../../services/backtest/livePosition';
import { computeProfitBreakdown, computeLossBreakdown } from '../../services/backtest/engine';
import { evaluateAlerts, DEFAULT_ALERT_PREFS } from '../../services/alerts';
import { loadBacktestSample, findSimilar, probabilityOfGoal } from '../../services/backtest/similarTrades';
import { applyTradeClose } from '../../services/tradeClose';
import { moveRub, positionValueRub, rubPerPoint } from '../../services/contractMath';
import { leverageOf, leverageValue, leverageText, tradeLeverage, rubText } from '../../services/leverageMath';
import ContractStrip from '../shared/ContractStrip';
import { fetchOrderConfig, fetchOrderState } from '../../services/broker';
import { reconcilePendingTrades } from '../../services/pendingOrders';
import { updateTrade } from '../../services/trades';
import CandleChart from '../shared/CandleChart';
import RadarPanel from './RadarPanel';
import StrategyOverview from './StrategyOverview';
import PaperActions from './PaperActions';
import { summarizeDecisions, statusLine } from '../../services/analytics/actionMatch';
import { useRadarLive } from '../../context/RadarLiveContext';
import CollapsibleSection from './CollapsibleSection';
import OrderModal from '../calculator/OrderModal';
import './Cockpit.css';

// Что человек смотрел в Сопровождении (инструмент из радара, сделка, режим стратегии, анализ) — запоминаем на время сессии
// браузера. Раньше вся картина жила в адресе и в состоянии страницы, поэтому «зашёл в Капитал поправить стратегию и вернулся» =
// всё сброшено и график надо открывать заново. sessionStorage — одна вкладка браузера; нет доступа — просто не помним.
const CK_VIEW_KEY = 'ck_view_v1';
export function readCkView(uid) {
  try { return JSON.parse(sessionStorage.getItem(CK_VIEW_KEY + uid) || 'null') || {}; } catch { return {}; }
}
export function writeCkView(uid, patch) {
  try { sessionStorage.setItem(CK_VIEW_KEY + uid, JSON.stringify({ ...readCkView(uid), ...patch })); } catch { /* не критично */ }
}
const fmtPct = (v, d = 2) => (v == null ? '—' : `${Number(v.toFixed(d)) > 0 ? '+' : ''}${(Number(v.toFixed(d)) || 0).toFixed(d)}%`);
const fmtRub = (v) => (v == null ? '—'
  : `${Math.round(v) > 0 ? '+' : Math.round(v) < 0 ? '−' : ''}${Math.round(Math.abs(v)).toLocaleString('ru-RU')} ₽`);
const fmtNum = (v, d = 2) => (v == null ? '—' : Number(v).toFixed(d));
// Число в русской записи с запятой (2,75): для процентов от ГО и от депозита, где нельзя терять десятые.
const ruNum = (v, d = 2) => Number(v).toLocaleString('ru-RU', { minimumFractionDigits: d, maximumFractionDigits: d });
// Подпись плеча при открытии у фьючерса: « · плечо 9×». У акций и у старых сделок без ГО — пусто.
const levSuffix = (t) => { const l = tradeLeverage(t); return l && l.leverage > 0 ? ` · плечо ${leverageText(l.leverage)}` : ''; };

// Индекс бара, ближайшего к дате и не позже неё. Тот же приём, что в Журнале при
// восстановлении картины «на момент входа».
function indexAtOrBefore(candles, date) {
  if (!date) return -1;
  const t = new Date(date).getTime();
  let found = -1;
  for (let i = 0; i < candles.length; i++) {
    if (new Date(candles[i].date).getTime() <= t) found = i; else break;
  }
  return found;
}

function ScorePanel({ title, hint, score, threshold, max, breakdown, reached, tone }) {
  const pct = Math.max(0, Math.min(100, ((score ?? 0) / max) * 100));
  // Штраф «слишком рано» на свежей сделке может увести счёт в минус — это верно для
  // сравнения с порогом (см. reached, который приходит уже посчитанным по сырому score),
  // но «−1 из 4» крупным числом читается как поломка. В самом разборе ниже штраф всё равно
  // виден отдельной строкой, так что смысл не теряется — просто заголовок не пугает.
  const displayScore = score == null ? '—' : Math.max(0, score);
  return (
    <div className="ck-panel ck-score">
      <div className="ck-score-head">
        <div>
          <h3>{title}</h3>
          <div className="ck-hint">{hint}</div>
        </div>
        <div className={`ck-score-num ${reached ? tone : ''}`}>
          {displayScore}<small>/{threshold}</small>
        </div>
      </div>
      <div className="ck-gauge">
        <i style={{ width: `${pct}%` }} className={reached ? tone : ''} />
        <span className="ck-th" style={{ left: `${(threshold / max) * 100}%` }} />
        <span className="ck-th-label" style={{ left: `${(threshold / max) * 100}%` }}>порог {threshold}</span>
      </div>
      <div className="ck-comps">
        {(breakdown || []).map((c) => (
          <div key={c.key} className={`ck-comp ${c.on ? 'on' : ''} ${c.penalty ? 'pen' : ''}`}>
            <span className="ck-flag">{c.on ? (c.penalty ? '−1' : '✓') : ''}</span>
            <span className="ck-comp-label">{c.label}</span>
            <span className="ck-comp-detail">{c.detail}</span>
          </div>
        ))}
        {!breakdown?.length && <div className="ck-empty">Разбор появится, когда пройдёт хотя бы один бар после входа.</div>}
      </div>
    </div>
  );
}

export default function Cockpit() {
  const { user, userProfile, updateUserProfile } = useAuth();
  const navigate = useNavigate();
  const [trades, setTrades] = useState([]);
  // Корзины портфеля считаются по ВСЕМ сделкам, а не только открытым: результат корзины —
  // это в первую очередь уже закрытые сделки. Открытые лежат в `trades` отдельно, потому
  // что вкладка ведёт именно их.
  const [allTrades, setAllTrades] = useState([]);
  // Бумажные сделки лежат в своей коллекции и в статистику не попадают — см. шапку
  // services/paperTrades.js. Здесь они нужны только чтобы их можно было вести и смотреть.
  const [paperTrades, setPaperTrades] = useState([]);
  // Все бумажные (и закрытые) — только для сводки по стратегиям над списком: сколько каждая
  // уже закрыла и с каким итогом. Ведутся по-прежнему только открытые (paperTrades).
  const [allPaper, setAllPaper] = useState([]);
  // Пробные сделки (без денег, «Вошёл пробно»): живут в Тренажёре (коллекция trainerTrades), здесь — только в списке.
  const [trialTrades, setTrialTrades] = useState([]);
  // Выбранная пробная сделка — открывается в основной области вместо графика позиции.
  const [trialId, setTrialId] = useState(null);
  const [trialCandles, setTrialCandles] = useState({}); // `${тикер}|${таймфрейм}` → свечи
  const [trialRefreshing, setTrialRefreshing] = useState(false);
  const trialRunning = useRef(false);
  // Что человек смотрел до ухода со вкладки (читается один раз при входе) — см. readCkView.
  const savedView = useRef(null);
  if (savedView.current === null) savedView.current = readCkView(user?.uid);
  // Какую стратегию показывать в списке бумажных: 'all' или ключ стратегии.
  const [paperFilter, setPaperFilter] = useState(savedView.current.scopeId || 'all');
  // Режим Сопровождения: 'all' — общий обзор, иначе id стратегии. Режим стратегии сужает всё сразу:
  // радар, бумажные и открытые позиции показывают только её, а вкладка ведёт сделки по её правилам.
  const [scopeId, setScopeId] = useState(savedView.current.scopeId || 'all');
  // Левую панель (позиции, бумажные, корзины, радар) можно убрать, чтобы график и анализ заняли
  // всю ширину. Выбор запоминается в браузере; если хранилище недоступно — просто не помнит.
  const [sideHidden, setSideHidden] = useState(() => {
    try { return localStorage.getItem('ck_side_hidden') === '1'; } catch { return false; }
  });
  const toggleSide = () => {
    setSideHidden((v) => {
      const nv = !v;
      try { localStorage.setItem('ck_side_hidden', nv ? '1' : '0'); } catch { /* не критично */ }
      return nv;
    });
  };
  const [radarItems, setRadarItems] = useState([]);
  const radarLive = useRadarLive();
  // Переход из Радара может указывать конкретную сделку (обычно бумажную, которую уже
  // ведёт система) — ?activeId=... в ссылке. Читается один раз при заходе на вкладку;
  // эффекты ниже, загружающие настоящие/бумажные сделки, не перезатирают уже заданный
  // activeId (там стоит `cur || ...`), так что порядок загрузки не важен.
  const [searchParams, setSearchParams] = useSearchParams();
  const [activeId, setActiveId] = useState(() => searchParams.get('activeId') || null);
  // Клик по инструменту в радаре, у которого система ЕЩЁ ничего не открыла (нет условий
  // или бумажная сделка ещё не завелась) — раньше вёл прямиком в Калькулятор, реальная
  // просьба трейдера: показывать график и технический анализ прямо здесь, в привычном
  // оформлении Сопровождения, а в Калькулятор вести только по явному нажатию, если решил
  // сам открыть сделку. ?previewTicker=... задаёт это ровно так же, как ?activeId=...
  const previewTicker = searchParams.get('previewTicker');
  const previewType = searchParams.get('previewType') || 'stock';
  const urlActiveId = searchParams.get('activeId');
  // Радар живёт ВНУТРИ этой же вкладки, поэтому клик по нему меняет только адрес, а сама
  // вкладка не перемонтируется — начальное значение useState читается один раз и новую
  // ссылку не увидело бы (клик по тикеру «не работал», пока не уйдёшь на другую вкладку и
  // не вернёшься). Состояние синхронизируется с адресом при каждом его изменении.
  useEffect(() => { if (urlActiveId) setActiveId(urlActiveId); }, [urlActiveId]);
  useEffect(() => { if (previewTicker) setActiveId(null); }, [previewTicker, previewType]);
  // Зашли во вкладку без ссылки на инструмент или сделку (например, вернулись из Капитала через меню) — открываем то,
  // что смотрели до ухода. Один раз при входе; ссылка из радара/Telegram всегда важнее запомненного.
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    if (previewTicker || urlActiveId) return;
    const sv = savedView.current;
    if (sv.previewTicker) setSearchParams({ previewTicker: sv.previewTicker, previewType: sv.previewType || 'stock' }, { replace: true });
    else if (sv.activeId) setActiveId(sv.activeId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Выбор сделки в списке слева убирает предпросмотр из адреса: иначе повторный клик по
  // тому же тикеру в радаре не менял бы адрес и не вернул бы предпросмотр обратно.
  const selectTrade = (id) => {
    setActiveId(id);
    setTrialId(null);
    if (previewTicker || urlActiveId) setSearchParams({}, { replace: true });
  };
  const selectTrial = (id) => {
    setTrialId(id);
    setActiveId(null);
    if (previewTicker || urlActiveId) setSearchParams({}, { replace: true });
  };
  // Технический анализ: одна кнопка и одна панель на оба режима — и когда сделка открыта,
  // и когда просто смотришь инструмент из радара. Сами данные грузятся по нажатию.
  const [taOpen, setTaOpen] = useState(!!savedView.current.taOpen);
  // Вкладка под графиком: 'position' | 'entry' | 'ta' | 'similar'. Пусто — первая доступная.
  // Вид под себя (Настройки → Сопровождение): списки слева, высота графика, первая вкладка, место панели управления.
  const prefs = useMemo(() => getCockpitPrefs(userProfile), [userProfile]);
  const [ckTab, setCkTab] = useState(savedView.current.taOpen || getCockpitPrefs(userProfile).firstTab === 'ta' ? 'ta' : null);
  // «Призма»: смотреть график и анализ через стратегию. '' — без стратегии (стандартные данные,
  // набор блоков — личные настройки). С призмой остаются только индикаторы и уровни, которыми
  // стратегия реально пользуется, и рядом видны её пороги.
  // «Показать фигуру на графике»: список рисунков уходит в график и прокручивает страницу к нему.
  const [drawReq, setDrawReq] = useState(null);
  const showPatternOnChart = (list) => {
    setDrawReq({ key: Date.now(), list });
    setTimeout(() => { try { document.getElementById('ck-chart')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* не критично */ } }, 60);
  };
  const [taTf, setTaTf] = useState(null);
  const [taState, setTaState] = useState({ loading: false, data: null, error: null });
  const [previewDir, setPreviewDir] = useState(null); // 'long' | 'short' | null = какая ближе
  const [loading, setLoading] = useState(true);
  const [state, setState] = useState(null);      // { actual, shadow, deltaPct }
  const [candles, setCandles] = useState(null);
  const [patterns, setPatterns] = useState(null);
  const [computing, setComputing] = useState(false);
  const [error, setError] = useState(null);
  const [showMe, setShowMe] = useState(true);
  const [showSys, setShowSys] = useState(true);
  const [closeShare, setCloseShare] = useState(100);
  const [stopDraft, setStopDraft] = useState(null); // текст в поле «перенести стоп»; null — поле закрыто
  // Короткая заявка в панели справа (инструмент без сделки): стоп и цель. Объём по риску и отправку делает Калькулятор —
  // один путь расчёта денег, без второй копии формул.
  const [entryStop, setEntryStop] = useState('');
  const [entryTake, setEntryTake] = useState('');
  useEffect(() => { setEntryStop(''); setEntryTake(''); }, [previewTicker]);
  const [tfOverride, setTfOverride] = useState(null);
  const [sample, setSample] = useState(null);
  const [goal, setGoal] = useState(5);
  // Настоящая заявка на фиксацию — та же механика, что «Купить сразу» в Калькуляторе,
  // только в обратную сторону (закрытие вместо открытия). Раньше «Зафиксировать в
  // Журнале» просто переносило трейдера в Журнал с подставленным объёмом — цену он
  // всё равно вводил на глаз, и было неочевидно, фиксируется сделка НА САМОМ ДЕЛЕ
  // (через брокера) или это просто запись в журнале задним числом.
  const [orderCfg, setOrderCfg] = useState(null);
  // fetchOrderConfig отдаёт null и когда конфиг ещё грузится, и когда сервер недоступен/не
  // настроен — раньше эти два случая было не различить, и при реальном сбое (сервер не
  // ответил) кнопка молнии молча исчезала НАВСЕГДА без единого слова объяснения (реальная
  // жалоба: «кнопки нет и пояснения тоже нет»). Явный флаг "запрос завершён" разводит их.
  const [orderCfgLoaded, setOrderCfgLoaded] = useState(false);
  const [closeOrder, setCloseOrder] = useState(null); // { lots, side } — что фиксируем сейчас
  // Повтор бумажной сделки настоящей заявкой — { lots }. Единственный путь, которым
  // бумажная сделка превращается в реальную позицию, и только по явному нажатию человека.
  const [repeatOrder, setRepeatOrder] = useState(null);
  // Свой объём для повтора: перед окном заявки трейдер видит объём системы и может поставить свой.
  const [repeatDraft, setRepeatDraft] = useState(null);

  useEffect(() => { loadBacktestSample().then(setSample); }, []);

  useEffect(() => {
    if (!user) { setOrderCfg(null); setOrderCfgLoaded(false); return; }
    setOrderCfgLoaded(false);
    fetchOrderConfig(userProfile).then((cfg) => { setOrderCfg(cfg); setOrderCfgLoaded(true); });
  }, [user, userProfile]);

  // Вкладка может работать по любой из сохранённых стратегий — выбор здесь меняет
  // ПРАВИЛА, по которым вкладка ведёт позицию (профит-/лосс-система живут в exitRules
  // стратегии). По умолчанию берём активную из настроек, дальше трейдер переключает
  // сам. Сама сделка при этом помнит стратегию, по которой была открыта, — если она
  // другая, вкладка честно об этом пишет, а не подменяет молча.
  const strategies = useMemo(() => getStrategies(userProfile), [userProfile]);
  // Что показывают обзор и вкладки режима: стратегии «на сопровождении» (Капитал → Мои стратегии).
  // Пока ни одна не отмечена — все, как раньше.
  const scopeStrategies = useMemo(() => followedStrategies(strategies), [strategies]);
  const [strategyId, setStrategyId] = useState(savedView.current.strategyId || null);
  const strategy = useMemo(
    () => strategies.find((s) => s.id === strategyId) || getActiveStrategy(userProfile),
    [strategies, strategyId, userProfile],
  );
  const chooseScope = (id) => {
    setScopeId(id);
    setPaperFilter(id);
    if (id !== 'all') setStrategyId(id);
    // Выбранная сделка могла быть чужой стратегии — сбрасываем, чтобы режим не показывал лишнего.
    setActiveId(null);
    setTrialId(null);
    if (previewTicker || urlActiveId) setSearchParams({}, { replace: true });
  };

  useEffect(() => {
    writeCkView(user?.uid, { previewTicker: previewTicker || null, previewType: previewTicker ? previewType : null, activeId: previewTicker ? null : activeId, scopeId, taOpen, strategyId });
  }, [user?.uid, previewTicker, previewType, activeId, scopeId, taOpen, strategyId]);

  // Запомненный режим мог относиться к стратегии, которую потом удалили, — тогда возвращаемся в общий обзор.
  useEffect(() => {
    if (scopeId !== 'all' && strategies.length && !strategies.some((x) => x.id === scopeId)) { setScopeId('all'); setPaperFilter('all'); }
  }, [scopeId, strategies]);

  // Выбрали сделку — вкладка сразу ведёт её по ТОЙ стратегии, которой она открыта. Раньше
  // оставалась последняя выбранная вручную, и сделка краткосрочной стратегии считалась по
  // правилам долгосрочной (одинаковые цифры при «переключении» — именно отсюда). Переключить
  // на другую стратегию для примерки по-прежнему можно — эффект срабатывает только при смене сделки.
  const activeEntryStrategyId = (trades.find((t) => t.id === activeId) || paperTrades.find((t) => t.id === activeId))?.entryStrategyId;
  useEffect(() => {
    if (activeEntryStrategyId && strategies.some((x) => x.id === activeEntryStrategyId)) setStrategyId(activeEntryStrategyId);
  }, [activeId, activeEntryStrategyId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Через useMemo, а не инлайном: у стратегии без правил выражение `|| {}` создавало НОВЫЙ
  // объект на каждый рендер, а от него зависит recompute → эффект перезапускался бесконечно
  // и вкладка молотила запросы свечей по кругу.
  const exitRules = useMemo(() => strategy?.exitRules || {}, [strategy]);
  // Какими системами выхода стратегия реально пользуется. От этого зависит, что вкладке
  // осмысленно показывать: у стратегии без частичных фиксаций «когорта фиксаций» и счёт
  // профит-системы — числа без применения.
  const usesProfitSystem = !!exitRules.profitCaptureEnabled;
  const usesLossSystem = exitRules.trailLossRule === 'score';
  // Без включённого трейлинга движок в этой вкладке не делает ВООБЩЕ ничего: он не следит
  // за пиком, не взводит счёт и не предлагает фиксаций — все панели показывают прочерки, и
  // выглядит это как «переключил стратегию, а ничего не пересчиталось» (реальная жалоба).
  // Молчать об этом нельзя: пустая панель и «правила выключены» — разные вещи.
  const noExitRules = !exitRules.trailEnabled && !usesProfitSystem && !usesLossSystem;

  // --- открытые позиции ---
  useEffect(() => {
    if (!user) return;
    (async () => {
      setLoading(true);
      try {
        let all = await getUserTrades(user.uid);
        // Ожидавшие заявки: сверка с брокером (подробности — services/pendingOrders.js).
        if (all.some((x) => x.status === 'pending' || x.pendingClose)) {
          try {
            const r = await reconcilePendingTrades({
              trades: all, userProfile,
              fetchState: (o) => fetchOrderState(userProfile, o),
              updateTrade, applyClose: applyTradeClose,
            });
            if (r.changed > 0) all = await getUserTrades(user.uid);
          } catch { /* необязательно */ }
        }
        const open = all.filter((t) => t.status === 'open' || t.status === 'partial');
        setTrades(open);
        setAllTrades(all);
        // Зашли по ссылке из радара на инструмент без сделки — не подсовываем вместо него
        // первую попавшуюся открытую позицию.
        // Стартовый экран — «Обзор» по стратегиям, а не первая попавшаяся открытая позиция:
        // сделку выбирают из списка слева (или переходом по ссылке из радара/Telegram).
        setActiveId((cur) => cur || null);
      } catch (e) {
        toast.error('Не удалось загрузить сделки');
      } finally {
        setLoading(false);
      }
    })();
    // previewTicker читается один раз при заходе — перезагружать сделки при каждом клике
    // по радару незачем (лишние чтения базы).
  }, [user]); // eslint-disable-line react-hooks/exhaustive-deps

  // Грузятся отдельно от настоящих: если чтение упадёт (например, коллекции в базе ещё
  // нет), вкладка должна продолжить вести реальные позиции, а не остаться пустой.
  useEffect(() => {
    if (!user) { setPaperTrades([]); return; }
    getOpenPaperTrades(user.uid).then(setPaperTrades).catch(() => setPaperTrades([]));
    getPaperTrades(user.uid).then(setAllPaper).catch(() => setAllPaper([]));
    // Только пробные сделки по сигналам («Вошёл пробно»): учебные сделки Тренажёра живут там.
    getTrainerTrades(user.uid)
      .then((list) => setTrialTrades(list.filter((t) => t.fromSignal && t.dataMode === 'live' && (t.status === 'pending' || t.status === 'open'))))
      .catch(() => setTrialTrades([]));
  }, [user]);

  // Дочитать пробные сделки по свежим свечам (исполнение, стоп, цель) — при открытии и раз в минуту, пока вкладка видна.
  const trialsRef = useRef(trialTrades);
  trialsRef.current = trialTrades;
  const refreshTrials = useCallback(async (silent = true) => {
    if (trialRunning.current) return;
    const docs = trialsRef.current.filter((t) => t.status === 'pending' || t.status === 'open');
    if (!docs.length) return;
    trialRunning.current = true;
    setTrialRefreshing(true);
    try {
      const r = await refreshLiveTrades(docs, { tinkoffToken: userProfile?.tinkoffToken || null, save: updateTrainerTrade });
      setTrialCandles((m) => ({ ...m, ...r.candles }));
      if (r.changed.length) {
        const byId = new Map(r.changed.map((c) => [c.doc.id, c.doc]));
        setTrialTrades((list) => list.map((t) => byId.get(t.id) || t));
        r.changed.forEach((c) => c.events.forEach((ev) => toast(`${c.doc.ticker}, пробная: ${LIVE_EVENT_TEXT[ev] || ev}`)));
      }
      if (!silent) r.errors.forEach((e) => toast.error(e));
    } finally {
      trialRunning.current = false;
      setTrialRefreshing(false);
    }
  }, [userProfile?.tinkoffToken]);
  const trialKey = trialTrades.filter((t) => t.status === 'pending' || t.status === 'open').map((t) => t.id).join(',');
  useEffect(() => {
    if (!trialKey) return undefined;
    refreshTrials(true);
    const id = setInterval(() => { if (document.visibilityState !== 'hidden') refreshTrials(true); }, 60000);
    return () => clearInterval(id);
  }, [trialKey, refreshTrials]);
  const saveTrial = async (id, body) => {
    await updateTrainerTrade(id, body);
    setTrialTrades((list) => list.map((t) => (t.id === id ? { ...t, ...body } : t)));
  };

  // Сколько тикеров смотрит каждая стратегия и сколько «горячих» (готовность не ниже порога).
  const radarByStrategy = useMemo(() => {
    const active = getActiveStrategy(userProfile);
    const out = {};
    for (const it of radarItems) {
      const st = (it.strategyId && strategies.find((x) => x.id === it.strategyId)) || active;
      if (!st) continue;
      const row = out[st.id] || (out[st.id] = { total: 0, hot: 0, hotItems: [] });
      row.total += 1;
      const r = radarLive?.radarResults?.[it.id]?.result;
      if (r?.total && (r.passed / r.total) * 100 >= (st.readinessThreshold ?? 100)) {
        row.hot += 1;
        row.hotItems.push({ ticker: it.ticker, instrumentType: it.instrumentType || 'stock' });
      }
    }
    return out;
  }, [radarItems, strategies, radarLive?.radarResults, userProfile]);

  // Бумажные по стратегиям: у каждой стратегии свой горизонт (краткосрок, среднесрок…), их не
  // сравнивают друг с другом, а смотрят по отдельности — отсюда вкладки и сводка над списком.
  const paperGroups = useMemo(() => groupPaperByStrategy(allPaper.length ? allPaper : paperTrades), [allPaper, paperTrades]);
  const visiblePaper = paperFilter === 'all' ? paperTrades
    : paperTrades.filter((t) => paperStrategyKey(t) === paperFilter);
  const filterGroup = paperFilter === 'all' ? paperGroups.total : paperGroups.groups.find((g) => g.key === paperFilter);

  // Активной может быть и бумажная сделка: движок ведёт её тем же кодом, что и настоящую,
  // — в этом и смысл, иначе сравнивать было бы не с чем.
  const trade = useMemo(
    () => trades.find((t) => t.id === activeId) || paperTrades.find((t) => t.id === activeId) || null,
    [trades, paperTrades, activeId],
  );
  // Бумажная сделка или настоящая — различие принципиальное, а не косметическое: у
  // бумажной в рынке НЕТ позиции. Всё, что закрывает сделку настоящей заявкой брокеру или
  // пишет фиксацию в коллекцию trades, для неё недопустимо (см. canOrderClose ниже).
  const isPaper = !!trade && (trade.paper === true || paperTrades.some((p) => p.id === trade.id));
  const timeframe = tfOverride || trade?.entryTimeframe || userProfile?.preferredTimeframe || 'H1';

  // Технический анализ — по инструменту открытой сделки или по инструменту из радара.
  // Та же тройка функций, что считает «Технический анализ сейчас» в радаре Журнала и в
  // Калькуляторе, поэтому цифры везде читаются одинаково.
  const taTicker = trade ? trade.ticker : previewTicker;
  const taType = trade ? (trade.instrumentType || 'stock') : previewType;
  const loadTa = useCallback(async (tfArg) => {
    if (!taTicker) return;
    const tf = tfArg || taTf || trade?.entryTimeframe || userProfile?.preferredTimeframe || 'D1';
    setTaState({ loading: true, data: null, error: null });
    try {
      const now = new Date();
      const cs = await fetchDailyCandles({
        ticker: taTicker, instrumentType: taType, toDate: now,
        tinkoffToken: userProfile?.tinkoffToken, timeframe: tf,
      });
      const indicators = computeIndicatorsAtEntry(cs, now);
      const patternsNow = computePatternsAtEntry(cs, now);
      const marketContext = computeMarketContextAtEntry(cs, now);
      if (!indicators) throw new Error('Нет исторических свечей по этому тикеру');
      setTaState({ loading: false, data: { indicators, patterns: patternsNow, marketContext, candles: cs }, error: null });
    } catch (e) {
      setTaState({ loading: false, data: null, error: describeLoadError(e) });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taTicker, taType, taTf, userProfile, trade]);

  // Сменился инструмент — старый анализ уже не про него. В предпросмотре график строится
  // из этих же данных, поэтому грузим сразу; при открытой сделке — только когда нажали кнопку.
  useEffect(() => {
    setTaState({ loading: false, data: null, error: null });
    setTaTf(null);
    setPreviewDir(null);
    if (taTicker && (!trade || taOpen)) loadTa(null);
  }, [taTicker, taType]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (trade && taOpen && !taState.data && !taState.loading && taTicker) loadTa(null);
  }, [taOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  // Инструмент открыт из радара (без сделки): как только свечи пришли, сразу показываем график — прокручиваем страницу к нему,
  // а не оставляем трейдера с шапкой и кнопкой «Технический анализ». Один раз на инструмент (не дёргаем при обновлении данных).
  const scrolledToChartFor = useRef(null);
  useEffect(() => {
    if (!previewTicker || trade) { scrolledToChartFor.current = null; return undefined; }
    if (!taState.data?.candles?.length || scrolledToChartFor.current === previewTicker) return undefined;
    scrolledToChartFor.current = previewTicker;
    const timer = setTimeout(() => document.getElementById('ck-chart')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 120);
    return () => clearTimeout(timer);
  }, [previewTicker, trade, taState.data]);

  // Готовность к входу по условиям стратегии — вместо профит-/лосс-систем, которым без
  // открытой позиции нечего оценивать (они считают пик, просадку и число баров с входа).
  // Условия входа те же, что проверяет робот и что показывает Калькулятор.
  const previewReady = useMemo(() => {
    if (trade || !taState.data || !strategy) return null;
    if (!(strategy.conditions?.length || strategy.customConditions?.length)) return null;
    const cs = taState.data.candles;
    const lastClose = cs?.[cs.length - 1]?.close ?? null;
    // Свои линии инструмента на том таймфрейме, который сейчас показан (условие «цена у моей линии»).
    const userLevels = userLevelsForChart(userProfile, taTicker, taTf || userProfile?.preferredTimeframe || 'D1', cs);
    const run = (direction) => evaluateStrategy(strategy, {
      indicators: taState.data.indicators,
      patterns: taState.data.patterns,
      marketContext: taState.data.marketContext,
      userLevels,
      direction,
      // Плана входа ещё нет — условия, привязанные к цене, судятся по последней цене.
      plan: { rr: null, riskPercent: null, marginUsagePercent: null, entryPrice: lastClose },
      manualChecks: {},
    });
    return { long: run('long'), short: run('short') };
  }, [trade, taState.data, strategy, userProfile?.chartDrawings, taTicker, taTf]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- состояние позиции по данным движка ---
  const recompute = useCallback(async () => {
    if (!trade) { setState(null); setCandles(null); return; }
    setComputing(true);
    setError(null);
    try {
      const cs = await fetchDailyCandles({
        ticker: trade.ticker,
        instrumentType: trade.instrumentType || 'stock',
        toDate: new Date(),
        timeframe,
        tinkoffToken: userProfile?.tinkoffToken,
      });
      if (!cs?.length) throw new Error('Нет свечей по этому инструменту');
      setCandles(cs);
      setPatterns(computePatternsAtEntry(cs, new Date()));

      const openedAt = resolveOpenedAt(trade);
      const entryIndex = indexAtOrBefore(cs, openedAt);
      if (entryIndex < 1) throw new Error('Дата входа вне загруженной истории — увеличьте период');

      const volume = parseFloat(trade.volume) || 1;
      const actualFills = (trade.legs || [])
        .filter((l) => l.type === 'close')
        .map((l) => ({
          index: Math.max(entryIndex + 1, indexAtOrBefore(cs, l.timestampUtc)),
          fraction: (parseFloat(l.quantity) || 0) / volume,
          price: parseFloat(l.price),
          timestampUtc: l.timestampUtc,
        }))
        .filter((f) => f.fraction > 0);

      const res = computeBothLines({
        candles: cs,
        entryIndex,
        direction: trade.direction === 'short' ? 'short' : 'long',
        entryPrice: parseFloat(trade.entryPrice),
        rules: trade.paperExitRules ?? exitRules,
        // stopIsSizingOnly — число из Калькулятора для расчёта объёма (ATR-порог, у
        // стратегии стоп сознательно выключен), не заявка на выход. Передать её сюда как
        // stopPrice значило бы заставить движок закрывать сделку по касанию этой цены —
        // ровно то сочетание («ATR-стоп поверх следящего выхода»), которое проверено и
        // оказалось хуже, чем стопа не иметь вовсе.
        stopPrice: (trade.stopLoss && !trade.stopIsSizingOnly) ? parseFloat(trade.stopLoss) : null,
        takePrice: trade.takeProfit ? parseFloat(trade.takeProfit) : null,
        actualFills,
        legacyPaperFills: trade.paper === true && !(trade.paperExitVersion >= 2),
        atr: trade.paperExitVersion >= 2 ? trade.entryIndicators?.atr14 ?? null : null,
        entryRsi14: trade.paperExitVersion >= 2 ? trade.entryIndicators?.rsi14 ?? null : null,
      });
      setState({ ...res, entryIndex, actualFills });
    } catch (e) {
      setError(describeLoadError(e) || 'Не удалось посчитать состояние позиции');
      setState(null);
    } finally {
      setComputing(false);
    }
  }, [trade, timeframe, exitRules, userProfile?.tinkoffToken]);

  // Выбрали другую сделку — сразу убираем свечи и расчёт предыдущей. Раньше они висели, пока грузятся новые,
  // и итог, «грязными» и число контрактов считались по чужим свечам: цифры мелькали и были неверными.
  useEffect(() => { setCandles(null); setState(null); setPatterns(null); }, [activeId]);
  useEffect(() => { recompute(); }, [recompute]);

  // Раз в минуту обновляем позицию сами, пока вкладка на виду, — раньше цены и итог
  // менялись только по кнопке «⟳ Обновить». С токеном Т-Банка свечи уже идут оттуда
  // (fetchDailyCandles выше), без токена — с Мосбиржи с задержкой ~15 минут.
  useEffect(() => {
    if (!trade) return undefined;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') recompute();
    }, 60000);
    return () => clearInterval(id);
  }, [trade, recompute]);

  // Метка входа для графика. useMemo — чтобы объект не пересоздавался на каждый рендер и график не перерисовывался зря.
  const tradeEntryMarker = useMemo(() => {
    const at = trade ? resolveOpenedAt(trade) : null;
    if (!at || Number.isNaN(at.getTime())) return null;
    return { date: at, price: parseFloat(trade.entryPrice) || null, direction: trade.direction, quantity: parseFloat(trade.volume) || null };
  }, [trade]);

  // Где система закрыла бы позицию (целиком или частями) — метки на графике рядом с реальными
  // операциями. Берутся из теневой линии: движок исполняет там каждый свой сигнал. У бумажной
  // сделки метки не нужны — её и так ведёт система, реальные операции там не с чем сравнивать.
  const systemMarkers = useMemo(() => {
    const sh = state?.shadow;
    if (isPaper || !sh || !candles?.length) return null;
    const out = [];
    const seen = new Set();
    const add = (index, text) => {
      const c = candles[index];
      if (!c || seen.has(index)) return;
      seen.add(index);
      out.push({ date: c.date, text });
    };
    (sh.fired || []).forEach((f) => add(f.index, f.fraction >= 0.999 ? 'Система: выход' : 'Система: часть'));
    if (sh.exit) add(sh.exit.index, 'Система: выход');
    return out.length ? out : null;
  }, [state, candles, isPaper]);

  // --- разбор по признакам на текущем баре ---
  const breakdowns = useMemo(() => {
    if (!state?.actual?.position || !candles?.length) return { profit: null, loss: null };
    const pos = state.actual.position;
    const i = candles.length - 1;
    const bar = candles[i];
    const ret = pos.direction === 'long'
      ? ((bar.close - pos.entryPrice) / pos.entryPrice) * 100
      : ((pos.entryPrice - bar.close) / pos.entryPrice) * 100;
    try {
      return {
        profit: computeProfitBreakdown(pos, bar, candles, i, ret),
        loss: computeLossBreakdown(pos, bar, candles, i, ret),
      };
    } catch { return { profit: null, loss: null }; }
  }, [state, candles]);

  const alerts = useMemo(() => {
    if (!state?.actual || !trade) return [];
    return evaluateAlerts(state.actual, trade, {
      ...DEFAULT_ALERT_PREFS, ...(userProfile?.alertPrefs || {}),
    });
  }, [state, trade, userProfile]);

  // --- деньги: те же поля, что использует Журнал ---
  const money = useMemo(() => {
    if (!state?.actual || !trade || !candles?.length) return null;
    const price = candles[candles.length - 1].close;
    const volume = parseFloat(trade.volume) || 1;
    const lot = parseFloat(trade.lot) || 1;
    // У сделки обычно уже есть своя ставка (сохранена при открытии) — используем её,
    // как и Журнал при закрытии. Запасной вариант — тариф из Настроек, а не выдуманное
    // 0.0006, которое не совпадает ни с одним реальным тарифом Т-Банка.
    const commRate = parseFloat(trade.commissionRate)
      || commissionRateFor(userProfile?.brokerTariff || DEFAULT_TARIFF, trade.instrumentType || 'stock').rate;
    const entry = parseFloat(trade.entryPrice);

    const remainingVol = (parseFloat(trade.remainingVolume ?? trade.volume) || 0);
    // Закрыть можно только целое число лотов/контрактов: 25% от трёх — это один, а не 0,75.
    const closingVol = remainingVol >= 1
      ? Math.min(remainingVol, Math.max(1, Math.round(remainingVol * (closeShare / 100))))
      : remainingVol;
    // Одна формула с Журналом (services/contractMath.js): у фьючерса стоимость шага уже включает лот.
    const gross = moveRub(trade, entry, price, closingVol);
    const commission = (positionValueRub(trade, entry, closingVol) + positionValueRub(trade, price, closingVol)) * commRate;
    return {
      price, remainingVol, closingVol, lot,
      gross, commission,
      net: (trade.pnl ?? 0) + gross - commission,
      realized: trade.pnl ?? 0,
      closedShare: volume > 0 ? ((volume - remainingVol) / volume) * 100 : 0,
    };
  }, [state, trade, candles, closeShare, userProfile?.brokerTariff]);

  // Плечо и ГО открытой сделки (записаны при открытии; у старой — восстановлены по цене входа и ГО, если они в ней есть).
  const tradeLev = useMemo(() => (trade ? tradeLeverage(trade) : null), [trade]);
  const positionResult = useMemo(() => {
    if (!trade || !money) return null;
    if (trade.instrumentType === 'future' && !(Number(trade.minStep) > 0 && Number(trade.minStepAmount) > 0)) return null;
    const entry = Number(trade.entryPrice);
    const rate = trade.commissionRate ?? commissionRateFor(userProfile?.brokerTariff || DEFAULT_TARIFF, trade.instrumentType || 'stock').rate;
    const gross = moveRub(trade, entry, money.price, money.remainingVol);
    const fees = (positionValueRub(trade, entry, money.remainingVol) + positionValueRub(trade, money.price, money.remainingVol)) * rate;
    return money.realized + gross - fees;
  }, [trade, money, userProfile?.brokerTariff]);
  const capitalAtEntry = Number(trade?.depositSize);
  const capitalReturn = positionResult != null && capitalAtEntry > 0 ? positionResult / capitalAtEntry * 100 : null;
  const marginReturn = positionResult != null && tradeLev?.marginTotal > 0 ? positionResult / tradeLev.marginTotal * 100 : null;

  // Похожие исторические ситуации — та же когорта (число фиксаций профит-системы) и
  // направление, что у сделки сейчас. Датасет собран на дневном графике; если сама сделка
  // ведётся на другом таймфрейме, честно показываем это несовпадение, а не молчим о нём.
  const similar = useMemo(() => {
    if (!sample || !state?.actual) return null;
    return findSimilar(sample, { cohort: state.actual.cohort, direction: trade?.direction === 'short' ? 'short' : 'long' });
  }, [sample, state, trade]);
  const goalProbability = useMemo(
    () => (similar ? probabilityOfGoal(similar.deciles, goal) : null),
    [similar, goal],
  );

  // Саму фиксацию/закрытие всегда делает Журнал — тем же расчётом (шаг цены, комиссия),
  // которым уже считает P&L. Кабина только подсказывает долю и открывает готовую модалку.
  const goToClose = useCallback((t, qty) => {
    const params = new URLSearchParams({ close: t.id });
    if (qty != null) params.set('qty', String(Math.max(1, Math.round(qty))));
    navigate(`/journal?${params.toString()}`);
  }, [navigate]);

  // Настоящей заявкой можно закрывать только то, что вообще можно купить/продать через
  // воркер: тикер разрешён (белый список или явный "*" на сервере), счета резолвятся.
  // Иначе кнопки просто нет — остаётся обычный путь через Журнал. Но молчать о ПРИЧИНЕ
  // нельзя: реальная жалоба — «снова не вижу кнопки фиксации» — оказалась именно этим:
  // тикер (фьючерс IMOEXF) не входил в белый список сервера, где были только акции.
  const tickerOrderable = !!(orderCfg?.enabled && trade?.ticker
    && (orderCfg.wildcard || orderCfg.whitelist?.includes(trade.ticker.toUpperCase())));
  // Закрывать настоящей заявкой можно только НАСТОЯЩУЮ позицию. У бумажной сделки в рынке
  // ничего нет: «Зафиксировать» по ней отправило бы брокеру реальную продажу бумаги,
  // которой у трейдера нет (а для шорта — покупку), и следом попыталось бы записать
  // фиксацию в trades по id из совсем другой коллекции. Поэтому у бумажных сделок кнопок
  // фиксации нет вовсе — вместо них «Повторить реальной заявкой», то есть ОТКРЫТИЕ.
  const canOrderClose = tickerOrderable && !isPaper;
  const canOrderRepeat = tickerOrderable && isPaper;
  const orderUnavailableReason = !trade || isPaper || canOrderClose ? null
    : !orderCfgLoaded ? null // конфиг ещё грузится — рано делать вывод
      : !orderCfg ? 'Не удалось получить настройки отправки заявок с сервера — заявку по этой сделке можно только записать вручную.'
        : !orderCfg.enabled ? 'Отправка заявок не настроена (см. Настройки → Отправка заявок брокеру).'
          : `${trade.ticker} нет в белом списке разрешённых инструментов на сервере — заявку по нему отправить нельзя, только записать вручную.`;
  // Почему кнопки повтора нет — те же причины, но формулировки про открытие, а не фиксацию.
  const repeatUnavailableReason = !isPaper || canOrderRepeat ? null
    : !orderCfgLoaded ? null
      : !orderCfg ? 'Не удалось получить настройки отправки заявок с сервера — повторить такую сделку можно только руками в приложении брокера.'
        : !orderCfg.enabled ? 'Отправка заявок не настроена (см. Настройки → Отправка заявок брокеру).'
          : `${trade.ticker} нет в белом списке разрешённых инструментов на сервере — заявку по нему отправить нельзя.`;

  const openCloseOrder = (lots) => {
    const l = Math.max(1, Math.round(lots));
    if (l < 1) return;
    setCloseOrder({ lots: l });
  };

  // Заявка на закрытие исполнилась → пишем фиксацию тем же кодом, что и ручное закрытие
  // в Журнале (services/tradeClose.js), только цена и объём — РЕАЛЬНЫЕ, из ответа
  // брокера, а не введённые на глаз.
  const handleCloseOrderPlaced = async (res) => {
    const lotsExecuted = res?.order?.lotsExecuted;
    const executedPrice = res?.order?.executedPrice;
    if (!(lotsExecuted > 0) || executedPrice == null) {
      // Закрывающая заявка принята, но ещё не исполнена: отмечаем её на сделке — по исполнению
      // приложение само закроет (services/pendingOrders.js), а не потеряет.
      if (trade && res?.order?.orderId) {
        try {
          await updateTrade(trade.id, { pendingClose: { orderId: res.order.orderId, accountId: res?.preview?.accountId || null, lots: res?.preview?.lots ?? null, placedAt: new Date().toISOString() } });
          toast.success('Заявка на закрытие ждёт исполнения — приложение само закроет сделку, когда она исполнится');
        } catch { /* отметка не критична */ }
      }
      return;
    }
    if (!trade) return;
    try {
      const commRate = parseFloat(trade.commissionRate)
        || commissionRateFor(userProfile?.brokerTariff || DEFAULT_TARIFF, trade.instrumentType || 'stock').rate;
      const { partial, remaining, pnl } = await applyTradeClose({
        trade, exitPrice: executedPrice, qty: lotsExecuted, closedAtDate: new Date(),
        commRate, userProfile, source: 'order',
      });
      const money2 = `${pnl > 0 ? '+' : ''}${pnl.toLocaleString('ru-RU')} ₽`;
      toast.success(partial
        ? `Зафиксировано ${lotsExecuted}: ${money2}. В рынке осталось ${remaining}.`
        : `Сделка закрыта. P&L: ${money2}`);
      const all = await getUserTrades(user.uid);
      const open = all.filter((t) => t.status === 'open' || t.status === 'partial');
      setTrades(open);
      setAllTrades(all);
      if (!open.some((t) => t.id === activeId)) setActiveId(open[0]?.id || null);
    } catch (e) {
      toast.error(e.message || 'Заявка исполнилась, но запись в Журнал не удалась — зафиксируйте вручную');
    }
  };

  // Повторить бумажную сделку своей, настоящей заявкой. Объём берётся тот же, что у
  // бумажной, — он посчитан по риску от РЕАЛЬНОГО капитала трейдера (calcTrade теми же
  // функциями, что и Калькулятор), так что подставлять что-то своё тут не нужно.
  // Исключение — riskTooBig: там объём условный, и об этом рядом с кнопкой сказано прямо.
  const openRepeatOrder = () => {
    const lots = Math.max(1, Math.round(parseFloat(trade?.volume) || 0));
    if (!(lots >= 1)) return;
    setRepeatDraft(String(lots));
  };
  const confirmRepeatDraft = () => {
    const lots = Math.round(parseFloat(String(repeatDraft).replace(',', '.')));
    if (!(lots >= 1)) { toast.error('Объём — целое число лотов, не меньше 1'); return; }
    setRepeatDraft(null);
    setRepeatOrder({ lots });
  };

  // Заявка на повтор исполнилась → в Журнале появляется НАСТОЯЩАЯ сделка трейдера. Сама
  // бумажная при этом продолжает жить своей жизнью: её ведёт и закроет робот по своим
  // правилам — в этом и смысл эксперимента, сравнить его решения со своими. Поэтому
  // бумажная не закрывается и не удаляется, а только помечается «повторена».
  const handleRepeatOrderPlaced = async (res) => {
    const lotsExecuted = res?.order?.lotsExecuted;
    const executedPrice = res?.order?.executedPrice;
    if (!(lotsExecuted > 0) || executedPrice == null) {
      // Повтор принят, но не исполнен: в Журнал ложится запись «ждёт исполнения».
      if (trade && res?.order?.orderId) {
        try {
          await addTrade(user.uid, {
            ticker: trade.ticker.toUpperCase(),
            date: new Date().toISOString().split('T')[0],
            openedAt: new Date().toISOString(),
            status: 'pending',
            direction: trade.direction === 'short' ? 'short' : 'long',
            entryPrice: res?.preview?.price ?? parseFloat(trade.entryPrice) ?? null,
            intendedEntryPrice: parseFloat(trade.entryPrice) || null,
            exitPrice: null,
            stopLoss: trade.stopLoss ?? null,
            takeProfit: trade.takeProfit ?? null,
            volume: res?.preview?.lots ?? parseFloat(trade.volume) ?? 1,
            lot: parseFloat(trade.lot) || 1,
            instrumentType: trade.instrumentType || 'stock',
            isFuture: (trade.instrumentType || 'stock') === 'future',
            minStep: parseFloat(trade.minStep) || null,
            minStepAmount: parseFloat(trade.minStepAmount) || null,
            commissionRate: parseFloat(trade.commissionRate) || null,
            pnl: null,
            source: 'paper-repeat',
            orderId: res.order.orderId,
            orderAccountId: res?.preview?.accountId || null,
            pendingOrder: { orderId: res.order.orderId, accountId: res?.preview?.accountId || null, lots: res?.preview?.lots ?? null, price: res?.preview?.price ?? null, placedAt: new Date().toISOString() },
            entryTimeframe: trade.entryTimeframe || null,
            entryStrategyId: trade.entryStrategyId || null,
            entryStrategyName: trade.entryStrategyName || null,
            repeatedFromPaperId: trade.id,
          });
          toast.success('Заявка ждёт исполнения — записана в Журнал с пометкой, приложение само проверит её');
        } catch { /* запись не критична — заявка у брокера */ }
      }
      return;
    }
    if (!trade) return;
    const openedAtDate = new Date();
    const lot = parseFloat(trade.lot) || 1;
    const commRate = parseFloat(trade.commissionRate)
      || commissionRateFor(userProfile?.brokerTariff || DEFAULT_TARIFF, trade.instrumentType || 'stock').rate;
    try {
      await addTrade(user.uid, {
        ticker: trade.ticker.toUpperCase(),
        date: openedAtDate.toISOString().split('T')[0],
        openedAt: openedAtDate.toISOString(),
        status: 'open',
        direction: trade.direction === 'short' ? 'short' : 'long',
        entryPrice: executedPrice,
        // Цена бумажной сделки — это ПЛАН (открытие бара, на котором сошлись условия), а
        // исполнилось по своей цене и, как правило, позже. Разбор сделки сможет честно
        // сравнить одно с другим, а не подменить факт планом.
        intendedEntryPrice: parseFloat(trade.entryPrice) || null,
        exitPrice: null,
        stopLoss: trade.stopLoss ?? null,
        takeProfit: trade.takeProfit ?? null,
        volume: lotsExecuted,
        lot,
        instrumentType: trade.instrumentType || 'stock',
        isFuture: (trade.instrumentType || 'stock') === 'future',
        minStep: parseFloat(trade.minStep) || null,
        minStepAmount: parseFloat(trade.minStepAmount) || null,
        // ГО и плечо на момент открытия берём из бумажной сделки (её считал робот по тому же ГО); плечо пересчитываем по цене исполнения.
        ...(trade.marginPerContract > 0 && (trade.instrumentType || 'stock') === 'future' ? {
          marginPerContract: trade.marginPerContract,
          marginSide: trade.marginSide || null,
          marginSource: trade.marginSource || null,
          leverageAtEntry: rubPerPoint({ ...trade, lot }) > 0
            ? leverageValue(leverageOf(executedPrice * rubPerPoint({ ...trade, lot }), trade.marginPerContract))
            : (trade.leverageAtEntry || null),
        } : {}),
        commissionRate: commRate,
        commission: Math.round(positionValueRub({ ...trade, lot }, executedPrice, lotsExecuted) * commRate),
        depositSize: parseFloat(userProfile?.depositSize) || 0,
        pnl: null,
        source: 'paper-repeat',
        orderId: res?.order?.orderId || null,
        orderAccountId: res?.preview?.accountId || null,
        entryTimeframe: trade.entryTimeframe || null,
        entryStrategyId: trade.entryStrategyId || null,
        entryStrategyName: trade.entryStrategyName || null,
        strategyMatchAtEntry: trade.entryTotal
          ? { passed: trade.entryPassed ?? null, total: trade.entryTotal, percent: trade.entryPercent ?? null }
          : null,
        // Из какой бумажной сделки повторено — чтобы позже можно было сравнить пару
        // «система вошла тогда-то по такой цене / я повторил тогда-то по такой».
        repeatedFromPaperId: trade.id,
      });
      try {
        await updatePaperTrade(trade.id, { repeatedAt: openedAtDate.toISOString() });
      } catch { /* отметка не критична — сделка в Журнале уже есть, это главное */ }
      toast.success(`Записано в Журнал: ${lotsExecuted} по ${executedPrice}`);
      const all = await getUserTrades(user.uid);
      setTrades(all.filter((t) => t.status === 'open' || t.status === 'partial'));
      setAllTrades(all);
      getOpenPaperTrades(user.uid).then(setPaperTrades).catch(() => {});
    } catch (e) {
      toast.error(e.message || 'Заявка исполнилась, но записать в Журнал не удалось — заведите сделку вручную');
    }
  };

  // CandleChart ждёт ОБЪЕКТЫ {key, label, ...} — Журнал передаёт именно их через
  // availableTimeframes. Здесь раньше передавались строки ('M5', 'H1', …), поэтому
  // tf.key был undefined: над графиком рисовались пустые кнопки без подписи, и нажатие
  // на них ничего не переключало (реальная жалоба: «пять непонятных пустых окошек»).
  const tfOptions = useMemo(
    () => availableTimeframes(!!userProfile?.tinkoffToken),
    [userProfile?.tinkoffToken],
  );

  // Корзины портфеля из Сопровождения убраны (решение владельца, 2026-11-15): это про деление денег — они в «Капитале».

  // Режим наблюдения стратегии прямо с плашки обзора: бумажные сделки идут, уведомлений нет.
  // Сколько открытых бумажных сигналов каждой стратегии ждут вашей отметки («вошёл / пропустил»).
  const pendingByStrategy = useMemo(() => {
    const out = {};
    for (const t of paperTrades) {
      if (summarizeDecisions(t).last) continue;
      const k = t.entryStrategyId || t.entryStrategyName;
      if (k) out[k] = (out[k] || 0) + 1;
    }
    return out;
  }, [paperTrades]);

  // Линза графика и анализа = выбор «Смотрю через» (scopeId): «Без стратегии» — стандартные данные, иначе — по стратегии.
  // Раньше было три отдельных выбора (стратегия сверху, полоса режима и линза над графиком) — теперь один.
  const taLensId = scopeId === 'all' ? '' : scopeId;
  const taLensStrategy = useMemo(() => strategies.find((x) => x.id === taLensId) || null, [strategies, taLensId]);
  const taView = useMemo(
    () => resolveTaView({ prefs: userProfile?.taPrefs, strategy: taLensStrategy }),
    [userProfile?.taPrefs, taLensStrategy],
  );
  const taLayerPreset = useMemo(
    () => (taLensStrategy ? chartLayersFor(taView.visible) : null),
    [taLensStrategy, taView],
  );

  const toggleObserveFor = async (id) => {
    const cur = strategies.find((x) => x.id === id);
    if (!cur) return;
    const next = strategies.map((x) => (x.id === id ? setObserve(x, !isObserved(x)) : x));
    try {
      await updateUserProfile({ strategies: next });
      toast.success(isObserved(cur) ? 'Наблюдение выключено — уведомления вернутся' : 'Режим наблюдения: сделки идут, уведомлений нет');
    } catch {
      toast.error('Не удалось сохранить');
    }
  };

  // --- третья линия: как эту же сделку вела бы ДРУГАЯ стратегия ---
  // Две основные линии отвечают на вопрос «слушался я движка или нет». Эта отвечает на
  // другой: «а стоило ли вообще вести сделку по этим правилам». Считается тем же движком,
  // на тех же свечах и с тем же баром входа — меняются только правила выхода, режим
  // shadow (движок исполняет каждый свой сигнал).
  const [compareId, setCompareId] = useState('');
  const compareStrategy = useMemo(
    () => strategies.find((s) => s.id === compareId) || null,
    [strategies, compareId],
  );
  const compareLine = useMemo(() => {
    if (!compareStrategy || !trade || !candles?.length || state?.entryIndex == null) return null;
    try {
      return computeLiveState({
        candles,
        entryIndex: state.entryIndex,
        direction: trade.direction === 'short' ? 'short' : 'long',
        entryPrice: parseFloat(trade.entryPrice),
        rules: compareStrategy.exitRules || {},
        // stopIsSizingOnly — число из Калькулятора для расчёта объёма (ATR-порог, у
        // стратегии стоп сознательно выключен), не заявка на выход. Передать её сюда как
        // stopPrice значило бы заставить движок закрывать сделку по касанию этой цены —
        // ровно то сочетание («ATR-стоп поверх следящего выхода»), которое проверено и
        // оказалось хуже, чем стопа не иметь вовсе.
        stopPrice: (trade.stopLoss && !trade.stopIsSizingOnly) ? parseFloat(trade.stopLoss) : null,
        takePrice: trade.takeProfit ? parseFloat(trade.takeProfit) : null,
        mode: 'shadow',
      });
    } catch { return null; }
  }, [compareStrategy, trade, candles, state?.entryIndex]);

  if (loading) return <div className="ck-wrap"><div className="ck-loading">Загружаю открытые позиции…</div></div>;

  // Раньше здесь были две отдельные заглушки — «предпросмотр инструмента из радара» и
  // «открытых позиций нет», у каждой своя урезанная вёрстка. Реальная просьба: Сопровождение
  // выглядит ОДИНАКОВО и когда сделка есть, и когда её нет — те же верхняя панель, левая
  // колонка (позиции, бумажные, радар) и правая часть; без сделки в правой части просто
  // нет того, что относится к позиции. Поэтому теперь единая вёрстка ниже.

  const a = state?.actual;
  const s = state?.shadow;
  // От каких денег считается риск этой сделки: корзина стратегии (если включён портфель и стратегия в нём) или весь
  // счёт. Тот же расчёт, что в Калькуляторе (capitalForStrategy) — строка рядом с заявкой, чтобы было видно, откуда
  // взялся объём (решение владельца, 2026-11-16).
  const riskBase = (() => {
    if (!userProfile || isPaper || !(trade || previewTicker)) return null;
    const sid = trade ? trade.entryStrategyId : strategy?.id;
    const computed = computeBaskets({ userProfile, strategies, trades: allTrades });
    const row = computed.enabled && sid ? computed.baskets.find((b) => b.strategyId === sid) : null;
    if (row) return { basket: true, name: row.name, sharePct: row.sharePct, rub: row.balance };
    return { basket: false, rub: computeLiveBalance(allTrades, userProfile.depositSize ?? 0, userProfile.depositSetAt), portfolioOn: computed.enabled };
  })();
  const riskBaseLine = riskBase && riskBase.rub > 0 ? (
    <div className="ck-order-base" title="Риск на сделку в процентах считается от этих денег. Корзины настраиваются в разделе «Капитал»">
      {riskBase.basket
        ? <>Риск считается от корзины «{riskBase.name}» ({ruNum(riskBase.sharePct, 0)} %): <b>{Math.round(riskBase.rub).toLocaleString('ru-RU')} ₽</b></>
        : <>Риск считается от всего счёта: <b>{Math.round(riskBase.rub).toLocaleString('ru-RU')} ₽</b>{riskBase.portfolioOn ? ' — этой стратегии нет в корзинах' : ''}</>}
      {' '}<Link to="/capital">Капитал</Link>
    </div>
  ) : null;
  // Какие вкладки есть под графиком: у сделки — «Позиция», у инструмента без сделки — «Вход».
  const ckTabs = trade
    ? [['position', 'Позиция'], ['ta', 'Тех. анализ'], ...(similar && usesProfitSystem ? [['similar', 'Похожие ситуации']] : []), ['news', 'Новости']]
    : previewTicker ? [['entry', 'Вход'], ['ta', 'Тех. анализ'], ['news', 'Новости']] : [];
  const tabNow = ckTabs.some((t) => t[0] === ckTab) ? ckTab : (ckTabs[0]?.[0] || null);
  const pickTab = (id) => { setCkTab(id); setTaOpen(id === 'ta'); };
  // Для короткой заявки: последняя цена и ATR(14) по свечам графика инструмента.
  const entryBars = !trade && previewTicker ? (taState.data?.candles || []) : [];
  const entryLast = entryBars.length ? entryBars[entryBars.length - 1].close : null;
  const entryAtr = entryBars.length > 15 ? atrOf(entryBars.slice(-60), 14) : null;
  const roundPx = (v) => Number(Number(v).toPrecision(6));
  const entryStopNum = parseFloat(String(entryStop).replace(',', '.'));
  const entryTakeNum = parseFloat(String(entryTake).replace(',', '.'));
  const entrySide = entryLast && entryStopNum > 0 ? (entryStopNum < entryLast ? 'long' : 'short') : null;
  const entryRR = entrySide && entryTakeNum > 0 && Math.abs(entryLast - entryStopNum) > 0
    ? Math.abs(entryTakeNum - entryLast) / Math.abs(entryLast - entryStopNum) : null;
  const calcLink = (ticker, type, extra = {}) => {
    const q = new URLSearchParams({ ticker, type: type || 'stock' });
    for (const [k, v] of Object.entries(extra)) if (v != null && v !== '' && !Number.isNaN(v)) q.set(k, String(v));
    return `/calculator?${q.toString()}`;
  };
  // «Вошёл пробно» по сигналу системы: пробная сделка без денег в Тренажёр (Живые цены). Исполнится по открытию
  // следующей свечи графика; стоп — из сигнала (можно поправить), риск — ваш обычный процент от счёта.
  const trialSel = !trade && !previewTicker && trialId ? (trialTrades.find((t) => t.id === trialId) || null) : null;
  const trialDefaults = trade && isPaper ? {
    stop: trade.stopLoss || null,
    riskMoney: (computeLiveBalance(allTrades, userProfile?.depositSize ?? 0, userProfile?.depositSetAt) * (parseFloat(userProfile?.maxRiskPerTrade) || 1)) / 100,
  } : null;
  const placeTrial = async ({ stop, riskMoney }) => {
    const bars = candles || [];
    const last = bars[bars.length - 1];
    if (!trade || !last) throw new Error('График ещё не загрузился — попробуйте через секунду');
    const side = trade.direction === 'short' ? 'short' : 'long';
    const dir = side === 'long' ? 1 : -1;
    const take = trade.takeProfit && (trade.takeProfit - last.close) * dir > 0 ? trade.takeProfit : null;
    const tf = TIMEFRAMES[timeframe] || TIMEFRAMES.D1;
    const doc = createLiveOrder({
      side, stop, take, riskMoney, ticker: trade.ticker, instrumentType: trade.instrumentType || 'stock',
      timeframe, tfMinutes: tf.minutes, lastCandleDate: last.date, lastPrice: last.close,
      strategyId: trade.entryStrategyId || null, strategyName: trade.entryStrategyName || null,
    });
    const extra = { fromSignal: true, paperTradeId: trade.id };
    const ref = await addTrainerTrade(user.uid, { ...doc, ...extra });
    setTrialTrades((list) => [{ id: ref.id, ...doc, ...extra }, ...list]);
    setTrialCandles((m) => ({ ...m, [`${trade.ticker}|${timeframe}`]: bars }));
    return ref.id;
  };
  // Перенос стопа: меняется запись сделки (план), а не заявка у брокера.
  const saveStop = async () => {
    const v = parseFloat(String(stopDraft).replace(',', '.'));
    if (!(v > 0)) { toast.error('Укажите цену стопа'); return; }
    try {
      await updateTrade(trade.id, { stopLoss: v, stopIsSizingOnly: false });
      const patch = (list) => list.map((t) => (t.id === trade.id ? { ...t, stopLoss: v, stopIsSizingOnly: false } : t));
      setTrades(patch);
      setAllTrades(patch);
      setStopDraft(null);
      toast.success(`Стоп перенесён на ${v}`);
    } catch (e) {
      toast.error('Не удалось сохранить стоп: ' + (e.message || 'ошибка'));
    }
  };
  const base = (!showMe && s) ? s : a;
  const verdictAction = alerts.some((x) => x.severity === 'action' || x.severity === 'danger');

  return (
    <div className="ck-wrap">
      <div className="ck-top">
        <div>
          <h1 className="ck-title">Сопровождение</h1>
          <div className="ck-sub">{trade ? (isPaper ? 'Сделка системы: график, ход и ваши решения' : 'Ваша позиция: график, результат и управление') : trialSel ? 'Пробная сделка без денег: график и ведение' : 'Выберите позицию или инструмент в радаре — откроется график'}</div>
        </div>
        <div className="ck-top-right">
          <button className="ck-btn" onClick={toggleSide} title={sideHidden ? 'Показать списки: мои позиции, сделки системы, радар' : 'Убрать списки — график займёт всю ширину'}>
            <Icon name={sideHidden ? 'menu' : 'expand'} size={14} style={{ marginRight: 6 }} />{sideHidden ? 'Показать списки' : 'Скрыть списки'}
          </button>
          <button className="ck-btn" onClick={recompute} disabled={computing} title="Пересчитать сейчас" aria-label="Обновить">
            <Icon name="refresh" size={14} />{computing ? <span style={{ marginLeft: 6 }}>Считаю…</span> : null}
          </button>
        </div>
      </div>

      {noExitRules && (
        <div className="ck-strategy-warn">
          У стратегии «{strategy?.name || 'без названия'}» не настроены правила ведения позиции —
          вкладке нечем считать: ни пика, ни счёта систем, ни предложений по фиксации.
          Откройте <Link to="/strategies">Стратегии → правила выхода</Link> и включите хотя бы трейлинг.
          {strategies.length < 2 && ' Там же можно завести вторую стратегию, чтобы переключаться между ними здесь.'}
        </div>
      )}

      {/* «Смотрю через»: один выбор на весь экран. «Без стратегии» — просто терминал: график, позиции, заявка.
          Стратегия — экран говорит только о ней: её сделки системы, готовность к входу, правила ведения, линза графика. */}
      {strategies.length > 0 && (
        <nav className="ck-scope" aria-label="Смотрю через">
          <span className="ck-scope-label">Смотрю через</span>
          <button className={scopeId === 'all' ? 'on' : ''} onClick={() => chooseScope('all')} title="Без стратегии: график, позиции и заявка, как в обычном терминале">
            Без стратегии
          </button>
          {scopeStrategies.map((st) => (
            <button key={st.id} className={scopeId === st.id ? 'on' : ''} onClick={() => chooseScope(st.id)} title={st.name}>
              {st.name || 'Без названия'}
            </button>
          ))}
        </nav>
      )}

      {/* Сделка была открыта по одной стратегии, а вкладка сейчас ведёт её по другой —
          это законный режим «примерить другие правила», но он должен быть виден. */}
      {trade?.entryStrategyName && strategy?.name && trade.entryStrategyName !== strategy.name && (
        <div className="ck-strategy-warn">
          Сделка открыта по стратегии «{trade.entryStrategyName}», а вкладка сейчас считает
          по «{strategy.name}» — правила выхода отличаются.
        </div>
      )}

      <div className={`ck-layout ${sideHidden ? 'side-hidden' : ''}`}>
        {/* ---------- сайдбар: позиции, лесенка, радар — одна колонка, каждая секция
            сворачивается сама по себе, без пустых мест на месте свёрнутого блока ---------- */}
        {!sideHidden && <aside className="ck-side scroll-box">
          {prefs.showPositions && <CollapsibleSection title="Мои позиции" badge={trades.length + trialTrades.length || null}>
            <div className="ck-pos-list">
              {trades.filter((t) => scopeId === 'all' || !t.entryStrategyId || t.entryStrategyId === scopeId).map((t) => {
                const on = t.id === activeId;
                const rem = parseFloat(t.remainingVolume ?? t.volume) || 0;
                const vol = parseFloat(t.volume) || 0;
                return (
                  <div key={t.id} className={`ck-pos ${on ? 'on' : ''}`}>
                    <button className="ck-pos-main" onClick={() => selectTrade(t.id)}>
                      <div className="ck-pos-row">
                        <span className="ck-ticker">{t.ticker}</span>
                        <span className={`ck-dir ${t.direction}`}>{t.direction === 'long' ? 'ЛОНГ' : 'ШОРТ'}</span>
                      </div>
                      <div className="ck-pos-sub">
                        {t.status === 'partial' ? `в рынке ${fmtNum(rem, 0)} из ${fmtNum(vol, 0)}` : `${fmtNum(vol, 0)} ${t.instrumentType === 'future' ? 'конт.' : 'лот.'}`}
                      </div>
                      <div className="ck-pos-sub">вход {fmtNum(t.entryPrice)}{levSuffix(t)}</div>
                    </button>
                    <button className="ck-pos-close" onClick={() => goToClose(t)} title="Закрыть или зафиксировать часть">
                      Закрыть
                    </button>
                  </div>
                );
              })}
              {/* Пробные сделки (без денег): рядом с реальными, с меткой. Суммы с реальными не складываются. Ведутся здесь. */}
              {trialTrades.filter((t) => scopeId === 'all' || !t.strategyId || t.strategyId === scopeId).map((t) => (
                <div key={`trial-${t.id}`} className={`ck-pos ck-pos-trial ${trialSel?.id === t.id ? 'on' : ''}`}>
                  <button className="ck-pos-main" onClick={() => selectTrial(t.id)} title="Пробная сделка без денег — открыть и вести">
                    <div className="ck-pos-row">
                      <span className="ck-ticker">{t.ticker}</span>
                      <span className={`ck-dir ${t.side}`}>{t.side === 'long' ? 'ЛОНГ' : 'ШОРТ'}</span>
                      <span className="ck-tag-trial">пробная</span>
                    </div>
                    <div className="ck-pos-sub">
                      {t.status === 'pending' ? `ждёт исполнения · стоп ${fmtNum(t.orderStop)}` : `вход ${fmtNum(t.entryPrice)} · стоп ${fmtNum(t.stopPrice)}`}
                    </div>
                    <div className="ck-pos-sub">
                      {t.status === 'closed' ? `закрыта ${t.r >= 0 ? '+' : '−'}${Math.abs(t.r || 0).toFixed(2).replace('.', ',')}R` : t.status === 'cancelled' ? 'отменена' : `без денег · риск ${Math.round(t.riskMoney || 0).toLocaleString('ru-RU')} ₽`}
                    </div>
                  </button>
                </div>
              ))}
              {trialTrades.length > 0 && trades.length > 0 && (
                <div className="ck-basket-note" style={{ margin: '4px 2px 0' }}>Реальные и пробные вместе. Суммы не складываются.</div>
              )}
            </div>
          </CollapsibleSection>}

          {/* Бумажные сделки — отдельной группой, а не вперемешку с настоящими. Их
              открывает и закрывает робот, поэтому кнопки «Закрыть» здесь нет: закрыть
              бумажную сделку руками означало бы вмешаться в тот самый эксперимент, ради
              которого она и заведена. */}
          {prefs.showPaper && <CollapsibleSection title="Сделки системы" badge={paperTrades.length || null} defaultOpen={prefs.paperOpen}>
            <div className="ck-basket-note">
              Их ведёт робот по списку радара: реальных денег не касаются и в Журнал,
              депозит и отчёты не попадают. У каждой стратегии своя лента — их не сравнивают
              между собой, а смотрят по отдельности.
            </div>
            {/* Вкладки по стратегиям — только когда стратегий больше одной. */}
            {paperGroups.groups.length > 1 && (
              <div className="ck-paper-tabs">
                <button className={paperFilter === 'all' ? 'on' : ''} onClick={() => setPaperFilter('all')}>
                  Все <span>{paperTrades.length}</span>
                </button>
                {paperGroups.groups.map((g) => (
                  <button key={g.key} className={paperFilter === g.key ? 'on' : ''} onClick={() => setPaperFilter(g.key)} title={g.label}>
                    {g.label} <span>{g.open}</span>
                  </button>
                ))}
              </div>
            )}
            {filterGroup && (filterGroup.closed > 0 || filterGroup.open > 0) && (
              <div className="ck-paper-sum">
                <span>открыто <b>{filterGroup.open}</b></span>
                <span>закрыто <b>{filterGroup.closed}</b></span>
                {filterGroup.closed > 0 && (
                  <>
                    <span>итог <b className={filterGroup.pnl >= 0 ? 'up' : 'down'}>{fmtRub(filterGroup.pnl)}</b></span>
                    <span>прибыльных <b>{Math.round(filterGroup.winrate)}%</b></span>
                    {filterGroup.avgHoldDays != null && <span>держит в среднем <b>{filterGroup.avgHoldDays < 1 ? `${Math.max(1, Math.round(filterGroup.avgHoldDays * 24))} ч` : `${fmtNum(filterGroup.avgHoldDays, 1)} дн`}</b></span>}
                  </>
                )}
              </div>
            )}
            <div className="ck-pos-list">
              {visiblePaper.map((t) => {
                // Кнопка «Повторить» прямо в строке — тем же окном подтверждения, что и в панели
                // сделки. Видна только когда сервер заявок готов и тикер разрешён.
                const orderable = !!(orderCfg?.enabled && (orderCfg.wildcard || orderCfg.whitelist?.includes(String(t.ticker).toUpperCase())));
                return (
                  <div key={t.id} className={`ck-pos ${t.id === activeId ? 'on' : ''}`}>
                    <button className="ck-pos-main" onClick={() => selectTrade(t.id)}>
                      <div className="ck-pos-row">
                        <span className="ck-ticker">{t.ticker}</span>
                        <span className={`ck-dir ${t.direction}`}>
                          {t.direction === 'short' ? 'ШОРТ' : 'ЛОНГ'}
                        </span>
                      </div>
                      {/* Стратегия, которая открыла сделку, и её таймфрейм — чтобы ленты разных
                          горизонтов не путались в общем списке. */}
                      {(t.entryStrategyName || t.entryTimeframe) && (
                        <div className="ck-pos-strat">
                          {t.entryStrategyName || 'Без стратегии'}{t.entryTimeframe ? ` · ${t.entryTimeframe}` : ''}
                        </div>
                      )}
                      {/* «объём условный» — по правилам риска денег на такую позицию не
                          хватает, робот открыл её одним контрактом только ради наблюдения. */}
                      <div className="ck-pos-sub">
                        {fmtNum(parseFloat(t.volume) || 0, 0)} {t.instrumentType === 'future' ? 'конт.' : 'лот.'} · вход {fmtNum(t.entryPrice)}{levSuffix(t)}
                        {t.reconstructed ? ' · восстановлено по свечам' : ''}
                        {t.reconstructed && t.sizingApprox ? ' · расчётный объём' : ''}
                        {t.riskTooBig ? ' · объём условный' : ''}
                        {t.repeatedAt ? ' · повторена' : ''}
                      </div>
                    </button>
                    {orderable && !t.repeatedAt && (
                      <button
                        className="ck-pos-close"
                        title="Открыть такую же настоящую позицию (будет окно подтверждения)"
                        onClick={() => {
                          selectTrade(t.id);
                          setRepeatDraft(String(Math.max(1, Math.round(parseFloat(t.volume) || 1))));
                        }}
                      >
                        Повторить
                      </button>
                    )}
                  </div>
                );
              })}
              {!visiblePaper.length && (
                <div className="ck-radar-empty">
                  {paperFilter === 'all'
                    ? 'Пока ни одной. Робот проверяет список радара каждые 15 минут в торговые часы и откроет сделку сам, когда по инструменту сойдутся условия стратегии.'
                    : 'У этой стратегии сейчас нет открытых бумажных сделок.'}
                </div>
              )}
            </div>
          </CollapsibleSection>}

          {prefs.showRadar && <RadarPanel filterId={scopeId} onFilterChange={(v) => { if (v !== scopeId) chooseScope(v); }} onItems={setRadarItems} />}
        </aside>}
        {/* Радар нужен обзору (плашки считают «готово к входу»), даже когда панель скрыта: монтируем
            его невидимо, чтобы данные продолжали загружаться. */}
        {(sideHidden || !prefs.showRadar) && <div className="ck-hidden-radar" aria-hidden="true"><RadarPanel filterId={scopeId} onFilterChange={() => {}} onItems={setRadarItems} /></div>}

        {/* ---------- кабина ---------- */}
        <main className="ck-main">
          {error && <div className="ck-panel ck-error">{error}</div>}

          {trialSel && (
            <TrialTradeView
              trial={trialSel}
              candles={trialCandles[liveKeyOf(trialSel)]}
              onSave={saveTrial}
              onRefresh={() => refreshTrials(false)}
              refreshing={trialRefreshing}
              signal
              chartHeight={CHART_HEIGHTS[prefs.chartHeight]}
              panelRight={prefs.orderPanel === 'right'}
            />
          )}

          {/* Инструмент из радара без сделки: шапка того же вида, что у сделки, только без
              двух линий «ты / система» — им без позиции нечего показывать. */}
          {!trade && previewTicker && (
            <section className="ck-panel ck-head">
              <div className="ck-head-id">
                <span className="ck-head-ticker">{previewTicker}</span>
                {catalogEntry(previewTicker) && (
                  <span className="ck-line-sub">{catalogEntry(previewTicker).name}</span>
                )}
              </div>
              {previewType === 'future' && (
                <ContractStrip ticker={previewTicker} deposit={parseFloat(userProfile?.depositSize) || 0} maxMarginPercent={parseFloat(userProfile?.maxMarginPercent) || 30} />
              )}
              <div className="ck-line-sub">
                По инструменту сейчас нет ни твоей, ни бумажной сделки. График — ниже; готовность к входу и технический анализ — во вкладках под ним.
              </div>
            </section>
          )}

          {/* Пока ничего не выбрано: обзор стратегий (или карточка одной, если выбрана) и одна строка
              подсказки. Отдельной большой панели «Выберите инструмент» больше нет — она висела
              пустым окном под обзором. */}
          {!trade && !previewTicker && !trialSel && (
            <>
              <StrategyOverview
                strategies={scopeId === 'all' ? scopeStrategies : strategies.filter((x) => x.id === scopeId)}
                knownIds={strategies.map((x) => x.id)}
                groups={scopeId === 'all' ? paperGroups.groups : paperGroups.groups.filter((g) => g.key === scopeId)}
                radar={radarByStrategy}
                onPick={chooseScope}
                onOpenTicker={(c) => navigate(`/cockpit?previewTicker=${encodeURIComponent(c.ticker)}&previewType=${encodeURIComponent(c.instrumentType || 'stock')}`)}
                onToggleObserve={toggleObserveFor}
                pending={pendingByStrategy}
                single={scopeId !== 'all'}
              />
              {scopeId !== 'all' && (() => {
                const st = strategies.find((x) => x.id === scopeId);
                if (!st) return null;
                const on = (st.conditions || []).filter((c) => c.enabled);
                const label = (c) => {
                  const def = CONDITION_CATALOG.find((d) => d.id === c.id);
                  const p = c.param ?? def?.defaultParam;
                  return def ? (p != null ? def.label.replace('X', p) : def.label) : c.id;
                };
                const er = st.exitRules || {};
                const exits = [er.trailEnabled && 'следящий выход', er.profitCaptureEnabled && 'профит-система', er.trailLossRule === 'score' && 'лосс-система'].filter(Boolean);
                return (
                  <section className="ck-panel">
                    {(() => {
                      const g = paperGroups.groups.find((x) => x.key === st.id);
                      const rd = radarByStrategy[st.id] || { total: 0, hot: 0 };
                      const mine = paperTrades.filter((t) => paperStrategyKey(t) === st.id);
                      const pnlCls = g && g.closed ? (g.pnl >= 0 ? 'up' : 'down') : '';
                      return (
                        <>
                          <div className="ss-stats">
                            <div className="ss-stat"><b>{g?.open ?? 0}</b><span>открыто</span></div>
                            <div className="ss-stat"><b>{g?.closed ?? 0}</b><span>закрыто</span></div>
                            <div className="ss-stat"><b className={pnlCls}>{g && g.closed ? fmtRub(g.pnl) : '—'}</b><span>итог закрытых</span></div>
                            <div className="ss-stat"><b>{g && g.closed ? `${Math.round(g.winrate)}%` : '—'}</b><span>прибыльных</span></div>
                            <div className="ss-stat"><b>{rd.total}</b><span>в радаре · готово {rd.hot}</span></div>
                          </div>
                          <h3 style={{ marginTop: 0 }}>Открытые бумажные сделки</h3>
                          {mine.length ? (
                            <table className="ss-table">
                              <thead><tr><th>Инструмент</th><th>Сторона</th><th>Вход</th><th>Объём</th><th>Ваша отметка</th></tr></thead>
                              <tbody>
                                {mine.map((t) => (
                                  <tr key={t.id} className="ss-row" onClick={() => selectTrade(t.id)}>
                                    <td style={{ fontWeight: 600 }}>{t.ticker}</td>
                                    <td className={t.direction === 'short' ? 'down' : 'up'} style={{ color: t.direction === 'short' ? 'var(--red)' : 'var(--green)' }}>{t.direction === 'short' ? 'шорт' : 'лонг'}</td>
                                    <td>{fmtNum(t.entryPrice)}</td>
                                    <td>{fmtNum(parseFloat(t.volume) || 0, 0)}</td>
                                    <td>{statusLine(t) || <span className="ck-line-sub">не отмечено</span>}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          ) : <div className="ck-line-sub" style={{ marginBottom: 6 }}>Открытых бумажных сделок сейчас нет.</div>}
                          <h3 style={{ margin: '16px 0 6px' }}>Условия входа</h3>
                        </>
                      );
                    })()}
                    <h3 style={{ margin: "0 0 6px", fontSize: 12, color: "var(--text-muted)" }}>Правила «{st.name || 'стратегия'}»</h3>
                    <div className="ck-line-sub" style={{ marginBottom: 8 }}>
                      Порог готовности к входу: {st.readinessThreshold != null ? `${st.readinessThreshold}%` : 'не задан'} · выход: {exits.length ? exits.join(', ') : 'не настроен'}
                    </div>
                    {on.length || (st.customConditions || []).length ? (
                      <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7, fontSize: 13 }}>
                        {on.map((c) => <li key={c.id}>{label(c)}</li>)}
                        {(st.customConditions || []).map((c) => <li key={c.id}>{c.label} <span className="ck-line-sub">(отмечается вручную)</span></li>)}
                      </ul>
                    ) : <div className="ck-line-sub">Условий входа нет — <Link to="/strategies">добавьте в Стратегиях</Link>.</div>}
                    <div className="ck-line-sub" style={{ marginTop: 8 }}>
                      Радар слева и список сделок сейчас показывают только тикеры и сделки этой стратегии. Если там пусто — к ней ещё не привязан ни один тикер радара (при добавлении тикера выбирается стратегия).
                    </div>
                  </section>
                );
              })()}
              <div className="ck-hint-line">
                Нажмите инструмент в радаре слева, чтобы открыть график, технический анализ и готовность к входу.
                Своя сделка — в <Link to="/journal">Журнале</Link> или <Link to="/calculator">Калькуляторе</Link>.
              </div>
            </>
          )}

          {/* Рабочая область: слева график и вкладки, справа — панель управления (на широком экране). */}
          <div className={`ck-work ${(trade || previewTicker) && prefs.orderPanel === 'right' ? 'has-order' : ''}`}>
            <div className="ck-work-main">
          {/* ---------- график ---------- */}
          {(trade || previewTicker) && (
          <section className="ck-panel ck-chart" id="ck-chart">
            {taLensStrategy && (
              <div className="ck-lens">
                <span className="ck-k">График по стратегии «{taLensStrategy.name || 'без названия'}»</span>
                <span className="ck-lens-note">
                  {taView.empty ? 'у стратегии нет рыночных условий — показаны стандартные данные' : 'на графике только индикаторы и уровни стратегии'}
                </span>
              </div>
            )}
            {(trade ? candles : taState.data?.candles)?.length ? (
              <CandleChart
                drawingTools
                drawRequest={drawReq}
                candles={trade ? candles : taState.data.candles}
                patterns={trade ? patterns : taState.data.patterns}
                height={CHART_HEIGHTS[prefs.chartHeight]}
                ticker={trade ? trade.ticker : previewTicker}
                instrumentType={trade ? (trade.instrumentType || 'stock') : previewType}
                timeframe={trade ? timeframe : (taTf || userProfile?.preferredTimeframe || 'D1')}
                timeframeOptions={tfOptions}
                onTimeframeChange={trade ? setTfOverride : (tf) => { setTaTf(tf); loadTa(tf); }}
                legs={trade?.legs}
                // Вход по дате самой сделки: у сделки системы в операциях только закрытия, у сделки из Калькулятора
                // операций нет вовсе — без этого стрелки входа на графике не было.
                entryMarker={tradeEntryMarker}
                systemMarkers={systemMarkers}
                layerPreset={taLayerPreset}
                direction={trade?.direction}
                entryPrice={trade?.entryPrice ? parseFloat(trade.entryPrice) : null}
                planLines={{
                  entry: trade?.entryPrice ? parseFloat(trade.entryPrice) : null,
                  stop: trade?.stopLoss ? parseFloat(trade.stopLoss) : null,
                  take: trade?.takeProfit ? parseFloat(trade.takeProfit) : null,
                }}
              />
            ) : (
              <div className="ck-loading">
                {trade
                  ? (computing ? 'Загружаю график…' : 'Нет данных')
                  : (taState.loading ? 'Загружаю график…' : (taState.error || 'Нет данных'))}
                {!trade && !taState.loading && taState.error && (
                  <div style={{ marginTop: 10 }}><button className="ck-btn" onClick={() => loadTa(taTf)}>Повторить</button></div>
                )}
              </div>
            )}
          </section>
          )}

          {/* ---------- вкладки под графиком ----------
              Раньше всё шло одной длинной лентой: шапка сделки, вердикт, график где-то в середине, расчёты, системы.
              Теперь, как в терминале, график сверху, а под ним вкладки: «Позиция» — всё про открытую сделку,
              «Вход» — готовность к входу по стратегии, «Тех. анализ», «Похожие ситуации». */}
          {ckTabs.length > 0 && (
            <div className="ck-tabs" role="tablist" aria-label="Разделы под графиком">
              {ckTabs.map(([id, label]) => (
                <button key={id} role="tab" aria-selected={tabNow === id} className={tabNow === id ? 'on' : ''} onClick={() => pickTab(id)}>{label}</button>
              ))}
            </div>
          )}

          {tabNow === 'position' && (
            <>
          {trade && (
            <section className="ck-panel ck-head">
              <div className="ck-head-id">
                <span className="ck-head-ticker">{trade.ticker}</span>
                <span className={`ck-dir ${trade.direction}`}>
                  {trade.direction === 'long' ? 'ЛОНГ' : 'ШОРТ'}
                </span>
              </div>

              {tradeLev && (
                <div className="ck-head-lev" data-testid="ck-head-lev">
                  <span>Плечо при входе <b>{leverageText(tradeLev.leverage)}</b></span>
                  {tradeLev.margin > 0 && (
                    <span>
                      ГО {rubText(tradeLev.margin)} × {fmtNum(parseFloat(trade.volume) || 0, 0)} = <b>{rubText(tradeLev.marginTotal)}</b>
                      {parseFloat(trade.depositSize) > 0 ? ` (${ruNum((tradeLev.marginTotal / parseFloat(trade.depositSize)) * 100, 1)} % депозита)` : ''}
                      {tradeLev.source === 'tbank' ? ' · Т-Банк' : tradeLev.source === 'moex' ? ' · по данным биржи' : tradeLev.source === 'manual' ? ' · введено вручную' : ''}
                    </span>
                  )}
                  {tradeLev.margin > 0 && money && (
                    <span>Результат сейчас <b className={marginReturn >= 0 ? 'up' : 'down'}>{fmtPct(marginReturn)}</b> от ГО</span>
                  )}
                </div>
              )}

              {/* Две линии: что получилось у тебя и что было бы, если бы слушался движка */}
              <div className="ck-lines">
                <button
                  className={`ck-line ${showMe ? 'on' : 'off'}`}
                  onClick={() => (showMe && !showSys ? null : setShowMe(!showMe))}
                >
                  {/* У бумажной сделки нет трейдера: подпись «Факт · ты» врала бы, будто ты в ней торгуешь.
                      Это просто движение цены от входа — «если ничего не делать». */}
                  <span className="ck-k">{isPaper ? 'Цена от входа' : 'Факт · ты'}</span>
                  {/* Итог линии, а не просто движение цены: у сделки с частичными фиксациями
                      часть прибыли уже получена по своим ценам (resultPct её учитывает). */}
                  <span className={`ck-line-v ${((a?.resultPct ?? a?.currentPct) ?? 0) >= 0 ? 'up' : 'down'}`}>
                    {fmtPct(a?.resultPct ?? a?.currentPct)}
                  </span>
                  <span className="ck-line-sub">
                    {fmtNum(trade.entryPrice)} → {fmtNum(money?.price)}
                    {money && money.realized !== 0 && <> · зафиксировано {fmtRub(money.realized)}</>}
                    {capitalReturn != null && <> · {fmtPct(capitalReturn)} от капитала на входе (после комиссий)</>}
                  </span>
                </button>
                <button
                  className={`ck-line ${showSys ? 'on' : 'off'}`}
                  onClick={() => (showSys && !showMe ? null : setShowSys(!showSys))}
                >
                  <span className="ck-k">{isPaper ? 'Система (ведёт сделку)' : 'Система'}</span>
                  {/* Итог линии, а не цена последнего бара: движок фиксировал по пути и,
                      возможно, уже вышел — по текущей цене обе линии всегда совпадали. */}
                  <span className={`ck-line-v ${(s?.resultPct ?? 0) >= 0 ? 'up' : 'down'}`}>
                    {fmtPct(s?.resultPct)}
                  </span>
                  <span className="ck-line-sub">
                    {/* "Система" — гипотетическая линия: что было бы, если бы КАЖДЫЙ её
                        сигнал исполнялся. Раньше подпись "фиксаций: N" читалась как факт
                        о трейдере, хотя это счёт самого движка (реальная жалоба: "пишет,
                        что я зафиксировал, а я ничего не делал") — явно добавляем "бы". */}
                    {s?.exit ? `закрыла бы: ${s.exit.reason}` : `зафиксировала бы: ${s?.profitCutsDone ?? 0}`}
                  </span>
                </button>
                {/* Третье окошко — другая стратегия на этой же сделке. Пока стратегия не
                    выбрана, считать нечего, поэтому здесь просто выпадающий список. */}
                {strategies.length > 1 && (
                  <div className="ck-line ck-line-cmp">
                    <select
                      className="ck-select-dark ck-line-sel"
                      value={compareId}
                      onChange={(e) => setCompareId(e.target.value)}
                      title="Посмотреть, как эту сделку вела бы другая стратегия"
                    >
                      <option value="">+ сравнить</option>
                      {strategies.filter((x) => x.id !== strategy?.id).map((x) => (
                        <option key={x.id} value={x.id}>{x.name || 'Без названия'}</option>
                      ))}
                    </select>
                    {!compareStrategy && <span className="ck-line-sub">как вела бы эту сделку</span>}
                    {compareStrategy && !compareLine && <span className="ck-line-sub">не удалось посчитать</span>}
                    {compareStrategy && compareLine && (
                      <>
                        <span className={`ck-line-v ${(compareLine.resultPct ?? 0) >= 0 ? 'up' : 'down'}`}>
                          {fmtPct(compareLine.resultPct)}
                        </span>
                        <span className="ck-line-sub">
                          {compareLine.exit
                            ? `закрыла бы: ${compareLine.exit.reason}`
                            : `зафиксировала бы: ${compareLine.profitCutsDone ?? 0}`}
                        </span>
                      </>
                    )}
                  </div>
                )}
                {state && (
                  <span className={`ck-delta ${Math.abs(state.deltaPct) < 0.05 ? 'flat' : (state.deltaPct > 0 ? 'good' : 'bad')}`}>
                    {Math.abs(state.deltaPct) < 0.05
                      ? 'решения совпали'
                      : `${state.deltaPct > 0 ? 'ты впереди на ' : 'отставание '}${Math.abs(state.deltaPct).toFixed(2)} п.п.`}
                  </span>
                )}
              </div>

              <div className="ck-stats">
                <div className="ck-stat">
                  <span className="ck-k">Пик</span>
                  <span className="ck-v gold">{fmtPct(base?.peakPct, 1)}</span>
                  <span className="ck-line-sub">отдано {fmtNum(base?.givebackPct, 1)} п.п.</span>
                </div>
                <div className="ck-stat">
                  <span className="ck-k">Держим</span>
                  <span className="ck-v">{base?.barsHeld ?? '—'} бар.</span>
                  <span className="ck-line-sub">{timeframe}</span>
                </div>
                <div className="ck-stat">
                  <span className="ck-k">Когорта</span>
                  <span className="ck-v">{base?.cohort ?? '—'} фикс.</span>
                  <span className="ck-line-sub">в рынке {Math.round((base?.remaining ?? 1) * 100)}%</span>
                </div>
                {trade.stopLoss && (
                  <div className="ck-stat">
                    {/* stopIsSizingOnly — эта цена не выход, а ATR-порог для расчёта
                        объёма (у стратегии стоп сознательно выключен). Подпись честно
                        об этом говорит, а не выглядит как реальный план выхода. */}
                    <span className="ck-k">{trade.stopIsSizingOnly ? 'Аварийный порог (не выход)' : 'Стоп из плана'}</span>
                    <span className="ck-v down">{fmtNum(trade.stopLoss)}</span>
                    {trade.stopIsSizingOnly && (
                      <span className="ck-line-sub">выход — только следящий</span>
                    )}
                  </div>
                )}
                {trade.takeProfit && (
                  <div className="ck-stat">
                    <span className="ck-k">Цель из плана</span>
                    <span className="ck-v up">{fmtNum(trade.takeProfit)}</span>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* ---------- вердикт ---------- */}
          {state && (
            <section className={`ck-panel ck-verdict ${verdictAction ? 'act' : ''}`}>
              <div className="ck-verdict-bar" />
              <div className="ck-verdict-text">
                <div className="ck-verdict-label">
                  {verdictAction ? 'Требуется решение' : 'Действий не требуется'}
                </div>
                <div className="ck-verdict-title">
                  {alerts.length ? alerts[0].title : 'Обе системы молчат — движок держит позицию'}
                </div>
                <div className="ck-verdict-body">
                  {alerts.length
                    ? alerts[0].body
                    // Счёт может уйти в минус (штраф «слишком рано» на свежей сделке весит
                    // −1 сам по себе) — это верно для сравнения с порогом, но «−1 из 4» на
                    // экране читается как поломка, а не как «рано, есть штраф». Показываем 0.
                    : `Профит-система ${Math.max(0, a?.now?.profitScore ?? 0)} из ${exitRules.profitCaptureThreshold ?? 4}`
                      + `, лосс-система ${a?.now?.lossScore == null ? '—' : Math.max(0, a.now.lossScore)} из ${exitRules.lossScoreThreshold ?? 2}.`}
                </div>
              </div>
              {(() => {
                // У бумажной сделки фиксировать нечего — в рынке позиции нет. Вместо
                // кнопок закрытия предлагается ПОВТОРИТЬ её своей заявкой, то есть
                // открыть позицию, а не закрыть.
                if (isPaper) {
                  return (
                    <div className="ck-verdict-actions" style={{ flexDirection: 'column', alignItems: 'flex-end' }}>
                      {canOrderRepeat && repeatDraft == null && (
                        <button className="ck-btn ck-btn-primary" onClick={openRepeatOrder}>
                          Повторить реальной заявкой
                        </button>
                      )}
                      {canOrderRepeat && repeatDraft != null && (
                        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text-secondary)' }}>
                            Ваш объём, лотов
                            <input
                              className="input" type="number" min="1" step="1" autoFocus
                              value={repeatDraft}
                              onChange={(e) => setRepeatDraft(e.target.value)}
                              onKeyDown={(e) => { if (e.key === 'Enter') confirmRepeatDraft(); if (e.key === 'Escape') setRepeatDraft(null); }}
                              style={{ width: 84, padding: '6px 8px', textAlign: 'right' }}
                            />
                          </label>
                          <div className="ck-order-hint">У системы {Math.max(1, Math.round(parseFloat(trade.volume) || 1))}. Дальше будет окно подтверждения.</div>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button className="ck-btn" onClick={() => setRepeatDraft(null)}>Отмена</button>
                            <button className="ck-btn ck-btn-primary" onClick={confirmRepeatDraft}>Дальше</button>
                          </div>
                        </div>
                      )}
                      {trade.repeatedAt && (
                        <div className="ck-order-hint">
                          Эту сделку ты уже повторял — проверь Журнал, чтобы не войти второй раз.
                        </div>
                      )}
                      {trade.reconstructed && (
                        <div className="ck-order-hint">
                          Вход восстановлен по историческим свечам. Это не новый сигнал.
                          {trade.sizingApprox && ' Объём и финансовый результат приблизительные.'}
                        </div>
                      )}
                      {trade.riskTooBig && (
                        <div className="ck-order-hint">
                          Объём у бумажной условный: по твоим правилам риска на эту позицию
                          не хватает денег. Перед отправкой поставь свой объём.
                        </div>
                      )}
                      {repeatUnavailableReason && <div className="ck-order-hint">{repeatUnavailableReason}</div>}
                    </div>
                  );
                }
                const suggestedQty = alerts[0]?.suggestedShare && money
                  ? money.remainingVol * (alerts[0].suggestedShare / 100) : money?.remainingVol;
                return canOrderClose ? (
                  <div className="ck-verdict-actions">
                    <button className="ck-btn ck-btn-primary" onClick={() => openCloseOrder(suggestedQty)}>
                      Зафиксировать сейчас
                    </button>
                    <button className="ck-btn" onClick={() => goToClose(trade, suggestedQty)} title="Записать в Журнал вручную, без заявки брокеру">
                      Записать вручную
                    </button>
                  </div>
                ) : (
                  <div className="ck-verdict-actions" style={{ flexDirection: 'column', alignItems: 'flex-end' }}>
                    <button className="ck-btn ck-btn-primary" onClick={() => goToClose(trade, suggestedQty)}>
                      Зафиксировать в Журнале
                    </button>
                    {orderUnavailableReason && <div className="ck-order-hint">{orderUnavailableReason}</div>}
                  </div>
                );
              })()}
            </section>
          )}

          {trade && (
            <section className="ck-panel">
              <h3>Лесенка фиксаций</h3>
              <div className="ck-ladder-body ck-ladder-row">
                {(state?.actualFills || []).length === 0 && (
                  <div className="ck-rung muted">
                    <div className="ck-rung-1">Пока ни одной</div>
                    <div className="ck-rung-2">позиция целиком в рынке</div>
                  </div>
                )}
                {(state?.actualFills || []).map((f, idx) => (
                  <div className="ck-rung" key={idx}>
                    <div className="ck-rung-1">{Math.round(f.fraction * 100)}% · {fmtNum(f.price)}</div>
                    <div className="ck-rung-2">
                      {f.timestampUtc ? new Date(f.timestampUtc).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''}
                    </div>
                  </div>
                ))}
                {/* Что предлагал движок, а ты этого не делал */}
                {(s?.fired || []).filter((f) => !(state?.actualFills || [])
                  .some((x) => Math.abs(x.index - f.index) <= 1)).map((f, idx) => (
                    <div className="ck-rung sys" key={`s${idx}`}>
                      <div className="ck-rung-1">{Math.round((f.fraction || 0) * 100)}% · {fmtNum(f.price)}</div>
                      <div className="ck-rung-2">система зафиксировала бы здесь</div>
                    </div>
                ))}
                {money && (
                  <div className="ck-rung now">
                    <div className="ck-rung-1">{fmtNum(money.remainingVol, 0)} конт. · {fmtNum(money.price)}</div>
                    <div className="ck-rung-2">сейчас в рынке · {fmtPct(a?.currentPct, 1)}</div>
                  </div>
                )}
              </div>
            </section>
          )}


          {/* ---------- системы ----------
              Панели показываются, только если ВАША стратегия действительно этими
              системами пользуется. Показывать счёт системы, которая в стратегии
              выключена, — значит предлагать решение по правилам, по которым сделка не
              ведётся: цифра есть, а смысла у неё нет. */}
          {trade && (
            <>
              <div className={usesProfitSystem && usesLossSystem ? 'ck-two' : 'ck-one'}>
                {usesProfitSystem && (
                  <ScorePanel
                    title="Профит-система"
                    hint="когда фиксировать часть прибыли"
                    score={a?.now?.profitScore}
                    threshold={exitRules.profitCaptureThreshold ?? 4}
                    max={8}
                    breakdown={breakdowns.profit}
                    reached={(a?.now?.profitScore ?? -99) >= (exitRules.profitCaptureThreshold ?? 4)}
                    tone="gold"
                  />
                )}
                {usesLossSystem && (
                  <ScorePanel
                    title="Лосс-система"
                    hint="выше — похоже на дно, ниже — падение продолжается"
                    score={a?.now?.lossScore}
                    threshold={exitRules.lossScoreThreshold ?? 2}
                    max={6}
                    breakdown={breakdowns.loss}
                    reached={(a?.now?.lossScore ?? 99) <= (exitRules.lossScoreThreshold ?? 2)}
                    tone="red"
                  />
                )}
              </div>
              {(!usesProfitSystem || !usesLossSystem) && (
                <div className="ck-systems-note">
                  {!usesProfitSystem && !usesLossSystem
                    ? 'Профит- и лосс-система в этой стратегии не включены: сделка ведётся обычными правилами выхода.'
                    : !usesProfitSystem
                      ? 'Профит-система в этой стратегии не включена (фиксация прибыли частями).'
                      : 'Лосс-система в этой стратегии не включена: убытки закрываются обычным стопом.'}
                  {' '}<Link to="/strategies">Настроить правила выхода</Link>
                </div>
              )}
            </>
          )}
            </>
          )}

          {tabNow === 'entry' && (
            <>
          {/* Вместо профит-/лосс-систем, которым без позиции нечего оценивать (они считают
              пик, просадку и число баров С ВХОДА), — готовность к входу по условиям стратегии:
              те же условия проверяет робот и показывает Калькулятор. */}
          {previewReady && (() => {
            const share = (r) => (r.total ? r.passed / r.total : 0);
            const auto = share(previewReady.long) >= share(previewReady.short) ? 'long' : 'short';
            const dir = previewDir || auto;
            return (
              <section className="ck-panel">
                <div className="ck-hist-top">
                  <h3>Готовность к входу</h3>
                  <div className="ck-shares">
                    <button className={`ck-share ${dir === 'long' ? 'on' : ''}`} onClick={() => setPreviewDir('long')}>Лонг</button>
                    <button className={`ck-share ${dir === 'short' ? 'on' : ''}`} onClick={() => setPreviewDir('short')}>Шорт</button>
                  </div>
                </div>
                <div className="ck-hist-note">
                  Условия входа стратегии «{strategy?.name || 'без названия'}» на текущем баре.
                  Робот открывает бумажную сделку, когда сходятся все условия (порог стратегии).
                </div>
                <StrategyChecklist
                  strategyName={strategy?.name}
                  result={previewReady[dir]}
                  readinessThreshold={strategy?.readinessThreshold}
                />
              </section>
            );
          })()}

              {!previewReady && (
                <section className="ck-panel">
                  <div className="ck-line-sub">
                    У стратегии «{strategy?.name || 'без названия'}» нет условий входа, которые можно проверить по графику. Добавьте их в разделе <Link to="/strategies">Стратегии</Link>.
                  </div>
                </section>
              )}
            </>
          )}

          {tabNow === 'ta' && (
            <>
          {taTicker && (
            <section className="ck-panel">
              <TechnicalAnalysisBlock
                state={taState}
                onRefresh={() => loadTa(null)}
                title="Технический анализ сейчас"
                view={taView}
                lensName={taLensStrategy?.name || null}
                onDrawPattern={showPatternOnChart}
              />
            </section>
          )}

            </>
          )}

          {tabNow === 'news' && (
            <NewsPanel ticker={trade ? trade.ticker : previewTicker} name={catalogEntry(trade ? trade.ticker : previewTicker)?.name || ''} />
          )}

          {tabNow === 'similar' && (
            <>
          {/* ---------- похожие исторические ситуации ----------
              Выборка получена прогоном стратегии с частичными фиксациями, и разрезана она
              по числу этих фиксаций. Стратегии без них она бы ничего не сказала: когорта
              «0 фиксаций» у неё была бы всегда, то есть разреза нет. */}
          {similar && usesProfitSystem && (
            <section className="ck-panel ck-hist">
              <div className="ck-hist-top">
                <h3>Что было дальше в похожих ситуациях</h3>
                {similar.timeframe !== timeframe && (
                  <span className="ck-hist-warn">
                    выборка с {similar.timeframe === 'D1' ? 'дневного' : similar.timeframe} графика — сделка ведётся на {timeframe}
                  </span>
                )}
              </div>
              <div className="ck-hist-note">
                {similar.n} сделок из бэктеста той же когорты ({base.cohort} фикс.) и направления · это реальный результат исследования, не прогноз
              </div>
              <div className="ck-hist-grid">
                <div>
                  <div className="ck-dec">
                    {similar.deciles.map((d, i) => {
                      const dmax = Math.max(...similar.deciles.map((x) => Math.abs(x)), 1);
                      return (
                        <i key={i} style={{
                          height: `${Math.max(6, (Math.abs(d) / dmax) * 70)}px`,
                          background: d >= 0 ? 'var(--green)' : 'var(--red)',
                          opacity: 0.35 + 0.6 * (Math.abs(d) / dmax),
                        }} />
                      );
                    })}
                  </div>
                  <div className="ck-decax"><span>худшие 10%</span><span>медиана</span><span>лучшие 10%</span></div>
                  <div className="ck-hist-reasons">
                    {similar.exitReasons.map((r) => (
                      <div key={r.reason} className="ck-hist-reason">
                        <span>{r.reason}</span>
                        <span className="ck-muted">{Math.round(r.share * 100)}% · {fmtPct(r.avgPnl, 1)}</span>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="ck-fore">
                  <div className="ck-goal-row">
                    <span className="ck-k">Цель</span>
                    <div className="ck-stepper">
                      <button onClick={() => setGoal((g) => g - 1)}>−</button>
                      <span className="ck-gv">{goal >= 0 ? '+' : ''}{goal}%</span>
                      <button onClick={() => setGoal((g) => g + 1)}>+</button>
                    </div>
                  </div>
                  <div className="ck-gnum">
                    <b>{goalProbability}%</b>
                    <span>сделок из этой когорты дошли до {goal >= 0 ? '+' : ''}{goal}%</span>
                  </div>
                  <div className="ck-note">
                    Средний срок такой сделки — {similar.avgBars.toFixed(0)} баров ({similar.timeframe}).
                  </div>
                </div>
              </div>
            </section>
          )}

            </>
          )}

            </div>

            {/* ---------- панель справа: управление позицией, ответ на сигнал, вход ----------
                Всё, чем позицией управляют, собрано в одном месте рядом с графиком (как панель заявки в терминалах),
                а не разбросано по ленте. На узком экране панель встаёт под графиком и вкладками. */}
            {(trade || previewTicker) && (
              <aside className="ck-order">
                {trade && !isPaper && (
                  <section className="ck-panel ck-order-card">
                    <h3>Управление позицией</h3>
                    <div className="ck-order-sub">
                      {trade.ticker} · {trade.direction === 'short' ? 'шорт' : 'лонг'} · в рынке {fmtNum(parseFloat(trade.remainingVolume ?? trade.volume) || 0, 0)}
                    </div>
                    {riskBaseLine}
                    <div className="ck-order-row">
                      <span className="ck-k">Стоп</span>
                      {stopDraft == null ? (
                        <>
                          <b className={trade.stopLoss ? 'down' : ''}>{trade.stopLoss ? fmtNum(trade.stopLoss) : 'не задан'}</b>
                          <button className="ck-btn" onClick={() => setStopDraft(trade.stopLoss ? String(trade.stopLoss) : '')}>
                            {trade.stopLoss ? 'Перенести' : 'Задать'}
                          </button>
                        </>
                      ) : (
                        <>
                          <input
                            className="ck-order-input" type="text" inputMode="decimal" autoFocus value={stopDraft} placeholder="цена"
                            onChange={(e) => setStopDraft(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Enter') saveStop(); if (e.key === 'Escape') setStopDraft(null); }}
                          />
                          <button className="ck-btn ck-btn-primary" onClick={saveStop}>Сохранить</button>
                          <button className="ck-btn" onClick={() => setStopDraft(null)}>Отмена</button>
                        </>
                      )}
                    </div>
                    <div className="ck-order-hint" style={{ textAlign: 'left', maxWidth: 'none' }}>
                      Стоп меняется в плане сделки: по нему считаются риск и линия на графике. Заявку у брокера это не переставляет.
                    </div>
                    <Link
                      className="ck-btn" style={{ textDecoration: 'none', textAlign: 'center' }}
                      to={calcLink(trade.ticker, trade.instrumentType, { sl: trade.stopLoss || null, tp: trade.takeProfit || null })}
                      title="Калькулятор откроется с тем же стопом и целью"
                    >
                      Докупить — посчитать в Калькуляторе
                    </Link>
                  </section>
                )}
          {/* ---------- если закрыть сейчас ---------- */}
          {money && (
            <section className="ck-panel ck-calc">
              <h3>{isPaper ? 'Если бы закрыл сейчас' : 'Если закрыть сейчас'}</h3>
              <div className="ck-shares">
                {[25, 50, 75, 100].map((sh) => (
                  <button
                    key={sh}
                    className={`ck-share ${closeShare === sh ? 'on' : ''}`}
                    onClick={() => setCloseShare(sh)}
                  >
                    {sh}%
                  </button>
                ))}
                <label className="ck-share-own" title="Своя доля остатка, в процентах">
                  своё
                  <input
                    type="number" min="1" max="100" step="1"
                    value={[25, 50, 75, 100].includes(closeShare) ? '' : closeShare}
                    placeholder="%"
                    onChange={(e) => { const v = Math.round(parseFloat(e.target.value)); if (v >= 1 && v <= 100) setCloseShare(v); }}
                  />
                </label>
              </div>
              <div className="ck-calc-grid">
                <div><span className="ck-k">{isPaper ? 'Считаем' : 'Закрываем'}</span><b>{fmtNum(money.closingVol, 0)} конт. по {fmtNum(money.price)}</b></div>
                <div><span className="ck-k">Грязными</span><b>{fmtRub(money.gross)}</b></div>
                <div><span className="ck-k">Комиссия</span><b className="down">{fmtRub(-money.commission)}</b></div>
                <div><span className="ck-k">Уже зафиксировано</span><b>{fmtRub(money.realized)}</b></div>
                <div><span className="ck-k">Итого по сделке</span>
                  <b className={money.net >= 0 ? 'up' : 'down'}>{fmtRub(money.net)}</b></div>
              </div>
              <div className="ck-calc-foot">
                <div className="ck-note">
                  Цифры считаются теми же полями сделки, что и в Журнале — шаг цены, стоимость шага, комиссия.
                  {canOrderClose && ' Оценка выше — по последней цене графика; в заявке сервер покажет реальную.'}
                </div>
                {orderUnavailableReason && <div className="ck-order-hint">{orderUnavailableReason}</div>}
                {isPaper ? (
                  <div className="ck-order-hint" style={{ textAlign: 'left', maxWidth: 'none' }}>
                    Закрывать нечего: позиции в рынке нет, это расчёт «чем бы она шла, если
                    бы ты в неё вошёл». Саму бумажную сделку ведёт и закроет робот.
                  </div>
                ) : canOrderClose ? (
                  <div className="ck-verdict-actions">
                    <button className="ck-btn ck-btn-primary" onClick={() => openCloseOrder(money.closingVol)}>
                      Зафиксировать {closeShare}% сейчас
                    </button>
                    <button className="ck-btn" onClick={() => goToClose(trade, money.closingVol)} title="Записать в Журнал вручную, без заявки брокеру">
                      Записать вручную
                    </button>
                  </div>
                ) : (
                  <button className="ck-btn ck-btn-primary" onClick={() => goToClose(trade, money.closingVol)}>
                    Зафиксировать {closeShare}% в Журнале
                  </button>
                )}
              </div>
            </section>
          )}

          {/* Что сделали ВЫ по бумажному сигналу: вошёл / пропустил / снял часть / закрыл — вручную или по данным Т-Банка. */}
          {trade && isPaper && (
            <PaperActions
              trade={trade}
              journalTrades={allTrades}
              userProfile={userProfile}
              onTrial={placeTrial}
              trialDefaults={trialDefaults}
              onDecision={(id, d) => {
                const add = (list) => list.map((t) => (t.id === id ? { ...t, decisions: [...(t.decisions || []), d] } : t));
                setPaperTrades(add);
                setAllPaper(add);
              }}
            />
          )}

                {!trade && previewTicker && (
                  <section className="ck-panel ck-order-card">
                    <h3>Заявка</h3>
                    <div className="ck-order-sub">
                      {previewTicker}{entryLast ? <> · последняя цена <b>{fmtNum(entryLast)}</b></> : null}
                      {entryAtr ? <> · ATR(14) ≈ {fmtNum(entryAtr)}</> : null}
                    </div>
                    {riskBaseLine}
                    <div className="ck-order-row">
                      <span className="ck-k">Стоп</span>
                      <input className="ck-order-input" inputMode="decimal" value={entryStop} placeholder="цена" onChange={(e) => setEntryStop(e.target.value)} />
                      {entrySide && <span className={`ck-dir ${entrySide}`}>{entrySide === 'long' ? 'ЛОНГ' : 'ШОРТ'}</span>}
                    </div>
                    {entryAtr && entryLast && (
                      <div className="ck-order-quick">
                        <span className="ck-k">лонг:</span>
                        {[1, 2].map((m) => <button key={`l${m}`} className="ck-share" onClick={() => setEntryStop(String(roundPx(entryLast - entryAtr * m)))} title={`Стоп на ${m} ATR ниже цены`}>−{m} ATR</button>)}
                        <span className="ck-k">шорт:</span>
                        {[1, 2].map((m) => <button key={`s${m}`} className="ck-share" onClick={() => setEntryStop(String(roundPx(entryLast + entryAtr * m)))} title={`Стоп на ${m} ATR выше цены`}>+{m} ATR</button>)}
                      </div>
                    )}
                    <div className="ck-order-row">
                      <span className="ck-k">Цель</span>
                      <input className="ck-order-input" inputMode="decimal" value={entryTake} placeholder="необязательно" onChange={(e) => setEntryTake(e.target.value)} />
                      {entryRR != null && <span className="ck-k">прибыль к риску {ruNum(entryRR, 1)}</span>}
                    </div>
                    <Link
                      className="ck-btn ck-btn-primary" style={{ textDecoration: 'none', textAlign: 'center' }}
                      to={calcLink(previewTicker, previewType, { sl: entryStopNum > 0 ? entryStopNum : null, tp: entryTakeNum > 0 ? entryTakeNum : null })}
                    >
                      {entrySide === 'short' ? 'Продать' : entrySide === 'long' ? 'Купить' : 'Войти в сделку'} — объём по риску в Калькуляторе
                    </Link>
                    <div className="ck-order-hint" style={{ textAlign: 'left', maxWidth: 'none' }}>
                      Калькулятор откроется с этим стопом и целью, посчитает объём от суммы выше и комиссию; заявка уходит оттуда, после проверки брокером.
                    </div>
                  </section>
                )}
              </aside>
            )}
          </div>

          {/* Заявка на закрытие — тот же OrderModal, что и «Купить сразу», развёрнутый
              в обратную сторону (продажа для лонга, покупка для шорта). closeOrder
              задаётся кнопками выше; закрывается сбросом в null. */}
          <OrderModal uid={user?.uid}
            open={!!closeOrder}
            onClose={() => setCloseOrder(null)}
            userProfile={userProfile}
            accounts={orderCfg?.accounts}
            title={trade?.direction === 'short' ? 'Купить (закрыть шорт) через Т-Банк' : 'Продать (зафиксировать) через Т-Банк'}
            autoRecordsToJournal
            intent={trade && closeOrder ? {
              ticker: trade.ticker.toUpperCase(),
              instrumentType: trade.instrumentType || 'stock',
              direction: trade.direction === 'short' ? 'buy' : 'sell',
              lots: closeOrder.lots,
              price: money?.price ?? null,
            } : null}
            onPlaced={handleCloseOrderPlaced}
          />

          {/* Повтор бумажной сделки — то же окно подтверждения, но направление
              ОТКРЫВАЮЩЕЕ: покупка для лонга, продажа для шорта (у заявки на закрытие выше
              всё наоборот). Цена подставляется ТЕКУЩАЯ с графика, а не та, по которой
              вошла бумажная сделка: та могла быть вчера, и лимитная заявка по ней просто
              повисла бы, ничего не исполнив. */}
          <OrderModal uid={user?.uid}
            open={!!repeatOrder}
            onClose={() => setRepeatOrder(null)}
            userProfile={userProfile}
            accounts={orderCfg?.accounts}
            title={trade?.direction === 'short' ? 'Продать (открыть шорт) через Т-Банк' : 'Купить через Т-Банк'}
            autoRecordsToJournal
            intent={trade && repeatOrder ? {
              ticker: trade.ticker.toUpperCase(),
              instrumentType: trade.instrumentType || 'stock',
              direction: trade.direction === 'short' ? 'sell' : 'buy',
              lots: repeatOrder.lots,
              price: money?.price ?? null,
            } : null}
            onPlaced={handleRepeatOrderPlaced}
          />

        </main>
      </div>
    </div>
  );
}
