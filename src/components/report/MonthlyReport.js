// src/components/report/MonthlyReport.js
//
// Отчёт за период — страница, которую открывают раз в месяц и читают сверху вниз.
//
// Три среза (реальные / бумажные / всё вместе) и два масштаба (месяц / год). Отвечает на
// вопросы: насколько хорошо я торгую, лучше ли, чем в прошлом периоде, как торгует система
// (бумажные сделки робота) и какая из стратегий лучше. Блоки про дисциплину и привычки
// относятся только к реальным сделкам и показываются в срезах «Реальные» и «Всё вместе».
import React, { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { isBrokerConfirmed } from '../../services/tradeConfirmation';
import { getUserTrades, computeLiveBalance } from '../../services/trades';
import { getPaperTrades } from '../../services/paperTrades';
import { getActiveStrategy, getStrategies } from '../../services/analytics/strategy';
import { buildStrategyComparison, comparisonNote } from '../../services/analytics/strategyCompare';
import { buildOpenRisk } from '../../services/analytics/openRisk';
import { buildDecisionJournal } from '../../services/analytics/decisionJournal';
import { buildMonthlyReport, reportVerdict } from '../../services/analytics/monthlyReport';
import { buildPeriodReport, listPeriods, listStrategyNames, strategyNameOf, periodKeyOf, periodLabel, SCOPES } from '../../services/analytics/periodReport';
import { buildEntryStats } from '../../services/analytics/entryStats';
import { PeriodSwitcher, StrategyFilter } from './ReportControls';
import ReportExportModal from './ReportExportModal';
import TradeViewModal from './TradeViewModal';
import ExitSimulator from './ExitSimulator';
import { TRUSTED_UIDS } from '../../constants/trustedUids';
import { computeHabitsFor } from '../../services/analytics/insightsEngine';
import { formatCurrency, formatPercent, tradesWord } from '../../utils/money';
import { computeClosePnl } from '../../services/tradeClose';
import { MIN_SAMPLE } from '../../services/analytics/insightsEngine';
import './MonthlyReport.css';

// Результат одной закрывающей ступени — тем же расчётом, что и при закрытии (tradeClose.js): нужен,
// чтобы зафиксированная часть частично закрытых сделок попала в свой день и месяц.
const legPnl = (trade, leg) => computeClosePnl({ trade, exitPrice: Number(leg.price), qty: Number(leg.quantity) })?.pnl ?? NaN;

// Ноль — без знака: «+0 ₽» и «−0 ₽» выглядели как ошибка (замечание владельца 2026-11-20).
const money = (v) => {
  const r = Math.round(v);
  return `${r > 0 ? '+' : r < 0 ? '−' : ''}${formatCurrency(Math.abs(r))}`;
};
// Убытков нет — делить не на что: пишем словами, а не «∞».
const pfText = (v) => (v == null ? '—' : Number.isFinite(v) ? v.toFixed(2) : 'нет убытков');
const ddText = (v) => (Math.round(v) > 0 ? `−${formatCurrency(Math.round(v))}` : formatCurrency(0));
const px = (v) => { const n = Number(v); return Number.isFinite(n) ? String(Math.round(n * 10000) / 10000) : v; };
const sgn = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '');

// Раздел «Анализ»: четыре вкладки вместо одной длинной ленты. Бухгалтерия («сколько») отделена от разбора («почему»).
const TABS = [
  { id: 'summary', label: 'Итоги' },
  { id: 'mistakes', label: 'Мои ошибки' },
  { id: 'versus', label: 'Я и система' },
  { id: 'strategies', label: 'Стратегии' },
];

export default function MonthlyReport() {
  const { user, userProfile, updateUserProfile, isAdmin } = useAuth();
  const [realAll, setReal] = useState([]);
  const [paperAll, setPaper] = useState([]);
  const [loading, setLoading] = useState(true);
  const [scope, setScope] = useState('real');
  const [type, setType] = useState('month');
  const [pickedKey, setPickedKey] = useState(null);
  const [pickedStrategies, setPickedStrategies] = useState([]); // пусто = все стратегии
  const [exportOpen, setExportOpen] = useState(false);
  const [viewItem, setViewItem] = useState(null); // сделка, открытая «посмотреть на графике»
  const [drill, setDrill] = useState(null); // { title, note, items } — сделки, из которых получилась нажатая цифра
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = TABS.some((t) => t.id === searchParams.get('tab')) ? searchParams.get('tab') : 'summary';
  const setTab = (id) => setSearchParams((p) => { if (id === 'summary') p.delete('tab'); else p.set('tab', id); return p; }, { replace: true });
  // «Только подтверждённые брокером» — для тех, у кого подключён Т-Банк (остальным метка не показывается вовсе).
  const hasToken = !!userProfile?.tinkoffToken;
  const [confirmedOnly, setConfirmedOnly] = useState(false);

  useEffect(() => {
    if (!user) return;
    (async () => {
      const [r, p] = await Promise.all([
        getUserTrades(user.uid).catch(() => []),
        getPaperTrades(user.uid).catch(() => []),
      ]);
      setReal(r); setPaper(p); setLoading(false);
    })();
  }, [user]);

  // Фильтр по стратегиям: отчёт целиком (итоги, график, инструменты, сравнение, журнал решений) строится
  // по сделкам выбранных стратегий. Выбрать можно одну, другую или несколько — тогда они сравниваются.
  const strategyNames = useMemo(() => listStrategyNames(realAll, paperAll, scope, legPnl), [realAll, paperAll, scope]);
  const chosen = useMemo(() => pickedStrategies.filter((n) => strategyNames.some((s) => s.name === n)), [pickedStrategies, strategyNames]);
  const filterOn = chosen.length > 0 && chosen.length < strategyNames.length;
  const real = useMemo(() => {
    const byStrategy = filterOn ? realAll.filter((t) => chosen.includes(strategyNameOf(t, 'real'))) : realAll;
    return hasToken && confirmedOnly ? byStrategy.filter(isBrokerConfirmed) : byStrategy;
  }, [realAll, filterOn, chosen, hasToken, confirmedOnly]);
  const paper = useMemo(() => (filterOn ? paperAll.filter((t) => chosen.includes(strategyNameOf(t, 'paper'))) : paperAll), [paperAll, filterOn, chosen]);

  // Ключ текущего периода: блок «Сейчас в рынке» показывается только в нём.
  const currentKey = periodKeyOf(type, new Date());

  const withData = useMemo(() => listPeriods(real, paper, type, legPnl), [real, paper, type]);
  // По умолчанию — ТЕКУЩИЙ период (решение владельца 2026-11-20: «Неделя» открывала неделю годичной давности, и было
  // непонятно, что это не сейчас). Если в нём пусто — на месте отчёта кнопка «к последнему периоду со сделками».
  const periods = useMemo(() => (type === 'all' || withData.some((p) => p.key === currentKey)
    ? withData
    : [{ key: currentKey, label: periodLabel(type, currentKey) }, ...withData]), [withData, type, currentKey]);
  // Последний период со сделками именно этого среза (реальные / бумажные / вместе).
  const latestWithData = useMemo(() => (scope === 'all' ? withData
    : listPeriods(scope === 'paper' ? [] : real, scope === 'real' ? [] : paper, type, legPnl))[0] || null,
  [withData, scope, real, paper, type]);
  const key = pickedKey && periods.some((p) => p.key === pickedKey) ? pickedKey : type === 'all' ? withData[0]?.key : currentKey;

  const rep = useMemo(() => (key ? buildPeriodReport({ realTrades: real, paperTrades: paper, scope, type, key, legPnl }) : null),
    [real, paper, scope, type, key]);

  // Классический месячный отчёт (итог словами, дисциплина, привычки) — только по реальным сделкам.
  const activeStrategy = getActiveStrategy(userProfile);
  const classic = useMemo(() => {
    if (type !== 'month' || scope === 'paper' || !key) return null;
    return buildMonthlyReport({ trades: real, monthKey: key, profile: { ...(userProfile || {}), __activeExitRules: activeStrategy?.exitRules || null } });
  }, [real, type, scope, key, userProfile, activeStrategy]);

  // Сравнение стратегий: строится по сделкам выбранного среза за период. Бумажные и реальные сделки
  // каждой стратегии считаются вместе — это одна стратегия, а источник виден в срезе «Всё вместе».
  const strategies = useMemo(() => getStrategies(userProfile), [userProfile]);
  const comparison = useMemo(() => {
    if (!rep || rep.empty) return null;
    return buildStrategyComparison({
      items: rep.items, paperTrades: paper, realTrades: real, strategies, type, key,
    });
  }, [rep, paper, real, strategies, type, key]);

  // Журнал решений: что вы делали с бумажными сигналами и чего это стоило.
  const journal = useMemo(() => (key ? buildDecisionJournal({ paperTrades: paper, realTrades: real, type, key }) : null),
    [paper, real, type, key]);

  // Общий риск открытых позиций — на сейчас, а не за период: он про то, что в рынке прямо сейчас.
  // (не фильтруется по стратегиям: баланс счёта и общий риск считаются по всем сделкам)
  const openRisk = useMemo(() => buildOpenRisk({
    trades: realAll, paper: paperAll,
    deposit: computeLiveBalance(realAll, userProfile?.depositSize, userProfile?.depositSetAt),
    dailyLossLimitPct: Number(userProfile?.dailyLossLimit) || null,
    maxRiskPerTradePct: Number(userProfile?.maxRiskPerTrade) || null,
  }), [realAll, paperAll, userProfile]);

  const entryStats = useMemo(() => {
    if (!rep || scope === 'paper') return null;
    return buildEntryStats(rep.items.filter((x) => x.src === 'real').map((x) => x.raw));
  }, [rep, scope]);

  if (loading) return <div className="page"><div className="card">Загружаю сделки…</div></div>;

  // Любая цифра нажимается и показывает сделки, из которых она получилась.
  const items = rep && !rep.empty ? rep.items : [];
  const openDrill = (title, list, note = '') => setDrill({ title, note, items: [...list].sort((p, q) => (q.closed || 0) - (p.closed || 0)) });
  const byStrategyLabel = (label) => items.filter((x) => x.strategy === label || `${x.strategy} (бумага)` === label);
  const confirmedCount = hasToken ? items.filter((x) => x.src === 'real' && isBrokerConfirmed(x.raw)).length : 0;
  const realCount = items.filter((x) => x.src === 'real').length;
  // Табло «кто был прав»: сделки, где разбор сравнил ваш выход с выходом системы (vsSystemPct: плюс — вы лучше).
  const duel = items.filter((x) => x.src === 'real' && x.raw?.vsSystemPct != null);
  const duelMine = duel.filter((x) => x.raw.vsSystemPct > 0);
  const duelSys = duel.filter((x) => x.raw.vsSystemPct < 0);

  return (
    <div className="page mr-page">
      <div className="page-header mr-header">
        <div>
          <h1 className="page-title">Анализ</h1>
          <p className="page-subtitle">Почему так вышло: итоги периода, ваши ошибки, вы против системы и сами стратегии</p>
        </div>
        <div className="mr-header-actions">
          <button className="btn btn-primary" onClick={() => setExportOpen(true)} data-tour="report-export">Выгрузить отчёт</button>
        </div>
      </div>
      <ReportExportModal uid={user?.uid}
        open={exportOpen} onClose={() => setExportOpen(false)}
        realTrades={realAll} paperTrades={paperAll} strategyList={strategyNames}
        defaultScope={scope} defaultStrategies={chosen}
        profile={{ ...(userProfile || {}), __activeExitRules: activeStrategy?.exitRules || null }}
        legPnl={legPnl} habitsFn={computeHabitsFor} userName={userProfile?.displayName || user?.displayName || ''}
        pageRange={key ? { type, key, label: rep?.label || key } : null}
        canSchedule={!!(isAdmin || TRUSTED_UIDS.includes(user?.uid))} updateUserProfile={updateUserProfile}
      />
      {viewItem && <TradeViewModal item={viewItem} userProfile={userProfile} onClose={() => setViewItem(null)} />}
      {drill && !viewItem && <DrillModal drill={drill} onClose={() => setDrill(null)} onOpen={setViewItem} />}

      <div className="mr-tabs" role="tablist" aria-label="Разделы анализа">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'on' : ''} onClick={() => setTab(t.id)}>{t.label}</button>
        ))}
      </div>

      <div className="mr-controls">
        <div className="mr-seg" role="tablist" aria-label="Срез">
          {SCOPES.map((s) => (
            <button key={s.id} className={scope === s.id ? 'on' : ''} onClick={() => setScope(s.id)}>{s.label}</button>
          ))}
        </div>
        <div className="mr-seg">
          {[['week', 'Неделя'], ['month', 'Месяц'], ['year', 'Год'], ['all', 'Всё время']].map(([id, label]) => (
            <button key={id} className={type === id ? 'on' : ''} onClick={() => { setType(id); setPickedKey(null); }}>{label}</button>
          ))}
        </div>
        {type !== 'all' && <PeriodSwitcher periods={periods} value={key} onChange={setPickedKey} type={type} />}
        <StrategyFilter names={strategyNames} selected={chosen} onChange={setPickedStrategies} />
        {hasToken && scope === 'real' && (
          <label className="mr-check" title="Считать только сделки, подтверждённые брокером: загруженные из отчёта или Т-Банка либо исполненные заявками из приложения">
            <input type="checkbox" checked={confirmedOnly} onChange={(e) => setConfirmedOnly(e.target.checked)} />
            Только подтверждённые брокером
          </label>
        )}
      </div>

      {!rep || rep.empty ? (
        <>
        <div className="card">
          <div className="empty-state" style={{ padding: '40px 20px' }}>
            <div className="empty-state-title">
              {rep?.label || periodLabel(type, key)}: закрытых сделок {scope === 'paper' ? 'системы ' : ''}нет
            </div>
            <div className="empty-state-text">
              {scope === 'paper' ? 'Бумажные сделки появляются, когда робот открыл и закрыл хотя бы одну.' : 'Выберите другой период или срез.'}
            </div>
            {latestWithData && latestWithData.key !== key && (
              <button type="button" className="btn btn-secondary" style={{ marginTop: 14 }} onClick={() => setPickedKey(latestWithData.key)}>
                Показать последний период со сделками: {latestWithData.label.charAt(0).toLowerCase() + latestWithData.label.slice(1)}
              </button>
            )}
          </div>
        </div>
        {/* «Сейчас в рынке» — про сегодня: в текущем периоде он нужен и тогда, когда закрытых сделок ещё нет */}
        {key === currentKey && tab === 'summary' && <OpenRiskCard risk={openRisk} />}
        </>
      ) : (
        <>
          {tab === 'summary' && (
            <>
              {classic && !classic.empty && type === 'month' && scope === 'real'
                ? <div className="card mr-verdict">{reportVerdict(classic)}{rep.stats.realizedOpen ? ` Ещё ${money(rep.stats.realizedOpen)} зафиксировано частями по сделкам, которые пока открыты (входит в «Результат»).` : ''}</div>
                : <div className="card mr-verdict">{summaryLine(rep)}</div>}

              <KpiRow rep={rep} onDrill={{
                all: () => openDrill(`Все сделки: ${rep.label.toLowerCase()}`, items),
                wins: () => openDrill('Прибыльные сделки', items.filter((x) => x.pnl > 0)),
                losses: () => openDrill('Убыточные сделки', items.filter((x) => x.pnl < 0)),
              }} />

              {hasToken && scope === 'real' && !confirmedOnly && realCount > 0 && confirmedCount < realCount && (
                <p className="mr-note" style={{ marginTop: -4 }}>
                  Подтверждено брокером {confirmedCount} из {realCount} сделок; остальные записаны вручную.{' '}
                  <button type="button" className="mr-linkbtn" onClick={() => openDrill('Записаны вручную', items.filter((x) => x.src === 'real' && !isBrokerConfirmed(x.raw)), 'Эти сделки у брокера не проверялись. Загрузите отчёт или сделки из Т-Банка — и они подтвердятся.')}>Показать ручные</button>
                </p>
              )}

              <div className="card mr-block">
                <div className="section-title">Накопленный результат</div>
                <p className="mr-note" style={{ marginTop: 0, marginBottom: 6 }}>
                  {rep.prevKey
                    ? <>Сплошная линия — {rep.label.toLowerCase()}, пунктир — {rep.prevLabel.toLowerCase()} для сравнения.</>
                    : <>По месяцам, с первой закрытой сделки.</>}
                </p>
                <EquityChart curve={rep.curve} prev={rep.prevCurve} type={type} />
              </div>

              {rep.byStrategy.length > 0 && (
                <StrategyCard rep={rep} title="Результат по стратегиям" onDrill={(label) => openDrill(`Стратегия: ${label}`, byStrategyLabel(label))} />
              )}

              {/* Лучшая и худшая сделка — в ряд, «По инструментам» — на всю ширину: так внизу нет пустых мест */}
              <div className="mr-extremes">
                <TradeCard title="Лучшая сделка" item={rep.stats.best} onOpen={setViewItem} />
                <TradeCard title="Худшая сделка" item={rep.stats.worst} onOpen={setViewItem} />
              </div>

              <InstrumentsCard rows={rep.byInstrument} items={rep.items} onOpen={setViewItem} />

              <TradeListCard items={items} onOpen={setViewItem} />

              {/* «Сейчас в рынке» — про сегодня, а не про прошлый период: только в текущем месяце/году, внизу */}
              {key === currentKey && <OpenRiskCard risk={openRisk} />}
            </>
          )}

          {tab === 'mistakes' && (
            <>
              {scope === 'paper' && (
                <div className="card mr-verdict">Ошибки считаются по вашим реальным сделкам. Переключите срез на «Реальные».</div>
              )}
              {scope !== 'paper' && type !== 'month' && (
                <div className="card mr-verdict">Дисциплина и «Что стоило денег» считаются по месяцам — выберите «Месяц». «Мои входы» ниже посчитаны за {rep.label.toLowerCase()}.</div>
              )}
              {classic && !classic.empty && (
                <>
                  <div className="card mr-block">
                    <div className="section-title">Что стоило денег</div>
                    {classic.habits.length ? classic.habits.map((h) => (
                      <div key={h.id} className="mr-habit">
                        <div className="flex justify-between items-center">
                          <span style={{ fontWeight: 600 }}>{h.title}</span>
                          <span className="mr-num down">−{formatCurrency(Math.round(h.costRub))}</span>
                        </div>
                        <div className="mr-habit-detail">{h.detail}</div>
                        {h.confidence !== 'confirmed' && <div className="mr-habit-flag">гипотеза: n={h.sampleSize}, для уверенного вывода нужно от {MIN_SAMPLE}</div>}
                      </div>
                    )) : <p className="mr-note" style={{ marginTop: 0 }}>За период дорогих привычек не нашлось — либо их нет, либо сделок мало для вывода.</p>}
                    {classic.fixedHabits.length > 0 && <div className="mr-fixed"><b>Ушло с прошлого месяца:</b> {classic.fixedHabits.join(', ').toLowerCase()}</div>}
                  </div>
                  <div className="card mr-block">
                    <div className="section-title">Дисциплина (реальные сделки)</div>
                    <Discipline d={classic.discipline} />
                  </div>
                </>
              )}
              <EntryKindsCard j={journal} />
              {scope !== 'paper' && <ExitSimulator items={rep.items} userProfile={userProfile} label={rep.label} />}
              {entryStats && entryStats.groups.length > 0 && (
                <div className="card mr-block">
                  <div className="section-title">Мои входы</div>
                  <p className="mr-note" style={{ marginTop: 0 }}>
                    Как отработали ваши реальные входы: направление, день недели, время суток (по Москве), срок удержания.
                    {entryStats.total < MIN_SAMPLE ? ` Сделок ${entryStats.total} — для уверенных выводов нужно от ${MIN_SAMPLE}, читайте как наблюдение.` : ''}
                  </p>
                  <div className="mr-entry-grid">
                    {entryStats.groups.map((g) => (
                      <div key={g.id}>
                        <div className="mr-entry-title">{g.title}</div>
                        <table className="table table-compact">
                          <thead><tr><th></th><th>Сделок</th><th>Прибыльных</th><th style={{ textAlign: 'right' }}>Итог</th></tr></thead>
                          <tbody>
                            {g.rows.map((r) => (
                              <tr key={r.label} style={r.count < 3 ? { opacity: 0.6 } : undefined}>
                                <td style={{ fontWeight: 600 }}>{r.label.replace(/^\d\) /, '')}</td><td>{r.count}</td><td>{Math.round(r.winrate)}%</td>
                                <td className={`mr-num ${sgn(r.pnl)}`}>{money(r.pnl)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {scope !== 'paper' && !(classic && !classic.empty) && !(entryStats && entryStats.groups.length > 0) && !journal?.entryKinds?.length && (
                <div className="card mr-verdict">За период данных для разбора ошибок пока нет.</div>
              )}
            </>
          )}

          {tab === 'versus' && (
            <>
              <div className="card mr-block">
                <div className="section-title">Кто был прав</div>
                {duel.length > 0 ? (
                  <>
                    <div className="mr-duel">
                      <button type="button" className="mr-duel-side" onClick={() => openDrill('Вы вышли лучше системы', duelMine)} title="Показать сделки">
                        <span>Вы</span><b>{duelMine.length}</b>
                      </button>
                      <i>:</i>
                      <button type="button" className="mr-duel-side" onClick={() => openDrill('Система вышла бы лучше', duelSys)} title="Показать сделки">
                        <b>{duelSys.length}</b><span>Система</span>
                      </button>
                    </div>
                    <p className="mr-note">
                      Считаются закрытые реальные сделки, где разбор сравнил ваш выход с выходом по правилам стратегии: {duel.length}.
                      Счёт — по числу сделок, не по рублям. Нажмите на число, чтобы увидеть сделки.
                    </p>
                  </>
                ) : <p className="mr-note" style={{ marginTop: 0 }}>За период нет сделок, где ваш выход можно сравнить с выходом системы. Сравнение появляется при закрытии сделки, которая велась по стратегии с правилами выхода.</p>}
              </div>
              <VersusCard rep={rep} />
              <DecisionCard j={journal} label={rep.label} />
            </>
          )}

          {tab === 'strategies' && (
            <>
              <p className="mr-note" style={{ marginTop: 0 }}>Как работают сами правила: сделки по стратегиям за {rep.label.toLowerCase()}. Настройка стратегий и проверка на истории — в разделе «Стратегии».</p>
              <ComparisonCard cmp={comparison} label={rep.label} />
              {rep.byStrategy.length > 0 && <StrategyCard rep={rep} onDrill={(label) => openDrill(`Стратегия: ${label}`, byStrategyLabel(label))} />}
              {(!comparison || !comparison.hasAny) && rep.byStrategy.length === 0 && (
                <div className="card mr-verdict">За период нет сделок по стратегиям.</div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

// ---------- сделки, из которых получилась цифра ----------
function DrillModal({ drill, onClose, onOpen }) {
  const total = drill.items.reduce((s2, x) => s2 + (Number(x.pnl) || 0), 0);
  return (
    <div className="modal-overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ maxWidth: 720, width: '96vw' }}>
        <div className="modal-header">
          <h2 className="modal-title">{drill.title}</h2>
          <button className="modal-close" onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">
          {drill.note && <p className="mr-note" style={{ marginTop: 0 }}>{drill.note}</p>}
          <p className="mr-note" style={{ marginTop: 0 }}>Сделок: <b>{drill.items.length}</b>, итог <b className={`mr-num ${sgn(total)}`}>{money(total)}</b>. Нажмите на сделку — откроется её график.</p>
          <TradeRows items={drill.items} onOpen={onOpen} />
        </div>
      </div>
    </div>
  );
}

function TradeRows({ items, onOpen }) {
  if (!items.length) return <p className="mr-note" style={{ marginTop: 0 }}>Сделок нет.</p>;
  return (
    <div className="mr-sublist mr-sublist-tall">
      {items.map((x, k) => (
        <button key={x.raw?.id || k} type="button" className="mr-subrow mr-subrow-wide" onClick={() => onOpen?.(x)} title="Открыть график сделки">
          <span>{x.closed instanceof Date ? x.closed.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }) : '—'}</span>
          <span style={{ fontWeight: 600 }}>{x.ticker}</span>
          <span>{x.direction === 'short' ? 'Шорт' : 'Лонг'} <i className="mr-src">{x.src === 'paper' ? 'бумага' : 'реал'}</i></span>
          <span className="mr-subnote">{x.strategy || ''}</span>
          <b className={`mr-num ${sgn(x.pnl)}`}>{money(x.pnl)}</b>
          <em>график →</em>
        </button>
      ))}
    </div>
  );
}

// Полный перечень сделок периода — свёрнут, чтобы не удлинять страницу.
function TradeListCard({ items, onOpen }) {
  const [open, setOpen] = useState(false);
  const sorted = useMemo(() => [...items].sort((p, q) => (q.closed || 0) - (p.closed || 0)), [items]);
  return (
    <div className="card mr-block">
      <div className="flex justify-between items-center">
        <div className="section-title" style={{ marginBottom: 0 }}>Все сделки периода · {items.length}</div>
        <button type="button" className="mr-linkbtn" onClick={() => setOpen((v) => !v)}>{open ? 'Свернуть' : 'Показать'}</button>
      </div>
      {open && <div style={{ marginTop: 10 }}><TradeRows items={sorted} onOpen={onOpen} /></div>}
    </div>
  );
}

// «По сигналу или по своему решению» — вынесено из журнала решений во вкладку «Мои ошибки».
function EntryKindsCard({ j }) {
  if (!j || !j.entryKinds?.length) return null;
  return (
    <div className="card mr-block">
      <div className="section-title">Входы: по сигналу или по своему решению</div>
      <table className="table table-compact">
        <thead><tr><th>Причина входа</th><th>Сделок</th><th>Прибыльных</th><th style={{ textAlign: 'right' }}>Итог</th></tr></thead>
        <tbody>
          {j.entryKinds.map((k) => (
            <tr key={k.kind}><td style={{ fontWeight: 600 }}>{k.label}</td><td>{k.count}</td><td>{Math.round(k.winrate)}%</td>
              <td className={`mr-num ${sgn(k.pnl)}`}>{money(k.pnl)}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------- общий риск открытых позиций ----------
function OpenRiskCard({ risk }) {
  const t = risk.total;
  if (!t.count) return null;
  const pct = (v) => (v == null ? '—' : `${v.toFixed(1)}%`);
  return (
    <div className="card mr-block mr-risk">
      <div className="section-title">Сейчас в рынке: риск открытых позиций</div>
      {t.count > 0 ? (
        <>
          <div className="mr-risk-top">
            <div>
              <div className="mr-kpi-label">Если сработают все стопы</div>
              <div className="mr-kpi-value down">−{formatCurrency(Math.round(t.riskRub))}</div>
              <div className="mr-kpi-sub">{pct(t.riskPct)} депозита · позиций {t.count}</div>
            </div>
            <div>
              <div className="mr-kpi-label">В рынке на сумму</div>
              <div className="mr-kpi-value">{formatCurrency(Math.round(t.notional))}</div>
              <div className="mr-kpi-sub">{pct(t.exposurePct)} депозита (с плечом может быть больше 100%)</div>
            </div>
          </div>
          {risk.byTicker.length > 0 && (
            <table className="table table-compact" style={{ marginTop: 10 }}>
              <thead><tr><th>Инструмент</th><th>Позиций</th><th>Стратегии</th><th style={{ textAlign: 'right' }}>Риск</th></tr></thead>
              <tbody>
                {risk.byTicker.map((r) => (
                  <tr key={r.key}>
                    <td style={{ fontWeight: 600 }}>{r.ticker}</td><td>{r.count}</td>
                    <td>{r.strategies.join(', ')}</td>
                    <td className="mr-num down">−{formatCurrency(Math.round(r.riskRub))}{r.riskPct != null ? ` · ${r.riskPct.toFixed(1)}%` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {risk.warnings.map((w) => <div key={w.code + w.text} className="mr-risk-warn">{w.text}</div>)}
        </>
      ) : (
        <p className="mr-note" style={{ marginTop: 0 }}>Реальных открытых позиций нет.</p>
      )}
    </div>
  );
}

// ---------- журнал решений ----------
function DecisionCard({ j, label }) {
  if (!j || !j.hasAnything) return null;
  const avgTxt = (b) => (b.count ? `${money(b.avg)} за сделку · ${Math.round(b.winrate)}% прибыльных` : '—');
  return (
    <div className="card mr-block">
      <div className="section-title">Журнал решений</div>
      {j.signals > 0 ? (
        <>
          <p className="mr-note" style={{ marginTop: 0 }}>
            Сигналов за {label.toLowerCase()}: <b>{j.signals}</b>. Отмечено вами или по данным Т-Банка: <b>{j.marked}</b>
            {j.unmarkedSignals > 0 && <>, без отметки: <b>{j.unmarkedSignals}</b></>}.
          </p>
          <table className="table table-compact">
            <thead><tr><th>Что вы сделали</th><th>Закрытых сигналов</th><th>Итог системы по ним</th><th>В среднем</th></tr></thead>
            <tbody>
              <tr><td style={{ fontWeight: 600 }}>Вошли</td><td>{j.followed.count}</td>
                <td className={`mr-num ${sgn(j.followed.pnl)}`}>{j.followed.count ? money(j.followed.pnl) : '—'}</td><td>{avgTxt(j.followed)}</td></tr>
              <tr><td style={{ fontWeight: 600 }}>Пропустили</td><td>{j.skipped.count}</td>
                <td className={`mr-num ${sgn(j.skipped.pnl)}`}>{j.skipped.count ? money(j.skipped.pnl) : '—'}</td><td>{avgTxt(j.skipped)}</td></tr>
              <tr><td style={{ fontWeight: 600 }}>Без отметки</td><td>{j.unmarked.count}</td>
                <td className={`mr-num ${sgn(j.unmarked.pnl)}`}>{j.unmarked.count ? money(j.unmarked.pnl) : '—'}</td><td>{avgTxt(j.unmarked)}</td></tr>
            </tbody>
          </table>
          <p className="mr-note"><b>{j.verdict.enough ? 'Вывод: ' : ''}</b>{j.verdict.text}</p>
          {j.reasons.length > 0 && (
            <>
              <div className="mr-cmp-sub">Причины пропусков</div>
              <table className="table table-compact">
                <thead><tr><th>Причина</th><th>Сигналов</th><th style={{ textAlign: 'right' }}>Чего стоил пропуск</th></tr></thead>
                <tbody>
                  {j.reasons.map((r) => (
                    <tr key={r.reason}><td style={{ fontWeight: 600 }}>{r.reason}</td><td>{r.count}</td>
                      <td className={`mr-num ${sgn(-r.pnl)}`}>{r.pnl > 0 ? `упущено ${money(r.pnl)}` : r.pnl < 0 ? `сэкономлено ${money(-r.pnl)}` : '—'}</td></tr>
                  ))}
                </tbody>
              </table>
              <p className="mr-note">Цифры — результат системы по пропущенным сигналам, а не ваш: вы этих денег не получили и не потеряли.</p>
            </>
          )}
        </>
      ) : <p className="mr-note" style={{ marginTop: 0 }}>За период не было бумажных сигналов.</p>}

    </div>
  );
}

// ---------- сравнение стратегий ----------
const fmtPct1 = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);

function ComparisonCard({ cmp, label }) {
  if (!cmp || !cmp.hasAny) return null;
  const holdText = (d) => (d == null ? '—' : d < 1 ? `${Math.max(1, Math.round(d * 24))} ч` : `${Math.round(d * 10) / 10} дн`);
  const table = (rows, best = null) => {
    const b = (metric, key) => (best && best[metric] === key ? 'mr-best' : '');
    return (
      <div className="table-wrapper">
        <table className="table table-compact mr-cmp">
          <thead>
            <tr>
              <th>Стратегия</th><th>Сигналов</th><th>Сделок</th><th>Прибыльных</th>
              <th style={{ textAlign: 'right' }}>Итог</th><th>Профит-фактор</th><th>Срок</th>
              {best && <th>Забрано хода</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td>
                  <div style={{ fontWeight: 600 }}>{r.name}</div>
                  <div className="mr-cmp-cap">{r.caption || 'горизонт не задан'}</div>
                </td>
                <td>{r.signals}</td>
                <td>{r.stats.total}</td>
                <td className={b('winrate', r.key)}>{r.stats.total ? `${Math.round(r.stats.winrate)}%` : '—'}</td>
                <td className={`mr-num ${sgn(r.stats.pnl)} ${b('pnl', r.key)}`}>{money(r.stats.pnl)}</td>
                <td className={b('profitFactor', r.key)}>{pfText(r.stats.profitFactor)}</td>
                <td>{holdText(r.avgHoldDays)}</td>
                {best && <td className={b('capture', r.key)}>{r.capture ? `${fmtPct1(r.capture.ratio)} (${r.capture.n})` : 'мало данных'}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };
  const rest = cmp.clusters.filter((c) => !c.comparable);
  return (
    <div className="card mr-block">
      <div className="section-title">Сравнение стратегий</div>
      <p className="mr-note" style={{ marginTop: 0 }}>{comparisonNote(cmp)}</p>

      {cmp.comparableClusters.map((c) => (
        <div key={c.classKey} className="mr-cmp-cluster">
          <div className="mr-cmp-head">Одного класса: {c.caption} <span>— сравниваются напрямую</span></div>
          {table(c.rows, c.best)}
          <p className="mr-note">
            «Забрано хода» — какую долю максимального движения цены за время сделки стратегия превратила в результат;
            в скобках — по скольким сделкам посчитано (нужно от 3). Лучшее значение в строке выделено.
          </p>
          {c.shared.length > 0 && (
            <>
              <div className="mr-cmp-sub">Общие инструменты</div>
              <table className="table table-compact">
                <thead><tr><th>Инструмент</th>{c.rows.map((r) => <th key={r.key} style={{ textAlign: 'right' }}>{r.name}</th>)}</tr></thead>
                <tbody>
                  {c.shared.map((sh) => (
                    <tr key={sh.ticker}>
                      <td style={{ fontWeight: 600 }}>{sh.ticker}</td>
                      {c.rows.map((r) => {
                        const cell = sh.rows.find((x) => x.key === r.key);
                        return <td key={r.key} className={`mr-num ${cell ? sgn(cell.pnl) : ''}`}>{cell ? `${money(cell.pnl)} (${cell.count})` : '—'}</td>;
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      ))}

      {rest.length > 0 && (
        <div className="mr-cmp-cluster">
          <div className="mr-cmp-head">{cmp.comparableClusters.length ? 'Остальные' : 'Стратегии'} — только факты за {label.toLowerCase()}</div>
          {table(rest.flatMap((c) => c.rows))}
        </div>
      )}
    </div>
  );
}

function summaryLine(rep) {
  const s = rep.stats;
  const parts = [`${rep.label}: ${s.total} закрытых, результат ${money(s.pnl)}, ${Math.round(s.winrate)}% прибыльных.`];
  if (rep.delta.hasPrev) parts.push(`Против ${rep.prevLabelGen} — ${rep.delta.pnl >= 0 ? 'лучше' : 'хуже'} на ${formatCurrency(Math.abs(Math.round(rep.delta.pnl)))}.`);
  const { real, paper } = rep.versus;
  if (rep.scope !== 'paper' && real.total && paper.total) {
    const better = real.avg >= paper.avg ? 'вы' : 'система';
    parts.push(`В среднем за сделку лучше ${better}: ${money(real.avg)} против ${money(paper.avg)}.`);
  }
  return parts.join(' ');
}

function Delta({ value, suffix = '', invert = false }) {
  if (value == null || !Number.isFinite(value)) return null;
  const good = invert ? value < 0 : value > 0;
  if (Math.round(value) === 0) return <span className="mr-delta">без изменений</span>;
  return <span className={`mr-delta ${good ? 'up' : 'down'}`}>{value > 0 ? '▲' : '▼'} {formatCurrency(Math.abs(Math.round(value)))}{suffix}</span>;
}

function KpiRow({ rep, onDrill = {} }) {
  const s = rep.stats, d = rep.delta;
  const cards = [
    { label: 'Результат', value: money(s.pnl), cls: sgn(s.pnl), drill: onDrill.all,
      sub: (
        <>
          {d.hasPrev ? <><Delta value={d.pnl} /> к {rep.prevLabel.toLowerCase()}</> : rep.prevKey ? 'прошлый период без сделок' : 'за всё время'}
          {s.realizedOpen !== 0 && (
            <div title="Часть прибыли, зафиксированная по сделкам, которые ещё открыты. Входит в результат, но не в число сделок.">
              в т.ч. зафиксировано по открытым: <b className={sgn(s.realizedOpen)}>{money(s.realizedOpen)}</b>
            </div>
          )}
        </>
      ) },
    { label: 'Сделок', value: s.total, drill: onDrill.all, sub: d.hasPrev ? `в ${rep.prevLabelIn} — ${rep.prevStats.total}` : '—' },
    { label: 'Прибыльных', value: `${Math.round(s.winrate)}%`, drill: onDrill.wins, sub: d.winrate != null ? `${d.winrate >= 0 ? '+' : '−'}${Math.abs(d.winrate).toFixed(0)} п.п. к прошлому` : `${s.wins} из ${s.total}` },
    { label: 'Профит-фактор', value: pfText(s.profitFactor), sub: 'заработано на рубль потерь' },
    { label: 'Средняя сделка', value: money(s.avg), cls: sgn(s.avg), drill: onDrill.losses, drillTitle: 'Показать убыточные сделки',
      sub: [s.wins ? `выигрыш ${money(s.avgWin)}` : 'прибыльных нет', s.avgLoss ? `проигрыш ${money(s.avgLoss)}` : 'убыточных нет'].join(', ') },
    { label: 'Макс. просадка', value: ddText(s.maxDrawdown), cls: s.maxDrawdown > 0 ? 'down' : '', sub: s.maxDrawdown > 0 ? 'от пика накопленного итога' : 'итог не опускался ниже пика' },
  ];
  return (
    <div className="mr-kpis">
      {cards.map((c) => (
        <div key={c.label} className={`mr-kpi${c.drill ? ' mr-clickable' : ''}`}
          {...(c.drill ? { role: 'button', tabIndex: 0, title: c.drillTitle || 'Показать сделки', onClick: c.drill, onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); c.drill(); } } } : {})}>
          <div className="mr-kpi-label">{c.label}</div>
          <div className={`mr-kpi-value ${c.cls || ''}`}>{c.value}</div>
          <div className="mr-kpi-sub">{c.sub}</div>
        </div>
      ))}
    </div>
  );
}

// Накопленная кривая: линия периода + пунктир прошлого, нулевая линия, подписи шкалы. Свои
// SVG вместо библиотеки: график на 12–31 точку, который должен нормально печататься.
function EquityChart({ curve, prev, type }) {
  const W = 760, H = 220, L = 54, R = 12, T = 10, B = 24;
  const series = curve.map((c) => c.cumulative);
  const prevS = (prev || []).map((c) => c.cumulative);
  const all = [0, ...series, ...prevS];
  let max = Math.max(...all), min = Math.min(...all);
  if (max === min) { max += 1; min -= 1; }
  const pad = (max - min) * 0.08; max += pad; min -= pad;
  const x = (i, n) => L + (n > 1 ? (i / (n - 1)) * (W - L - R) : (W - L - R) / 2);
  const y = (v) => T + (1 - (v - min) / (max - min)) * (H - T - B);
  const path = (arr, n = arr.length) => arr.map((v, i) => `${i ? 'L' : 'M'}${x(i, n).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  // Линия периода рисуется только до последнего дня со сделками — дальше «плато» выглядело бы как факт.
  let lastIdx = series.length - 1;
  while (lastIdx > 0 && curve[lastIdx].trades === 0) lastIdx -= 1;
  const own = series.slice(0, lastIdx + 1);
  const end = own[own.length - 1] ?? 0;
  const color = end >= 0 ? 'var(--green)' : 'var(--red)';
  const ticks = [max - pad, 0, min + pad].map((v) => Math.round(v));
  const n1 = series.length - 1;
  const xLabels = type === 'year' ? [0, 3, 6, 9, 11]
    : type === 'week' ? [0, 1, 2, 3, 4, 5, 6]
      : type === 'all' ? [...new Set([0, Math.round(n1 / 4), Math.round(n1 / 2), Math.round((3 * n1) / 4), n1])]
        : [0, 7, 14, 21, n1];
  const area = `${path(own, series.length)} L${x(own.length - 1, series.length).toFixed(1)},${y(0).toFixed(1)} L${x(0, series.length).toFixed(1)},${y(0).toFixed(1)} Z`;
  return (
    <div className="mr-chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Накопленный результат">
        {ticks.map((t, i) => (
          <g key={i}>
            <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} className={t === 0 ? 'zero' : 'grid'} />
            <text x={L - 8} y={y(t) + 4} textAnchor="end" className="axis">{t.toLocaleString('ru-RU')}</text>
          </g>
        ))}
        {prevS.length > 0 && <path d={path(prevS)} className="prev" />}
        <path d={area} fill={color} opacity="0.10" />
        <path d={path(own, series.length)} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        {own.length > 0 && <circle cx={x(own.length - 1, series.length)} cy={y(end)} r="3.5" fill={color} />}
        {xLabels.filter((i) => curve[i]).map((i) => (
          <text key={i} x={x(i, series.length)} y={H - 6} textAnchor="middle" className="axis">{curve[i].label}</text>
        ))}
      </svg>
      <div className="mr-chart-end">Итог на конец: <b className={end >= 0 ? 'up' : 'down'}>{money(end)}</b></div>
    </div>
  );
}

function VersusCard({ rep }) {
  const { real, paper } = rep.versus;
  const row = (label, f) => (
    <tr><td className="mr-lbl">{label}</td><td className="mr-v">{real.total ? f(real) : '—'}</td><td className="mr-v">{paper.total ? f(paper) : '—'}</td></tr>
  );
  const bothSides = real.total && paper.total;
  return (
    <div className="card mr-block">
      <div className="section-title">Я против системы</div>
      <p className="mr-note" style={{ marginTop: 0 }}>Реальные сделки и бумажные сделки робота за {rep.label.toLowerCase()} — рядом.</p>
      <table className="table table-compact mr-versus">
        <thead><tr><th></th><th className="mr-v">Я (реальные)</th><th className="mr-v">Система (бумага)</th></tr></thead>
        <tbody>
          {row('Сделок', (s) => s.total)}
          {row('Результат', (s) => <span className={`mr-num ${sgn(s.pnl)}`}>{money(s.pnl)}</span>)}
          {row('Прибыльных', (s) => `${Math.round(s.winrate)}%`)}
          {row('Средняя сделка', (s) => <span className={`mr-num ${sgn(s.avg)}`}>{money(s.avg)}</span>)}
          {row('Профит-фактор', (s) => pfText(s.profitFactor))}
          {row('Макс. просадка', (s) => ddText(s.maxDrawdown))}
        </tbody>
      </table>
      <p className="mr-note">
        {bothSides
          ? `По средней сделке впереди ${real.avg >= paper.avg ? 'вы' : 'система'}. Суммы не совсем сопоставимы: у бумажных объём считается по правилам риска, у реальных — как вы сами решили.`
          : 'Сравнение появится, когда за период есть и реальные, и бумажные закрытые сделки.'}
      </p>
    </div>
  );
}

function StrategyCard({ rep, title = 'Стратегии', onDrill = null }) {
  const rows = rep.byStrategy;
  const maxAbs = Math.max(1, ...rows.map((r) => Math.abs(r.pnl)));
  return (
    <div className="card mr-block">
      <div className="section-title">{title}</div>
      {rows.length <= 1 && <p className="mr-note" style={{ marginTop: 0 }}>
        {rows.length ? 'За период торговала одна стратегия.' : 'Нет данных.'} Чтобы сравнивать несколько, отметьте их в Настройках → Бумажные сделки.
      </p>}
      <div className="mr-strats">
        {rows.map((r) => (
          <div key={r.label} className={`mr-strat${onDrill ? ' mr-clickable' : ''}`}
            {...(onDrill ? { role: 'button', tabIndex: 0, title: 'Показать сделки стратегии', onClick: () => onDrill(r.label), onKeyDown: (e) => { if (e.key === 'Enter') onDrill(r.label); } } : {})}>
            <div className="mr-strat-top">
              <span className="mr-strat-name">{r.label}</span>
              <span className={`mr-num ${sgn(r.pnl)}`}>{money(r.pnl)}</span>
            </div>
            <div className="mr-strat-bar"><i className={sgn(r.pnl)} style={{ width: `${Math.max(3, (Math.abs(r.pnl) / maxAbs) * 100)}%` }} /></div>
            {/* Четыре показателя плитками: карточка заполняет высоту соседней («Я против системы») даже при двух стратегиях */}
            <div className="mr-strat-grid">
              <div><span>Сделок</span><b>{r.count}</b></div>
              <div><span>Прибыльных</span><b>{Math.round(r.winrate)}%</b></div>
              <div><span>Профит-фактор</span><b>{pfText(r.profitFactor)}</b></div>
              <div><span>Средняя</span><b className={sgn(r.avg)}>{money(r.avg)}</b></div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Discipline({ d }) {
  if (d.signals === 0 && d.withPostmortem === 0) {
    return <p className="mr-note" style={{ marginTop: 0 }}>За период не было отмеченных решений по сигналам и разобранных сделок. Решения появляются, когда вы нажимаете кнопки в уведомлениях, разбор — при закрытии сделки.</p>;
  }
  return (
    <>
      {d.signals > 0 && (
        <>
          <div className="stat-row"><span className="stat-row-label">Сигналов пришло</span><span className="stat-row-value">{d.signals}</span></div>
          <div className="stat-row"><span className="stat-row-label">Отработано</span><span className="stat-row-value text-green">{d.acted}</span></div>
          <div className="stat-row"><span className="stat-row-label">Пропущено</span><span className="stat-row-value">{d.skipped}</span></div>
          {d.topReasons.length > 0 && <div className="mr-reasons">{d.topReasons.map((r) => <div key={r.reason} className="mr-reason"><span>{r.reason}</span><span>{r.count}</span></div>)}</div>}
        </>
      )}
      {d.withPostmortem > 0 && (
        <div className="mr-vs">
          В {d.behindCount} из {d.withPostmortem} разобранных сделок система на вашем месте вышла бы лучше
          {d.vsSystemAvg != null && <> — в среднем на <b>{Math.abs(d.vsSystemAvg).toFixed(2)} п.п.</b>{d.vsSystemAvg >= 0 ? ' в вашу пользу' : ' в пользу системы'}</>}.
        </div>
      )}
    </>
  );
}

function TradeCard({ title, item, onOpen }) {
  if (!item) return <div className="card mr-block"><div className="section-title">{title}</div><p className="mr-note" style={{ marginTop: 0 }}>Нужно хотя бы две закрытые сделки за период.</p></div>;
  const t = item.raw || {};
  const closed = item.closed instanceof Date ? item.closed.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }) : null;
  return (
    <div
      className={`card mr-block mr-tradecard${onOpen ? ' mr-clickable' : ''}`}
      {...(onOpen ? { role: 'button', tabIndex: 0, title: 'Открыть график сделки', onClick: () => onOpen(item), onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(item); } } } : {})}
    >
      <div className="section-title">{title}</div>
      <div className="mr-trade">
        <div>
          <div className="mr-trade-ticker">{item.ticker} <span className="mr-src">{item.src === 'paper' ? 'бумага' : 'реал'}</span></div>
          <div className="mr-note" style={{ margin: 0 }}>
            {item.direction === 'short' ? 'Шорт' : 'Лонг'}{t.entryPrice ? ` · вход ${px(t.entryPrice)}` : ''}{t.exitPrice ? ` → выход ${px(t.exitPrice)}` : ''}
          </div>
          <div className="mr-trade-meta">{[item.strategy, closed ? `закрыта ${closed}` : null].filter(Boolean).join(' · ')}</div>
          {onOpen && <div className="mr-open-hint">Открыть график сделки →</div>}
        </div>
        <div className={`mr-trade-pnl mr-num ${sgn(item.pnl)}`}>{money(item.pnl)}</div>
      </div>
    </div>
  );
}

// «По инструментам» — на всю ширину: сколько сделок, доля прибыльных, итог и полоска вклада в результат.
// Строку можно раскрыть — увидеть сделки по инструменту; сделку — открыть на графике (где вход, выход, фиксации).
const INSTR_SHOWN = 12;
function InstrumentsCard({ rows, items = [], onOpen }) {
  const [all, setAll] = useState(false);
  const [openTicker, setOpenTicker] = useState(null);
  const shown = all ? rows : rows.slice(0, INSTR_SHOWN);
  const maxAbs = Math.max(1, ...shown.map((i) => Math.abs(i.pnl)));
  const tradesOf = (ticker) => items.filter((x) => x.ticker === ticker).sort((p, q) => q.closed - p.closed);
  return (
    <div className="card mr-block">
      <div className="section-title">По инструментам</div>
      <div className="table-wrapper">
        <table className="table table-compact mr-instruments">
          <thead><tr><th>Тикер</th><th>Сделок</th><th>Прибыльных</th><th>Вклад в результат</th><th style={{ textAlign: 'right' }}>Итог</th></tr></thead>
          <tbody>
            {shown.map((i) => {
              const isOpen = openTicker === i.label;
              return (
                <React.Fragment key={i.label}>
                  <tr
                    className={`mr-row-click${isOpen ? ' open' : ''}`} tabIndex={0} role="button" aria-expanded={isOpen}
                    title="Показать сделки по инструменту" onClick={() => setOpenTicker(isOpen ? null : i.label)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpenTicker(isOpen ? null : i.label); } }}
                  >
                    <td style={{ fontWeight: 600 }}><span className="mr-chev">{isOpen ? '▾' : '▸'}</span> {i.label}</td>
                    <td>{i.count || '—'}</td>
                    <td>{i.count ? `${Math.round(i.winrate)}%` : '—'}</td>
                    <td className="mr-ibar-cell"><div className="mr-ibar"><i className={sgn(i.pnl)} style={{ width: `${Math.max(2, (Math.abs(i.pnl) / maxAbs) * 100)}%` }} /></div></td>
                    <td className={`mr-num ${sgn(i.pnl)}`}>{money(i.pnl)}</td>
                  </tr>
                  {isOpen && (
                    <tr className="mr-sub">
                      <td colSpan={5}>
                        <div className="mr-sublist">
                          {tradesOf(i.label).map((x, k) => (
                            <button key={x.raw?.id || k} type="button" className="mr-subrow" onClick={() => onOpen?.(x)} title="Открыть график сделки">
                              <span>{x.closed instanceof Date ? x.closed.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }) : '—'}</span>
                              <span>{x.direction === 'short' ? 'Шорт' : 'Лонг'} <i className="mr-src">{x.src === 'paper' ? 'бумага' : 'реал'}</i></span>
                              <span className="mr-subnote">{x.strategy || ''}</span>
                              <b className={`mr-num ${sgn(x.pnl)}`}>{money(x.pnl)}</b>
                              <em>график →</em>
                            </button>
                          ))}
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.length > INSTR_SHOWN && (
        <div className="mr-note">
          {all ? `Показаны все ${rows.length}.` : `Показаны ${shown.length} из ${rows.length}.`}{' '}
          <button type="button" className="mr-linkbtn" onClick={() => setAll((v) => !v)}>{all ? 'Свернуть' : `Показать все ${rows.length}`}</button>
        </div>
      )}
    </div>
  );
}
