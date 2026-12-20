// src/components/cockpit/RadarPanel.js
//
// Радар входа внутри «Сопровождения» — тот же самый механизм, что уже работает в
// Журнале и на Дашборде (RadarLiveContext + services/radar.js), просто показан здесь,
// рядом с открытой позицией, чтобы не переключаться между вкладками. Ничего не
// дублирует: список инструментов и опрос стратегии — общие на всё приложение.
//
// Раньше добавить тикер можно было только из Журнала, и только вписав его руками —
// теперь здесь же открывается каталог: инструмент можно найти по названию, отметить
// сразу несколько и сразу выбрать таймфрейм проверки.
import React, { useEffect, useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import { useAuth } from '../../context/AuthContext';
import { useRadarLive } from '../../context/RadarLiveContext';
import { getRadarItems, addRadarItem, deleteRadarItem } from '../../services/radar';
import { checkTradable } from '../../services/marketData/tradability';
import useFuturesMargin from '../shared/useFuturesMargin';
import { marginView, marginLine, levShort, ruGo } from '../../services/marketData/marginTrack';
import { getUserTrades } from '../../services/trades';
import { getOpenPaperTrades } from '../../services/paperTrades';
import { getCachedLogos, logoUrlFromName, logoCacheKey } from '../../services/marketData/instrumentLogos';
import InstrumentIcon from '../shared/InstrumentIcon';
import { getActiveStrategy, getStrategies } from '../../services/analytics/strategy';
import { catalogEntry } from '../../services/marketData/instrumentCatalog';
import CollapsibleSection from './CollapsibleSection';
import InstrumentPicker from './InstrumentPicker';

import Icon from '../shared/Icon';
// Строка робота под тикером повторяла то, что и так видно («2 из 4 условий»), и шумела на каждом
// тикере. Показываем её, только когда в ней что-то новое: сделка открыта, ошибка, нулевой объём,
// блокировка по экспирации. Обычное «условия не сошлись / вне торговых часов / уже открыта» скрыто
// (полный текст — во всплывающей подсказке строки и в Telegram по кнопке «Радар»).
export function isRobotNoteUseful(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  const parts = t.split(' · ').map((x) => x.replace(/^«[^»]*»:\s*/, ''));
  return parts.some((x) => !/^(вне торговых часов|условия не сошлись|бумажная сделка уже открыта|торги закрыты|клиринг)/i.test(x));
}

const rubText = (n) => Number(n).toLocaleString('ru-RU', { maximumFractionDigits: 0 });

export default function RadarPanel({ filterId: filterIdProp, onFilterChange, onItems }) {
  const { user, userProfile, updateUserProfile } = useAuth();
  const [savingAutomation, setSavingAutomation] = useState(false);

  const navigate = useNavigate();
  const { radarLive, setRadarLive, radarUpdatedAt, radarResults, checking, refresh, checkedItems, checkError } = useRadarLive() || {};
  const [listError, setListError] = useState('');
  const [items, setItems] = useState([]);
  const futuresMargin = useFuturesMargin(
    items.some((i) => i.instrumentType === 'future'), user?.uid,
    { token: userProfile?.tinkoffToken, tickers: items.filter((i) => i.instrumentType === 'future').map((i) => i.ticker) },
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [ownTickers, setOwnTickers] = useState([]);
  // Если по тикеру уже есть открытая бумажная сделка — робот её реально ведёт, и клик
  // должен показать ИМЕННО это (обе линии, следящий выход в Сопровождении), а не просто
  // график в Калькуляторе. Раньше клик всегда вёл в Калькулятор, даже когда система уже
  // торгует инструмент — то, что трейдер и просил показать.
  const [paperByTicker, setPaperByTicker] = useState({});
  // Логотипы — общий кэш на всех трейдеров (см. services/marketData/instrumentLogos.js).
  // Ключ у фьючерса — basicAsset, если он у тикера известен из встроенного каталога;
  // не известен — используется сам тикер (логотип конкретного контракта, а не базового
  // актива, но это лучше, чем совсем без иконки).
  const [logos, setLogos] = useState(new Map());
  // Какой стратегией сейчас смотрим список: 'all' — все тикеры разом, иначе только те,
  // что отслеживаются выбранной стратегией.
  const [filterIdLocal, setFilterIdLocal] = useState('all');
  // Режим Сопровождения (Обзор / конкретная стратегия) может сам задавать фильтр.
  const filterId = filterIdProp ?? filterIdLocal;
  const setFilterId = (v) => { setFilterIdLocal(v); onFilterChange?.(v); };
  const strategies = getStrategies(userProfile);
  const strategy = getActiveStrategy(userProfile);
  // Каждый тикер может смотреться по своей стратегии — резолвится так же, как в
  // RadarLiveContext: своя стратегия, если задана и ещё существует, иначе активная.
  const strategyOf = (item) => (item.strategyId && strategies.find((s) => s.id === item.strategyId)) || strategy;
  // Открыт режим одной стратегии — тикеры добавляются ей и показываются только её.
  const scopeStrategy = filterId !== 'all' ? strategies.find((s) => s.id === filterId) || null : null;

  const load = () => {
    if (!user) return;
    getRadarItems(user.uid).then((rows) => {
      setListError('');
      setItems(rows);
      onItems?.(rows);
      const keys = rows.map((it) => logoCacheKey({
        ticker: it.ticker, instrumentType: it.instrumentType, basicAsset: catalogEntry(it.ticker)?.basicAsset,
      }));
      getCachedLogos(keys).then(setLogos);
    }).catch(() => setListError('Не удалось загрузить список радара.'));
  };
  useEffect(load, [user, onItems]);
  useEffect(() => {
    if (checkedItems) {
      setListError('');
      setItems((old) => old.map((it) => checkedItems.find((row) => row.id === it.id) || it));
    }
  }, [checkedItems]);
  const hasRules = strategies.some((s) => s.conditions?.length);

  useEffect(() => {
    if (!user) { setPaperByTicker({}); return; }
    getOpenPaperTrades(user.uid)
      .then((paper) => {
        const map = {};
        for (const t of paper) map[String(t.ticker).toUpperCase()] = t.id;
        setPaperByTicker(map);
      })
      .catch(() => setPaperByTicker({}));
  }, [user]);

  // «Вы этим торговали» — самые частые тикеры из журнала. Читается один раз при первом
  // открытии каталога: на старте вкладки это лишний запрос, а внутри окна — самая
  // полезная подсказка, с чего начать список наблюдения.
  const openPicker = async () => {
    setPickerOpen(true);
    if (ownTickers.length || !user) return;
    try {
      const trades = await getUserTrades(user.uid);
      const counts = {};
      for (const t of trades) {
        const tk = (t.ticker || '').toUpperCase();
        if (tk) counts[tk] = (counts[tk] || 0) + 1;
      }
      setOwnTickers(Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([tk]) => tk));
    } catch {
      setOwnTickers([]);
    }
  };

  const handleAdd = async (picked, { timeframe, strategyId }) => {
    setSaving(true);
    try {
      // Последовательно, а не Promise.all: если на середине списка что-то упадёт,
      // добавленное до этого останется добавленным, и трейдер увидит честное «N из M».
      let ok = 0;
      const problems = [];
      for (const p of picked) {
        try {
          // Торгуется ли инструмент сейчас — выясняем до записи, а не ночью, когда чистильщик радара удалит его и напишет в Telegram.
          // Истёкший контракт заменяется на «корень» (он сам переходит на действующий) — так же, как делает чистильщик.
          const chk = await checkTradable(p.ticker, p.type);
          let ticker = p.ticker;
          let type = chk.type || p.type || 'stock';
          if (!chk.ok) {
            if (!chk.replaceWith) { problems.push(chk.reason); continue; }
            ticker = chk.replaceWith;
            type = 'future';
            toast(`${p.ticker} истёк — добавляю «${ticker}»: он сам переходит на действующий контракт`);
          }
          await addRadarItem(user.uid, { ticker, instrumentType: type, timeframe, strategyId, activeStrategyId: strategy?.id || null });
          ok += 1;
        } catch (e) {
          problems.push(e?.code === 'radar/duplicate' ? e.message : `${p.ticker}: не удалось добавить`);
        }
      }
      if (ok === picked.length) toast.success(ok === 1 ? 'Добавлено в радар' : `Добавлено: ${ok}`);
      else if (ok > 0) toast.error(`Добавлено ${ok} из ${picked.length}. ${problems.join(' ')}`);
      else toast.error(problems.join(' ') || 'Ничего не добавлено');
      // Окно закрываем, только если хоть что-то добавлено: иначе человек не поймёт, что именно не так, и выбирать придётся заново.
      if (ok > 0) setPickerOpen(false);
      load();
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (item) => {
    setItems((cur) => cur.filter((i) => i.id !== item.id)); // мгновенно, без ожидания сети
    try {
      await deleteRadarItem(item.id);
    } catch {
      toast.error('Не удалось убрать из радара');
      load();
    }
  };

  // Сколько тикеров реально смотрится каждой стратегией — переключатель должен показывать
  // не просто список стратегий, а где сейчас что-то отслеживается.
  const countFor = (id) => items.filter((i) => strategyOf(i)?.id === id).length;
  const visible = filterId === 'all' ? items : items.filter((i) => strategyOf(i)?.id === filterId);

  return (
    <CollapsibleSection
      title="Радар входа"
      badge={items.length}
      actions={(

        <button type="button" disabled={!hasRules} aria-label="Автопроверка в браузере" aria-pressed={!!radarLive} className={`ck-radar-live ${radarLive ? 'on' : ''}`} onClick={() => setRadarLive?.(!radarLive)} title="Следить за списком автоматически">
          {radarLive ? '●' : '○'}
        </button>
      )}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 8 }}>
        <button type="button" className="btn btn-secondary btn-sm" onClick={refresh}
          disabled={checking || !items.length || !hasRules}>{checking ? 'Проверяем…' : 'Проверить сейчас'}</button>
        <span className="ck-radar-sub" role="status">{checkError || listError || (!hasRules ? 'Добавьте условия стратегии' : 'Проверка в браузере без открытия сделок')}</span>
      </div>
      <label className="ck-radar-sub" style={{ display: 'block', marginBottom: 10 }}>
        <input type="checkbox" checked={userProfile?.paperAutomation ?? items.some(it => !!it.robotCheck?.at)}
          disabled={savingAutomation || !userProfile}
          onChange={async event => {
            const enabled = event.target.checked;
            setSavingAutomation(true);
            try { await updateUserProfile({ paperAutomation: enabled }); }
            catch { toast.error('Не удалось изменить настройку робота'); }
            finally { setSavingAutomation(false); }
          }} /> Фоновая проверка и ведение бумажных сделок
        <span style={{ display: 'block' }}>Реальные заявки не отправляются. При отключении ведение открытых бумажных позиций приостановится.</span>
      </label>
      {/* Переключатель, КАКИЕ тикеры сейчас показывать в списке — не путать с «активной
          стратегией» профиля ниже (та ровно одна и используется для новых сделок).
          «Активная: Все» звучало так, будто у профиля вдруг стало много активных
          стратегий сразу, — реальная жалоба «так не бывает». Это просто фильтр вида. */}
      {strategies.length > 1 && (
        <div className="ck-radar-strategy">
          Показывать:{' '}
          <select
            className="ck-select-dark ck-radar-filter-sel"
            value={filterId}
            onChange={(e) => setFilterId(e.target.value)}
            title="Показать тикеры конкретной стратегии"
          >
            <option value="all">Все инструменты ({items.length})</option>
            {strategies.map((s) => (
              <option key={s.id} value={s.id}>{s.name || 'Без названия'} ({countFor(s.id)})</option>
            ))}
          </select>
        </div>
      )}
      {/* Радар у каждой стратегии свой: в режиме стратегии новый тикер добавляется именно ей, в общем обзоре — активной
          стратегии профиля; при добавлении можно выбрать другую (см. InstrumentPicker). */}
      <div className="ck-radar-strategy">
        {scopeStrategy ? 'Добавляется в радар стратегии: ' : 'По умолчанию для новых: '}<b>{(scopeStrategy || strategy)?.name || 'не выбрана'}</b>
        {!scopeStrategy && <>{' · '}<Link to="/settings">сменить</Link></>}
      </div>
      {radarUpdatedAt && (
        <div className="ck-radar-updated">
          В браузере проверено {radarUpdatedAt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}
        </div>
      )}

      <div className="ck-radar-list">
        {!items.length && (
          <div className="ck-radar-empty">Список пуст — выберите инструменты в каталоге ниже.</div>
        )}
        {!!items.length && !visible.length && (
          <div className="ck-radar-empty">
            По этой стратегии ни одного тикера. Переключите фильтр наверху или смените
            стратегию у нужного тикера.
          </div>
        )}
        {visible.map((it) => {
          const res = radarResults?.[it.id];
          const itemStrategy = strategyOf(it);
          const pct = res?.result?.total ? Math.round((res.result.passed / res.result.total) * 100) : null;
          const hot = pct != null && pct >= (itemStrategy?.readinessThreshold ?? 100);
          const known = catalogEntry(it.ticker);
          const paperTradeId = paperByTicker[it.ticker.toUpperCase()];
          const logoKey = logoCacheKey({ ticker: it.ticker, instrumentType: it.instrumentType, basicAsset: known?.basicAsset });
          const mv = it.instrumentType === 'future' && futuresMargin.table
            ? marginView({ ticker: it.ticker, table: futuresMargin.table, state: futuresMargin.state, broker: futuresMargin.broker })
            : null;
          return (
            <div key={it.id} className="ck-radar-item">
              <button
                className={`ck-radar-row ${hot ? 'hot' : ''}`}
                onClick={() => (paperTradeId
                  ? navigate(`/cockpit?activeId=${encodeURIComponent(paperTradeId)}`)
                  // Раньше вело сразу в Калькулятор — реальная просьба: график и технический
                  // анализ показывать прямо здесь же, в Сопровождении, даже если система
                  // ещё ничего не открыла; Калькулятор остаётся отдельной кнопкой на той
                  // странице для явного входа.
                  : navigate(`/cockpit?previewTicker=${encodeURIComponent(it.ticker)}&previewType=${encodeURIComponent(it.instrumentType || 'stock')}`)
                )}
                title={`${paperTradeId ? 'Систему уже торгует эту сделку — открыть в Сопровождении' : 'Открыть график и технический анализ'}${it.robotCheck?.text ? `\nРобот: ${it.robotCheck.text}` : ''}`}
              >
                <RadarRing pct={pct} hot={hot} />
                <InstrumentIcon ticker={it.ticker} logoUrl={logoUrlFromName(logos.get(logoKey))} size={22} />
                <div className="ck-radar-info">
                  <div className="ck-radar-ticker">
                    {it.ticker}
                    {known && <span style={{ fontWeight: 400, color: 'var(--text-muted)' }}> · {known.name}</span>}
                    {paperTradeId && <span title="Уже торгует бумажной сделкой" style={{ marginLeft: 4, display: 'inline-flex', verticalAlign: 'middle' }}><Icon name="file" size={12} /></span>}
                  </div>
                  <div className="ck-radar-sub">
                    {res?.error ? res.error
                      : pct != null ? `${res.result.passed} из ${res.result.total} условий`
                        : checking ? 'Идёт проверка в браузере…' : 'В браузере ещё не проверяли'}
                  </div>
                  {mv && (
                    <div className="ck-radar-sub ck-radar-margin" title={marginTitle(mv)}>
                      {marginLine(mv)}
                      <span className="ck-radar-src"> · {mv.src === 'tbank' ? 'Т-Банк' : 'биржа'}</span>
                      {mv.change?.visible && (
                        <span className="ck-radar-chg" title={`Раньше ГО было ${ruGo(mv.change.from)} ₽, стало ${ruGo(mv.change.to)} ₽`}>
                          {' '}· было {levShort(mv.change.levFrom)}
                        </span>
                      )}
                    </div>
                  )}
                  {it.robotCheck?.text && (
                    <div className="ck-radar-sub ck-radar-robot" title={`Робот, ${new Date(it.robotCheck.at).toLocaleString('ru-RU')}: ${it.robotCheck.text}`}>
                      Робот · {new Date(it.robotCheck.at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · {it.robotCheck.text}
                    </div>
                  )}
                </div>
              </button>
              <button className="ck-radar-del" onClick={() => handleDelete(it)} title="Убрать из радара">✕</button>
            </div>
          );
        })}
      </div>

      <button className="ck-radar-add-btn" onClick={openPicker}>+ Выбрать инструменты</button>

      <InstrumentPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onAdd={handleAdd}
        existing={items.map((i) => i.ticker)}
        existingFor={(sid) => items.filter((i) => strategyOf(i)?.id === (sid || strategy?.id)).map((i) => i.ticker)}
        ownTickers={ownTickers}
        strategies={strategies}
        defaultStrategyId={(scopeStrategy || strategy)?.id || null}
        tinkoffToken={userProfile?.tinkoffToken}
        saving={saving}
      />
    </CollapsibleSection>
  );
}

// Подробности про ГО во всплывающей подсказке: какой контракт, откуда цифры, что значит плечо.
function marginTitle(mv) {
  const parts = [
    `Контракт ${mv.secid}${mv.viaRoot ? ` (радар следит за «${mv.viaRoot}» — это ближайший действующий контракт)` : ''}`,
    mv.price ? `цена ${rubText(mv.price)}${mv.priceKind === 'settle' ? ' (расчётная)' : mv.priceKind === 'prev' ? ' (вчерашняя расчётная)' : ''}, стоимость контракта ≈ ${rubText(mv.value)} ₽` : null,
    mv.src === 'tbank'
      ? 'ГО — Т-Банка (лонг и шорт отдельно), спрашивается у брокера по вашему токену'
      : 'ГО — по данным биржи, одно число на обе стороны. У брокера оно обычно выше на несколько процентов, у шорта иногда заметно выше. Чтобы видеть ГО Т-Банка, сохраните токен Т-Инвестиций в Настройках',
    'Плечо = стоимость контракта / ГО (без округления); меняется и с ценой, и с ГО',
    mv.daysLeft != null ? `до конца торгов контрактом ${mv.daysLeft} дн.` : null,
    mv.fee ? `биржевой сбор ≈ ${mv.fee.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽ за контракт` : null,
    mv.change ? `ГО менялось: ${ruGo(mv.change.from)} → ${ruGo(mv.change.to)} ₽ (${new Date(mv.change.at).toLocaleDateString('ru-RU')})` : null,
  ];
  return parts.filter(Boolean).join(' · ');
}

function RadarRing({ pct, hot }) {
  const r = 14;
  const c = 2 * Math.PI * r;
  const value = pct ?? 0;
  const off = c * (1 - value / 100);
  const color = pct == null ? 'var(--text-muted)' : hot ? 'var(--gold)' : value >= 60 ? 'var(--accent-primary)' : 'var(--text-muted)';
  return (
    <div className="ck-radar-ring">
      <svg width="34" height="34">
        <circle cx="17" cy="17" r={r} fill="none" stroke="var(--bg-surface-3)" strokeWidth="3" />
        <circle
          cx="17" cy="17" r={r} fill="none" stroke={color} strokeWidth="3" strokeLinecap="round"
          strokeDasharray={c.toFixed(1)} strokeDashoffset={off.toFixed(1)}
          transform="rotate(-90 17 17)"
        />
      </svg>
      <span style={{ color }}>{pct ?? '—'}</span>
    </div>
  );
}
