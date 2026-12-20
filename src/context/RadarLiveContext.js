// src/context/RadarLiveContext.js
//
// Live polling for the Radar watchlist — pulled out of Dashboard.js into a provider
// mounted in AppLayout (above the router <Outlet/>) so it survives navigating to other
// pages. Dashboard previously owned this state itself, which meant switching to
// Journal/Calculator/Capital unmounted Dashboard and silently killed the polling timer
// — turning Live back off with no warning (real user report: "live режим спадает при
// переключении на другие вкладки приложения"). Any page can now show the same Live
// toggle and see the same results (Journal's own Радар tab included).
import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { useAuth } from './AuthContext';
import { getRadarItems } from '../services/radar';
import { fetchDailyCandles } from '../services/marketData/candles';
import { computeIndicatorsAtEntry } from '../services/analytics/indicators';
import { computePatternsAtEntry } from '../services/analytics/patterns';
import { computeMarketContextAtEntry } from '../services/analytics/marketContext';
import { evaluateStrategy, getActiveStrategy, getStrategies } from '../services/analytics/strategy';
import { timeframeFor } from '../services/analytics/strategyMeta';
import { userLevelsForChart } from '../services/chartDrawings';

const RadarLiveContext = createContext(null);

const POLL_INTERVAL_MS = 5 * 60 * 1000;

export function RadarLiveProvider({ children }) {
  const { user, userProfile } = useAuth();
  const [radarLive, setRadarLive] = useState(false);
  const [radarUpdatedAt, setRadarUpdatedAt] = useState(null);
  const [radarResults, setRadarResults] = useState({}); // itemId -> { result, error }
  const prevPctRef = useRef({});
  const manual = useRef(null);
  const [checking, setChecking] = useState(false);
  const [checkedItems, setCheckedItems] = useState(null);
  const [checkError, setCheckError] = useState('');
  const refresh = () => manual.current?.();

  // Turning the app account off, or the strategy being cleared, should turn Live off
  // too rather than keep silently polling with nothing meaningful to check.
  // `getActiveStrategy` returns a fresh object every call (see strategy.js), so the
  // effect depends on the stable underlying profile fields, not on its return value.
  useEffect(() => {
    // Не только активная — тикер в радаре может смотреться по СВОЕЙ стратегии, поэтому
    // выключаем Live только если ни у одной сохранённой стратегии вообще нет условий.
    const anyUsable = getStrategies(userProfile).some((s) => s.conditions?.length);
    if (!user || !anyUsable) setRadarLive(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, userProfile?.strategy, userProfile?.strategies, userProfile?.activeStrategyId]);

  useEffect(() => {
    const activeStrategy = getActiveStrategy(userProfile);
    const anyUsable = getStrategies(userProfile).some((s) => s.conditions?.length);
    setChecking(false);
    if (!user || !anyUsable) {
      setRadarResults({});
      setRadarUpdatedAt(null);
      return;
    }
    let cancelled = false;

    // Каждый тикер проверяется по СВОЕЙ стратегии, если она задана при добавлении в
    // радар, — иначе по активной стратегии профиля, как было раньше. Так один и тот же
    // список может одновременно следить за тикером по пробойной и за другим по откатной.
    const strategyFor = (item) => {
      if (item.strategyId) {
        const own = getStrategies(userProfile).find((s) => s.id === item.strategyId);
        if (own) return own;
      }
      return activeStrategy;
    };

    const checkOne = async (item, strategy) => {
      try {
        const now = new Date();
        const tf = timeframeFor(strategy, item, userProfile);
        const candles = await fetchDailyCandles({
          ticker: item.ticker,
          instrumentType: item.instrumentType || 'stock',
          toDate: now,
          tinkoffToken: userProfile?.tinkoffToken,
          // Рабочий таймфрейм стратегии (из Капитала) важнее, чем у записи радара — как у робота.
          timeframe: tf,
        });
        const indicators = computeIndicatorsAtEntry(candles, now);
        const patterns = computePatternsAtEntry(candles, now);
        const marketContext = computeMarketContextAtEntry(candles, now);
        if (!indicators) throw new Error('Нет исторических свечей по этому тикеру');
        const userLevels = userLevelsForChart(userProfile, item.ticker, tf, candles);
        const result = evaluateStrategy(strategy, { indicators, patterns, marketContext, userLevels, plan: {} });
        return { result, error: null };
      } catch (e) {
        return { result: null, error: e.message || 'Не удалось загрузить данные' };
      }
    };

    const pollAll = async (isBaseline) => {
      const items = await getRadarItems(user.uid);
      if (cancelled) return;
      setCheckedItems(items);
      setRadarResults({});
      for (const item of items) {
        if (cancelled) return;
        const itemStrategy = strategyFor(item);
        if (!itemStrategy?.conditions?.length) {
          setRadarResults((s) => ({ ...s, [item.id]: { result: null, error: 'у стратегии этого тикера нет условий' } }));
          continue;
        }
        const { result, error } = await checkOne(item, itemStrategy);
        if (cancelled) return;
        setRadarResults((s) => ({ ...s, [item.id]: { result, error } }));
        if (!result?.total) continue;
        const pct = Math.round((result.passed / result.total) * 100);
        const threshold = itemStrategy?.readinessThreshold ?? 100;
        const prev = prevPctRef.current[item.id];
        // Notify only on the crossing itself, not every poll a ticker stays ready —
        // and the first poll of a session just records the baseline silently, so
        // turning Live on doesn't instantly fire for tickers that were already ready.
        if (!isBaseline && prev != null && prev < threshold && pct >= threshold) {
          toast.success(`📡 ${item.ticker}: условия стратегии сошлись — ${result.passed} из ${result.total} (${pct}%)`, { duration: 10000 });
        }
        prevPctRef.current[item.id] = pct;
      }
      if (!cancelled) setRadarUpdatedAt(new Date());
    };

    let busy = false;
    const run = async (baseline) => {
      if (busy || cancelled) return;
      busy = true;
      setChecking(true);
      setCheckError('');
      try { await pollAll(baseline); }
      catch { if (!cancelled) setCheckError('Не удалось получить радар. Повторите проверку.'); }
      finally { busy = false; if (!cancelled) setChecking(false); }
    };
    manual.current = () => run(true);
    if (radarLive) run(true);
    const interval = radarLive ? setInterval(() => run(false), POLL_INTERVAL_MS) : null;
    return () => { cancelled = true; manual.current = null; clearInterval(interval); };
  }, [radarLive, user, userProfile]);

  return (
    <RadarLiveContext.Provider value={{ radarLive, setRadarLive, radarUpdatedAt, radarResults, checking, refresh, checkedItems, checkError }}>
      {children}
    </RadarLiveContext.Provider>
  );
}

export function useRadarLive() {
  return useContext(RadarLiveContext);
}
