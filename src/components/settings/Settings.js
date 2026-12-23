import { listSyncAccounts } from '../../services/positionSync';
// src/components/settings/Settings.js
import React, { useState, useEffect } from 'react';
import { useAuth } from '../../context/AuthContext';
import { availableTimeframes } from '../../services/marketData/candles';
import { TARIFF_OPTIONS, TARIFFS, DEFAULT_TARIFF, commissionRateFor } from '../../services/analytics/commission';
import { describeSchedule } from '../../services/marketData/tradingSchedule';
import { getUserTrades } from '../../services/trades';
import { getStrategies } from '../../services/analytics/strategy';
import { futuresTurnoverRub, turnoverStatus } from '../../services/analytics/dayTurnover';
import { normalizeTaPrefs } from '../../services/analytics/taView';
import TaSettingsCard from './TaSettingsCard';
import OnboardingCard from '../onboarding/OnboardingCard';
import { TRUSTED_UIDS } from '../../constants/trustedUids';
import CockpitPrefsCard from './CockpitPrefsCard';
import ReportScheduleTab from '../report/ReportScheduleTab';
import { DEFAULT_SECTIONS } from '../../services/report/exportReport';
import '../report/ReportExport.css';
import '../report/MonthlyReport.css';
import toast from 'react-hot-toast';

import Icon from '../shared/Icon';
// Вкладки настроек (решение владельца, 2026-11-11/15): подключения, уведомления, торговля. Риск и деньги — в «Капитале».
const SETTINGS_TABS = [['conn', 'Подключения'], ['notif', 'Уведомления'], ['trade', 'Торговля'], ['cockpit', 'Сопровождение']];

export default function Settings() {
  const [setTab, setSetTab] = useState(() => {
    let t = null;
    try { t = new URLSearchParams(window.location.search).get('tab'); } catch { /* нет адреса */ }
    return SETTINGS_TABS.some((x) => x[0] === t) ? t : 'conn';
  });
  const pickSetTab = (id) => {
    setSetTab(id);
    try { const u = new URL(window.location.href); u.searchParams.set('tab', id); window.history.replaceState(null, '', u.toString()); } catch { /* не важно */ }
  };
  const { user, userProfile, updateUserProfile } = useAuth();
  // Отчёт по расписанию — пока только доверенным (как было в окне выгрузки).
  const canSchedule = userProfile?.role === 'admin' || TRUSTED_UIDS.includes(user?.uid);
  // Оборот по фьючерсам за сегодня — по записям журнала; нужен карточке тарифа, чтобы показать
  // ступень лестницы комиссии. Не получилось загрузить — карточка просто без этой строки.
  const [todayTurnover, setTodayTurnover] = useState(null);
  useEffect(() => {
    if (!user) return;
    getUserTrades(user.uid).then((t) => setTodayTurnover(futuresTurnoverRub(t))).catch(() => setTodayTurnover(null));
  }, [user]);
  const [form, setForm] = useState({
    displayName: '',
    tinkoffToken: '',
    tinkoffAccountId: '',
    depositSize: '',
    maxRiskPerTrade: '',
    dailyLossLimit: '',
    askJournalExtra: true,
    preferredTimeframe: '', // '' = авто по длительности сделки
    brokerTariff: DEFAULT_TARIFF,
    // Какие сессии смотрит фоновый робот. Лежат в alertPrefs вместе с остальными
    // настройками уведомлений — именно оттуда их читает робот.
    sessionMorning: true,
    sessionMain: true,
    sessionEvening: true,
    sessionWeekend: true,
    paperIgnoreRiskSizing: false,
    paperTelegram: true,
    paperStrategyIds: [], // пусто = как раньше (одна стратегия на тикер); иначе — каждая отмеченная торгует бумажно
    paperTelegramMuted: [], // стратегии, чьи бумажные сделки НЕ присылать в Telegram
    morningDigest: true,        // утренняя сводка в Telegram
    digestHour: '8',            // с какого часа по Москве
    paperDecisionButtons: false, // кнопки «Вошёл / Пропустил» под бумажными сигналами
    brokerActionSync: true,      // робот сам определяет ваши действия по позициям в Т-Банке
    marginNotifyRadar: true,     // сообщать об изменении ГО/плеча по фьючерсам из радара
    marginNotifyOpen: true,      // …и по открытым позициям (плюс предупреждение об экспирации)
    marginNotifyPct: '3',        // с какого изменения ГО, %
  });
  const [saving, setSaving] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [askExtra, setAskExtra] = useState(null); // null = не загружен ещё

  useEffect(() => {
    if (userProfile) {
      setForm(f => ({
        ...f,
        displayName: userProfile.displayName || '',
        tinkoffToken: userProfile.tinkoffToken || '',
        tinkoffAccountId: userProfile.tinkoffAccountId || '',
        depositSize: String(userProfile.depositSize ?? 0),
        maxRiskPerTrade: String(userProfile.maxRiskPerTrade || 1),
        dailyLossLimit: String(userProfile.dailyLossLimit || 3),
        preferredTimeframe: userProfile.preferredTimeframe || '',
        brokerTariff: userProfile.brokerTariff || DEFAULT_TARIFF,
        sessionMorning: userProfile.alertPrefs?.sessionMorning !== false,
        sessionMain: userProfile.alertPrefs?.sessionMain !== false,
        sessionEvening: userProfile.alertPrefs?.sessionEvening !== false,
        sessionWeekend: userProfile.alertPrefs?.sessionWeekend !== false,
        paperIgnoreRiskSizing: userProfile.alertPrefs?.paperIgnoreRiskSizing === true,
        paperTelegram: userProfile.alertPrefs?.paperTelegram !== false,
        paperStrategyIds: Array.isArray(userProfile.alertPrefs?.paperStrategyIds) ? userProfile.alertPrefs.paperStrategyIds : [],
        paperTelegramMuted: Array.isArray(userProfile.alertPrefs?.paperTelegramMuted) ? userProfile.alertPrefs.paperTelegramMuted : [],
        morningDigest: userProfile.alertPrefs?.morningDigest !== false,
        digestHour: String(userProfile.alertPrefs?.digestHour ?? 8),
        paperDecisionButtons: userProfile.alertPrefs?.paperDecisionButtons === true,
        brokerActionSync: userProfile.alertPrefs?.brokerActionSync !== false,
        marginNotifyRadar: userProfile.alertPrefs?.marginNotifyRadar !== false,
        marginNotifyOpen: userProfile.alertPrefs?.marginNotifyOpen !== false,
        marginNotifyPct: String(userProfile.alertPrefs?.marginNotifyPct ?? 3),
      }));
      // askExtra инициализируем только один раз
      if (askExtra === null) {
        setAskExtra(userProfile.askJournalExtra === true);
      }
    }
  }, [userProfile]);

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  // Блоки технического анализа: свой выбор и своя кнопка сохранения (результат виден сразу в примере).
  const [taPrefs, setTaPrefs] = useState(() => normalizeTaPrefs(userProfile?.taPrefs));
  const [taSaving, setTaSaving] = useState(false);
  useEffect(() => { setTaPrefs(normalizeTaPrefs(userProfile?.taPrefs)); }, [userProfile?.taPrefs]);
  const taDirty = JSON.stringify(taPrefs) !== JSON.stringify(normalizeTaPrefs(userProfile?.taPrefs));
  const saveTaPrefs = async () => {
    setTaSaving(true);
    try {
      await updateUserProfile({ taPrefs: normalizeTaPrefs(taPrefs) });
      toast.success('Выбор блоков сохранён');
    } catch (e) {
      toast.error('Ошибка сохранения: ' + (e.message || 'неизвестная ошибка'));
    }
    setTaSaving(false);
  };

  const save = async () => {
    setSaving(true);
    try {
      await updateUserProfile({
        displayName: form.displayName,
        tinkoffToken: form.tinkoffToken.trim(),
        tinkoffAccountId: form.tinkoffAccountId,
        depositSize: parseFloat(form.depositSize),
        maxRiskPerTrade: parseFloat(form.maxRiskPerTrade),
        dailyLossLimit: parseFloat(form.dailyLossLimit),
        askJournalExtra: askExtra === true,
        preferredTimeframe: form.preferredTimeframe || null,
        brokerTariff: form.brokerTariff,
        // Мержим, а не перезаписываем: в alertPrefs лежат ещё и настройки самих
        // уведомлений, у которых пока нет своего экрана, — перезапись стёрла бы их.
        alertPrefs: {
          ...(userProfile?.alertPrefs || {}),
          sessionMorning: form.sessionMorning,
          sessionMain: form.sessionMain,
          sessionEvening: form.sessionEvening,
          sessionWeekend: form.sessionWeekend,
          paperIgnoreRiskSizing: form.paperIgnoreRiskSizing,
          paperTelegram: form.paperTelegram,
          paperStrategyIds: form.paperStrategyIds || [],
          paperTelegramMuted: form.paperTelegramMuted || [],
          morningDigest: form.morningDigest !== false,
          digestHour: Math.min(11, Math.max(0, parseInt(form.digestHour, 10) || 8)),
          paperDecisionButtons: form.paperDecisionButtons === true,
          brokerActionSync: form.brokerActionSync !== false,
          marginNotifyRadar: form.marginNotifyRadar !== false,
          marginNotifyOpen: form.marginNotifyOpen !== false,
          marginNotifyPct: Math.min(50, Math.max(1, parseFloat(String(form.marginNotifyPct).replace(',', '.')) || 3)),
        },
      });
      toast.success('Настройки сохранены');
    } catch (e) {
      // Swallowing the real reason here is exactly what made a past failed save (empty
      // strategy write) impossible to diagnose without a temporary console.log — always
      // surface e.message (see project-testing-conventions memory).
      toast.error('Ошибка сохранения: ' + (e.message || 'неизвестная ошибка'));
    }
    setSaving(false);
  };

  return (
    <div className="page">
      <div className="page-header">
        <h1 className="page-title">Настройки</h1>
        <p className="page-subtitle">Подключения, уведомления и торговые параметры. Деньги и риск — в «Капитале»</p>
      </div>

      <div style={{maxWidth: 1040}} className="settings-wrap">
        <div className="mr-tabs" role="tablist" aria-label="Разделы настроек" style={{ marginBottom: 16 }}>
          {SETTINGS_TABS.map(([id, label]) => (
            <button key={id} role="tab" aria-selected={setTab === id} className={setTab === id ? 'on' : ''} onClick={() => pickSetTab(id)}>{label}</button>
          ))}
        </div>

        {setTab === 'conn' && (<>
        <div className="card" style={{marginBottom:20}}>
          <div className="section-title">
            <div className="section-title-icon"><Icon name="user" size={15} /></div>
            Профиль
            {/* Real user report: on a multi-account setup it wasn't obvious WHICH
                account's settings this page was even showing. */}
            {user?.email && (
              <span className="text-xs text-muted" style={{fontWeight:400, marginLeft:8}}>
                {user.email}
              </span>
            )}
          </div>
          <div className="flex flex-col gap-3">
            <div className="input-group">
              <label className="input-label">Имя</label>
              <input className="input" value={form.displayName}
                onChange={e => set('displayName', e.target.value)} placeholder="Имя трейдера"/>
            </div>
            {/* Нужен, чтобы настроить OWNER_UID в воркере отправки заявок (см.
                workers/telegram-webhook/README.md) — без него владелец не мог найти
                свой uid иначе как через консоль разработчика. Не секрет: uid сам по
                себе бесполезен без пароля и Firebase-токена. */}
            {user?.uid && (
              <div className="input-group">
                <label className="input-label">
                  Ваш ID (uid)
                  <span className="text-xs text-muted" style={{fontWeight:400}}> — нужен для настройки отправки заявок</span>
                </label>
                <div style={{display:'flex', gap:8}}>
                  <input className="input" value={user.uid} readOnly style={{fontFamily:'monospace', fontSize:12}} />
                  <button
                    type="button" className="btn btn-secondary btn-sm"
                    onClick={() => { navigator.clipboard.writeText(user.uid).catch(() => {}); toast.success('Скопировано'); }}
                  >
                    Копировать
                  </button>
                </div>
              </div>
            )}
            {/* A single "Сохранить все настройки" button at the very bottom of a long
                page was easy to miss — the trader looked for a save control right next
                to the field they'd just edited and didn't find one (real user report). */}
            <button className="btn btn-secondary btn-sm" onClick={save} disabled={saving} style={{alignSelf:'flex-start'}}>
              {saving ? <><div className="spinner" style={{width:12,height:12}}/> Сохранение...</> : 'Сохранить имя'}
            </button>
          </div>
        </div>
        </>)}

        {setTab === 'conn' && (<>
        <div className="card" style={{marginBottom:20}}>
          <div className="section-title">
            <div className="section-title-icon"><Icon name="lock" size={15} /></div>
            Т-Инвестиции API
          </div>
          <p className="text-sm text-secondary" style={{marginBottom:12}}>
            Токен используется для подгрузки цен, параметров фьючерсов и импорта сделок из Т-Инвестиций.
            Получить можно в <a href="https://www.tinkoff.ru/invest/" target="_blank" rel="noreferrer" style={{color:'var(--accent-primary)'}}>личном кабинете Т-Инвестиций</a>.
          </p>
          <div className="input-group">
            <label className="input-label">API токен</label>
            <div className="pass-wrap" style={{position:'relative'}}>
              <input
                className="input"
                // Real user report (2026-08-17): their Т-Инвестиции API-токен showed up
                // IN the real login page's password field. Root cause: this field used
                // type="password" purely for visual masking, but browsers (Chrome
                // especially) ignore autoComplete="off"/data-lpignore for password-TYPE
                // inputs specifically — they still offer to save it as a site credential,
                // and can later autofill that saved value into any OTHER password field
                // on the same origin, including the real login form. type="text" + CSS
                // masking (-webkit-text-security) gets the same visual dots without ever
                // registering as a password field, so the browser's credential manager
                // never touches it.
                type="text"
                autoComplete="off"
                data-lpignore="true"
                data-1p-ignore="true"
                value={form.tinkoffToken}
                onChange={e => {
                  const value = e.target.value;
                  setForm(f => ({ ...f, tinkoffToken: value, tinkoffAccountId: '' }));
                }}
                placeholder="t.xxx..."
                style={{paddingRight:44, WebkitTextSecurity: showToken ? 'none' : 'disc', textSecurity: showToken ? 'none' : 'disc'}}
              />
              <button
                type="button"
                style={{position:'absolute',right:12,top:'50%',transform:'translateY(-50%)',background:'none',border:'none',cursor:'pointer',fontSize:16}}
                onClick={() => setShowToken(!showToken)}
              >
                {showToken ? <Icon name="eyeOff" size={16} /> : <Icon name="eye" size={16} />}
              </button>
            </div>
            <div className="input-hint">Токен хранится в вашем профиле Firestore, не передаётся третьим лицам</div>
          </div>
          <SyncAccountPicker token={form.tinkoffToken.trim()} value={form.tinkoffAccountId}
            onChange={id => set('tinkoffAccountId', id)} />
        </div>
        </>)}

        {setTab === 'trade' && (<>
        <TariffCard tariffId={form.brokerTariff} onChange={(id) => set('brokerTariff', id)} onSave={save} saving={saving} turnover={todayTurnover} />
        </>)}

        {setTab === 'conn' && (<>
        <OrderWorkerCard userProfile={userProfile} updateUserProfile={updateUserProfile} />
        </>)}

        {setTab === 'trade' && (<>
        {/* Часы работы фонового робота. Раньше он был жёстко прибит к 10:00-18:40 МСК и
            всю вечернюю сессию не видел вообще — а по фьючерсам это живая половина дня.
            Теперь сессии берутся из общего расписания, а трейдер решает, какие смотреть. */}
        <TaSettingsCard value={taPrefs} onChange={setTaPrefs} onSave={saveTaPrefs} saving={taSaving} dirty={taDirty} />
        </>)}

        {setTab === 'notif' && (<>
        <div className="card" style={{marginBottom:20}}>
          <div className="section-title">
            <div className="section-title-icon"><Icon name="clock" size={15} /></div>
            Когда работает робот
          </div>
          <p className="text-sm text-secondary" style={{marginBottom:16}}>
            Робот проверяет открытые позиции в фоне и шлёт уведомления в Telegram —
            даже когда приложение закрыто. Здесь выбирается, какие сессии он смотрит.
            Утро и вечер обычно тоньше по ликвидности, и их можно выключить, чтобы
            не получать лишних сигналов.
          </p>

          <div className="flex flex-col gap-2" style={{marginBottom:16}}>
            {[
              ['sessionMorning', 'Утренняя сессия'],
              ['sessionMain', 'Основная сессия'],
              ['sessionEvening', 'Вечерняя сессия'],
              ['sessionWeekend', 'Сессия выходного дня (суббота и воскресенье, акции и фьючерсы)'],
            ].map(([key, label]) => (
              <label key={key} className="flex items-center gap-2" style={{cursor:'pointer'}}>
                <input
                  type="checkbox"
                  checked={form[key] !== false}
                  onChange={e => set(key, e.target.checked)}
                />
                <span style={{fontWeight:600}}>{label}</span>
              </label>
            ))}
          </div>

          <div className="text-xs text-muted" style={{lineHeight:1.7}}>
            <div><b>Фьючерсы:</b> {describeSchedule('future')}</div>
            <div><b>Акции:</b> {describeSchedule('stock')}</div>
            <div style={{marginTop:8}}>
              С 23 марта 2026 фьючерсы торгуются без остановок на клиринг в течение дня —
              клиринг один, с 23:50 до 00:30. В эти минуты торгов нет, последняя цена
              висит старая, поэтому робот в них ничего не считает и не шлёт.
            </div>
          </div>

          <button className="btn btn-primary" style={{marginTop:16}} onClick={save} disabled={saving}>
            {saving ? 'Сохранение…' : 'Сохранить'}
          </button>
        </div>
        </>)}

        {setTab === 'notif' && (<>
        {/* Бумажные сделки ведёт робот, реальных денег они не касаются — поэтому здесь
            можно позволить то, что для настоящей торговли было бы опасно. */}
        <div className="card" style={{marginBottom:20}}>
          <div className="section-title">
            <div className="section-title-icon"><Icon name="file" size={15} /></div>
            Бумажные сделки
          </div>
          <p className="text-sm text-secondary" style={{marginBottom:16}}>
            Виртуальные сделки, которые робот открывает сам по списку радара, чтобы было
            видно, как стратегия торгует без вашего вмешательства. Денег не тратят и в
            Журнал, депозит и отчёты не попадают.
          </p>

          <label className="flex items-center gap-2" style={{cursor:'pointer', marginBottom:12}}>
            <input
              type="checkbox"
              checked={form.paperIgnoreRiskSizing === true}
              onChange={e => set('paperIgnoreRiskSizing', e.target.checked)}
            />
            <span style={{fontWeight:600}}>Открывать даже те, на которые не хватает денег</span>
          </label>

          <label className="flex items-center gap-2" style={{cursor:'pointer', marginBottom:12}}>
            <input
              type="checkbox"
              checked={form.paperTelegram !== false}
              onChange={e => set('paperTelegram', e.target.checked)}
            />
            <span style={{fontWeight:600}}>Присылать их в Telegram</span>
          </label>

          {/* Несколько стратегий торгуют бумажно одновременно: каждая — по своим правилам входа и
              выхода, на каждом тикере радара своя бумажная сделка. Так видно, чем они отличаются в
              деле, а не на одной и той же сделке. Ничего не отмечено — работает как раньше. */}
          <div style={{ marginBottom: 12 }}>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Какими стратегиями торговать бумажно</div>
            <div className="text-xs text-muted" style={{ lineHeight: 1.6, marginBottom: 8 }}>
              Отметьте одну или несколько — каждая будет открывать и вести свои бумажные сделки по своим
              правилам, и их можно сравнивать в отчёте. Ничего не отмечено — как раньше: у каждого тикера
              радара своя стратегия, по одной бумажной сделке на тикер.
            </div>
            {getStrategies(userProfile).map((st) => {
              const on = (form.paperStrategyIds || []).includes(st.id);
              const muted = (form.paperTelegramMuted || []).includes(st.id);
              return (
                <div key={st.id} className="flex items-center gap-3" style={{ marginBottom: 6, flexWrap: 'wrap' }}>
                  <label className="flex items-center gap-2" style={{ cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={(e) => set('paperStrategyIds', e.target.checked
                        ? [...(form.paperStrategyIds || []), st.id]
                        : (form.paperStrategyIds || []).filter((x) => x !== st.id))}
                    />
                    <span>{st.name || 'Без названия'}</span>
                  </label>
                  {/* Своя галочка Telegram у каждой стратегии: шумную можно приглушить, не трогая остальные. */}
                  <label className="flex items-center gap-1 text-xs text-muted" style={{ cursor: 'pointer' }} title="Присылать бумажные сделки этой стратегии в Telegram">
                    <input
                      type="checkbox"
                      checked={!muted}
                      onChange={(e) => set('paperTelegramMuted', e.target.checked
                        ? (form.paperTelegramMuted || []).filter((x) => x !== st.id)
                        : [...(form.paperTelegramMuted || []), st.id])}
                    />
                    в Telegram
                  </label>
                </div>
              );
            })}
          </div>

          <div className="text-xs text-muted" style={{lineHeight:1.7, marginBottom:12}}>
            Бумажные сообщения помечены значком и словом «бумажная» в первой строке —
            в общем потоке видно с одного взгляда, где реальные деньги, а где наблюдение.
            Кнопок «Снял часть» и «Закрыл целиком» у них нет: эти кнопки записывают ВАШЕ
            решение, а бумажную сделку целиком ведёт робот. Если наблюдение начнёт шуметь,
            выключите эту галочку — сигналы по настоящим позициям продолжат приходить.
          </div>

          <div className="text-xs text-muted" style={{lineHeight:1.7}}>
            Обычно робот пропускает сигнал, если по вашему проценту риска на него не
            набирается даже одного контракта — так же, как это было бы в реальной торговле.
            Из-за этого дорогие инструменты с широким стопом (например фьючерс на индекс
            при небольшом депозите) вообще никогда не появятся в наблюдении.
            <div style={{marginTop:8}}>
              С включённой галочкой такой сигнал всё равно открывается — условным объёмом в
              1 контракт, с пометкой, что реально войти в него вы бы сейчас не смогли.
              На настоящие сделки в Калькуляторе это не влияет никак: там расчёт риска
              остаётся обязательным.
            </div>
          </div>

          <button className="btn btn-primary" style={{marginTop:16}} onClick={save} disabled={saving}>
            {saving ? 'Сохранение…' : 'Сохранить'}
          </button>
        </div>
        </>)}

        {setTab === 'trade' && (<>
        <div className="card" style={{marginBottom:20}}>
          <div className="section-title">
            <div className="section-title-icon"><Icon name="chart" size={15} /></div>
            Торговые параметры
          </div>
          <div className="flex flex-col gap-3">
            <div className="input-group">
              <label className="input-label">Размер депозита (₽)</label>
              <input className="input" type="number" value={form.depositSize}
                onChange={e => set('depositSize', e.target.value)}/>
            </div>
            <div className="input-group">
              <label className="input-label">Риск на сделку (%)</label>
              <div className="input-prefix">
                <span className="input-prefix-text">%</span>
                <input className="input" type="number" step="0.1" value={form.maxRiskPerTrade}
                  onChange={e => set('maxRiskPerTrade', e.target.value)}/>
              </div>
            </div>
            <div className="input-group">
              <label className="input-label">Дневной лимит убытка (%)</label>
              <div className="input-prefix">
                <span className="input-prefix-text">%</span>
                <input className="input" type="number" step="0.5" value={form.dailyLossLimit}
                  onChange={e => set('dailyLossLimit', e.target.value)}/>
              </div>
            </div>
            <div className="input-group">
              <label className="input-label">Приоритетный таймфрейм анализа</label>
              <select className="input" value={form.preferredTimeframe} onChange={e => set('preferredTimeframe', e.target.value)}>
                <option value="">Автоматически (по длительности сделки)</option>
                {availableTimeframes(!!form.tinkoffToken).map(tf => (
                  <option key={tf.key} value={tf.key}>{tf.label}</option>
                ))}
              </select>
              <div className="input-hint">
                Технический анализ в Журнале/Радаре/Калькуляторе по умолчанию будет открываться на этом
                таймфрейме. Можно всегда переключить вручную у конкретной сделки — это только стартовый выбор.
              </div>
            </div>
          </div>
        </div>
        </>)}


        {setTab === 'notif' && (<>
        <div className="card" style={{marginBottom:20}}>
          <div className="section-title">
            <div className="section-title-icon"><Icon name="bell" size={15} /></div>
            Решения и сводка
          </div>
          <p className="text-sm text-secondary" style={{marginBottom:12, lineHeight:1.6}}>
            Журнал решений отвечает на вопрос «где мои решения лучше системы, а где хуже»: по каждому
            бумажному сигналу видно, вошли вы или пропустили и чего это стоило. Изменения сохраняются кнопкой «Сохранить» внизу страницы.
          </p>

          <label className="flex items-center gap-2" style={{cursor:'pointer', marginBottom:10}}>
            <input type="checkbox" checked={userProfile?.decisionPrompt !== false}
              onChange={async (e) => {
                try { await updateUserProfile({ decisionPrompt: e.target.checked }); toast.success(e.target.checked ? 'После входа будем спрашивать причину' : 'Вопрос после входа выключен'); }
                catch { toast.error('Ошибка сохранения'); }
              }} />
            <span>После входа в сделку в Калькуляторе спрашивать, почему вошли</span>
          </label>

          <label className="flex items-center gap-2" style={{cursor:'pointer', marginBottom:10}}>
            <input type="checkbox" checked={form.brokerActionSync !== false}
              onChange={(e) => set('brokerActionSync', e.target.checked)} />
            <span>Определять мои входы и выходы по позициям в Т-Банке (только чтение)</span>
          </label>

          <label className="flex items-center gap-2" style={{cursor:'pointer', marginBottom:4}}>
            <input type="checkbox" checked={form.paperDecisionButtons === true}
              onChange={(e) => set('paperDecisionButtons', e.target.checked)} />
            <span>Кнопки «Вошёл / Пропустил» под бумажными сигналами в Telegram</span>
          </label>
          <div className="text-xs text-muted" style={{lineHeight:1.6, marginBottom:12, marginLeft:24}}>
            Включайте после того, как бот в Telegram обновлён (новые кнопки он понимает только в новой версии).
          </div>

          <label className="flex items-center gap-2" style={{cursor:'pointer', marginBottom:8}}>
            <input type="checkbox" checked={form.morningDigest !== false}
              onChange={(e) => set('morningDigest', e.target.checked)} />
            <span>Утренняя сводка в Telegram</span>
          </label>
          {form.morningDigest !== false && (
            <div className="flex items-center gap-2" style={{marginLeft:24, marginBottom:4}}>
              <span className="text-sm text-secondary">присылать с</span>
              <select className="input" style={{width:90}} value={form.digestHour} onChange={(e) => set('digestHour', e.target.value)}>
                {[6,7,8,9,10,11].map((h) => <option key={h} value={String(h)}>{h}:00</option>)}
              </select>
              <span className="text-sm text-secondary">по Москве, один раз в день</span>
            </div>
          )}
        </div>
        </>)}

        {setTab === 'notif' && (<>
        <div className="card" style={{marginBottom:20}}>
          <div className="section-title">
            <div className="section-title-icon"><Icon name="bell" size={15} /></div>
            Фьючерсы: ГО и плечо
          </div>
          <p className="text-sm text-secondary" style={{marginBottom:12, lineHeight:1.6}}>
            Робот раз в час сверяет гарантийное обеспечение (ГО) фьючерсов и пишет в Telegram, если оно изменилось — а вместе с ним изменилось и плечо
            (плечо = стоимость контракта ÷ ГО, показывается без округления). В радаре, в Калькуляторе и на линейке графика ГО и плечо берутся у
            Т-Банка (лонг и шорт отдельно) — для этого нужен токен Т-Инвестиций, сохранённый выше; без него показывается биржевое ГО с подписью
            «биржа», а у брокера оно обычно выше. Сообщения робота в Telegram пока строятся по ГО биржи: ГО Т-Банка робот получает только через
            посредника (секреты RELAY_*).
            Изменения сохраняются кнопкой «Сохранить» внизу страницы.
          </p>
          <label className="flex items-center gap-2" style={{cursor:'pointer', marginBottom:10}}>
            <input type="checkbox" checked={form.marginNotifyRadar !== false}
              onChange={(e) => set('marginNotifyRadar', e.target.checked)} />
            <span>Сообщать, что изменилось ГО (плечо) у фьючерсов из радара и когда контракт сменился на новый</span>
          </label>
          <label className="flex items-center gap-2" style={{cursor:'pointer', marginBottom:10}}>
            <input type="checkbox" checked={form.marginNotifyOpen !== false}
              onChange={(e) => set('marginNotifyOpen', e.target.checked)} />
            <span>Сообщать то же по моим открытым позициям и предупреждать за 5 дней до экспирации контракта</span>
          </label>
          {(form.marginNotifyRadar !== false || form.marginNotifyOpen !== false) && (
            <div className="flex items-center gap-2" style={{marginLeft:24}}>
              <span className="text-sm text-secondary">сообщать, если ГО изменилось не меньше чем на</span>
              <select className="input" style={{width:80}} value={String(form.marginNotifyPct)} onChange={(e) => set('marginNotifyPct', e.target.value)}>
                {['1','2','3','5','10','20'].map((v) => <option key={v} value={v}>{v} %</option>)}
              </select>
            </div>
          )}
        </div>
        </>)}

        {setTab === 'trade' && (<>
        <div className="card" style={{marginBottom:20}}>
          <div className="section-title">
            <div className="section-title-icon"><Icon name="journal" size={15} /></div>
            Журнал сделок
          </div>
          <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'12px 0'}}>
            <div>
              <div style={{fontSize:14,fontWeight:600,color:'var(--text-primary)'}}>Запрашивать детали при сохранении</div>
              <div style={{fontSize:12,color:'var(--text-muted)',marginTop:2}}>Эмоция, стратегия и заметки при нажатии "В журнал"</div>
            </div>
            <button
              onClick={async () => {
                const newVal = !askExtra;
                setAskExtra(newVal);
                try {
                  await updateUserProfile({ askJournalExtra: newVal });
                  toast.success(newVal ? 'Детали будут запрашиваться' : 'Детали не будут запрашиваться');
                } catch { toast.error('Ошибка сохранения'); }
              }}
              style={{
                width:48, height:26, borderRadius:13, border:'none', cursor:'pointer',
                background: askExtra ? 'var(--accent-primary)' : 'var(--bg-surface-3)',
                position:'relative', transition:'background 0.2s', flexShrink:0,
              }}
            >
              <div style={{
                width:20, height:20, borderRadius:'50%', background:'#fff',
                position:'absolute', top:3,
                left: askExtra ? 25 : 3,
                transition:'left 0.2s',
                boxShadow:'0 1px 4px rgba(0,0,0,0.3)',
              }}/>
            </button>
          </div>
        </div>
        </>)}

        {setTab === 'trade' && (<>
        <OnboardingCard trusted={userProfile?.role === 'admin' || TRUSTED_UIDS.includes(user?.uid)} />
        </>)}

        {setTab === 'cockpit' && <CockpitPrefsCard userProfile={userProfile} updateUserProfile={updateUserProfile} />}

        {setTab === 'notif' && canSchedule && (
          <div className="card" style={{marginBottom:20}}>
            <div className="section-title">
              <div className="section-title-icon"><Icon name="file" size={15} /></div>
              Отчёт по расписанию
            </div>
            <p className="text-sm text-secondary" style={{ marginTop: 0 }}>PDF-отчёт за прошедший период — в Telegram или на почту. Раньше настраивался в окне «Выгрузить отчёт» в Анализе.</p>
            <ReportScheduleTab profile={userProfile} updateUserProfile={updateUserProfile} strategyList={getStrategies(userProfile).map((x) => ({ name: x.name || 'Без названия', count: 0 }))} defaultSections={DEFAULT_SECTIONS} />
          </div>
        )}

        <button className="btn btn-primary btn-lg" onClick={save} disabled={saving}>
          {saving ? <><div className="spinner" style={{width:16,height:16}}/> Сохранение...</> : 'Сохранить все настройки'}
        </button>
      </div>
    </div>
  );
}

// Адрес воркера, который отправляет заявки брокеру, — не сам торговый токен (тот живёт
// только на сервере, см. workers/telegram-webhook/README.md), а публичный адрес, куда
// приложение стучится. Показывает живую проверку готовности через fetchOrderConfig,
// чтобы не гадать, настроено ли всё на сервере правильно.
function OrderWorkerCard({ userProfile, updateUserProfile }) {
  const [url, setUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [cfg, setCfg] = useState(null);

  useEffect(() => {
    setUrl(userProfile?.orderWorkerUrl || '');
  }, [userProfile]);

  const check = async () => {
    setChecking(true);
    setCfg(null);
    try {
      const { fetchOrderConfig } = await import('../../services/broker');
      const res = await fetchOrderConfig({ ...userProfile, orderWorkerUrl: url });
      setCfg(res || { enabled: false, reason: 'сервер не ответил' });
    } finally {
      setChecking(false);
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      await updateUserProfile({ orderWorkerUrl: url.trim() });
      toast.success('Адрес сохранён');
    } catch (e) {
      toast.error('Ошибка сохранения: ' + (e.message || 'неизвестная ошибка'));
    }
    setSaving(false);
  };

  return (
    <div className="card" style={{marginBottom:20}}>
      <div className="section-title">
        <div className="section-title-icon"><Icon name="bolt" size={15} /></div>
        Отправка заявок брокеру
      </div>
      <p className="text-sm text-secondary" style={{marginBottom:12}}>
        Кнопка «Купить сразу» в Калькуляторе работает через ваш личный сервер (Cloudflare
        Worker) — сам торговый токен туда не попадает, он остаётся на сервере. Подробная
        инструкция по настройке: <code>workers/telegram-webhook/README.md</code> в проекте.
      </p>
      <div className="input-group">
        <label className="input-label">Адрес воркера</label>
        <input
          className="input" value={url} onChange={(e) => setUrl(e.target.value)}
          placeholder="https://traderpro-telegram-webhook.ваш-аккаунт.workers.dev"
        />
        <div className="input-hint">Тот же адрес, что уже используется для кнопок в Telegram-уведомлениях.</div>
      </div>
      <div className="flex gap-2" style={{marginTop:8, flexWrap:'wrap'}}>
        <button className="btn btn-secondary btn-sm" onClick={save} disabled={saving || !url.trim()}>
          {saving ? 'Сохранение...' : 'Сохранить адрес'}
        </button>
        <button className="btn btn-ghost btn-sm" onClick={check} disabled={checking || !url.trim()}>
          {checking ? 'Проверяю...' : 'Проверить готовность'}
        </button>
      </div>
      {cfg && (
        <div className="text-sm" style={{
          marginTop:12, padding:'10px 14px', borderRadius:'var(--radius-sm)',
          background: cfg.enabled ? 'rgba(16,185,129,0.08)' : 'rgba(245,158,11,0.08)',
          border: `1px solid ${cfg.enabled ? 'rgba(16,185,129,0.3)' : 'rgba(245,158,11,0.3)'}`,
          color: cfg.enabled ? 'var(--green)' : 'var(--gold)',
        }}>
          {cfg.enabled
            ? `Готово к работе. Разрешённые тикеры: ${cfg.whitelist?.join(', ') || '—'}${cfg.maxOrderRub ? `, потолок заявки ${cfg.maxOrderRub.toLocaleString('ru-RU')} ₽` : ''}.`
            : cfg.killSwitch
              ? 'Отправка выключена стоп-краном на сервере (TRADING_DISABLED).'
              : `Сервер отвечает, но отправка ещё не настроена: ${cfg.reason || 'не заданы торговый токен, номер счёта или белый список тикеров'}.`}
        </div>
      )}
    </div>
  );
}

// Тариф Т-Банка — единственный источник ставки комиссии для всего приложения (Калькулятор,
// Журнал, Сопровождение). Раньше в каждом из них была своя копия числа 0.0006 (0.06%),
// которое не совпадало ни с одним реальным тарифом брокера — трейдер получал в приложении
// одну прибыль, а в реальном отчёте брокера другую, и расхождение накапливалось молча.
function TariffCard({ tariffId, onChange, onSave, saving, turnover }) {
  const tariff = TARIFFS[tariffId] || TARIFFS[DEFAULT_TARIFF];
  const ladder = turnover != null ? turnoverStatus(tariffId, turnover) : null;
  const rows = [
    ['stock', 'Акции / облигации / ETF'],
    ['future', 'Фьючерсы'],
    ['currency', 'Валюта'],
  ];
  return (
    <div className="card" style={{marginBottom:20}}>
      <div className="section-title">
        <div className="section-title-icon"><Icon name="capital" size={15} /></div>
        Тариф Т-Банка
      </div>
      <p className="text-sm text-secondary" style={{marginBottom:12}}>
        От тарифа зависит ставка комиссии, которую приложение подставляет по умолчанию в
        Калькуляторе, Журнале и Сопровождении. Число всегда можно поправить руками в
        конкретной сделке — здесь только то, что подставляется по умолчанию.
      </p>
      <div className="input-group">
        <label className="input-label">Мой тариф</label>
        <select className="input" value={tariffId} onChange={(e) => onChange(e.target.value)}>
          {TARIFF_OPTIONS.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
        </select>
        {tariff.monthlyFee > 0 && (
          <div className="input-hint">
            {tariff.monthlyFee} ₽/мес, бесплатно при остатке от {tariff.freeAboveBalance.toLocaleString('ru-RU')} ₽
          </div>
        )}
      </div>
      <div className="table-wrapper" style={{marginTop:8}}>
        <table className="table table-compact">
          <thead><tr><th>Инструмент</th><th style={{textAlign:'right'}}>Комиссия за сторону</th></tr></thead>
          <tbody>
            {rows.map(([type, label]) => {
              const { rate, approx, note } = commissionRateFor(tariffId, type);
              return (
                <tr key={type}>
                  <td>{label}</td>
                  <td style={{textAlign:'right'}}>
                    {(rate * 100).toFixed(3).replace(/0+$/, '').replace(/\.$/, '')}%
                    {approx && <span className="text-xs text-muted" title={note}> ~</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.some(([type]) => commissionRateFor(tariffId, type).approx) && (
        <div className="text-xs text-muted" style={{marginTop:8, lineHeight:1.6}}>
          ~ — ставка для этого тарифа поддержкой не подтверждена, взята ставка «Инвестора» как
          единственная известная. Если знаете точное число — впишите его вручную в конкретной
          сделке, приложение не будет его менять.
        </div>
      )}
      {ladder && (
        <div className="card" style={{ marginTop: 12, background: 'var(--bg-surface-2)', padding: '12px 14px' }}>
          <div className="text-sm" style={{ fontWeight: 600 }}>Фьючерсы сегодня: оборот {turnover.toLocaleString('ru-RU')} ₽</div>
          <div className="text-xs text-secondary" style={{ marginTop: 4, lineHeight: 1.6 }}>
            Ваша ступень — {ladder.ratePct.toFixed(3).replace(/0+$/, '')}% за сторону.{' '}
            {ladder.toNextRub != null
              ? `До следующей ступени (${ladder.nextRatePct.toFixed(3).replace(/0+$/, '')}%) ещё ${ladder.toNextRub.toLocaleString('ru-RU')} ₽ оборота за день.`
              : 'Это самая низкая ставка тарифа.'}
            {' '}Оценка по записям журнала — сделки, не внесённые в него, не учтены.
          </div>
        </div>
      )}
      {tariffId === 'trader' && (
        <div className="text-xs text-muted" style={{marginTop:8, lineHeight:1.6}}>
          Комиссия за фьючерсы на «Трейдере» на самом деле считается по обороту ВСЕГО счёта
          за календарный день (до 5 млн ₽/день — 0,040%, до 10 млн ₽/день — 0,03%, дальше
          ниже) — приложение считает комиссию каждой сделки отдельно и не видит суммарный
          дневной оборот по всем инструментам, поэтому всегда берёт первую ступень. При
          обороте до 5 млн ₽/день это точное число; при бОльшем — реальная комиссия ниже
          показанной, то есть приложение немного завышает расход, а не занижает. Оборот за
          сегодня по журналу показан выше, чтобы видеть свою ступень.
        </div>
      )}
      <button className="btn btn-secondary btn-sm" style={{marginTop:12}} onClick={onSave} disabled={saving}>
        {saving ? 'Сохранение...' : 'Сохранить тариф'}
      </button>
    </div>
  );
}

function SyncAccountPicker({ token, value, onChange }) {
  const [accounts, setAccounts] = useState([]);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    setAccounts([]);
    if (!token) {
      setMessage('Укажите токен с доступом на чтение.');
      return;
    }
    setMessage('Загружаем счета…');
    const timer = setTimeout(async () => {
      try {
        const list = await listSyncAccounts(token);
        if (!active) return;
        setAccounts(list);
        setMessage(list.length ? '' : 'Нет открытых счетов с доступом по этому токену.');
      } catch {
        if (active) setMessage('Не удалось получить счета. Проверьте подключение и доступ токена.');
      }
    }, 500);
    return () => { active = false; clearTimeout(timer); };
  }, [token]);

  return (
    <div className="input-group" style={{marginTop:16}}>
      <label className="input-label" htmlFor="sync-account">Счёт для сверки с Т-Банком</label>
      <select className="input" id="sync-account" value={value}
        disabled={!accounts.length} onChange={e => onChange(e.target.value)}>
        <option value="">{accounts.length === 1 ? 'Автоматически — единственный счёт' : 'Выберите счёт'}</option>
        {value && !accounts.some(a => a.id === value) && <option value={value} disabled>Сохранённый счёт недоступен</option>}
        {accounts.map(a => <option key={a.id} value={a.id}>{a.name || 'Счёт'} ···{a.id.slice(-4)}</option>)}
      </select>
      <div className="input-hint" role="status">{message || 'Для сделок без привязки к счёту. Заявки из приложения сверяются по исходному счёту. Нажмите «Сохранить все настройки».'}</div>
    </div>
  );
}
