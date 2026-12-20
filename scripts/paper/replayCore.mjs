// Replays only whole observable bars. No extrapolation across missing instruments.
import { planPaperUpdate, planExpiryClose, commissionRateFor, DEFAULT_TARIFF, strategyForTrade } from './managePaperTrades.mjs';
import { paperId } from '../lib/paperId.mjs';

export const DAY = 86400000;
export const time = v => v?.toMillis?.() ?? +new Date(v);
export function verifySeries(rows) {
  if (!rows.length || rows.some((r,i) => ![time(r.date),r.open,r.high,r.low,r.close].every(Number.isFinite)
    || Math.min(r.open,r.close) < r.low || Math.max(r.open,r.close) > r.high
    || (i && time(r.date) <= time(rows[i-1].date)))) throw Error('series');
}
export function settlement(trade, profile, rows, expiration, end) {
  verifySeries(rows);
  const strategy = strategyForTrade(trade, profile);
  if (!strategy) throw Error('strategy');
  const entryIndex = rows.findIndex(r=>time(r.date) === time(trade.openedAt));
  if (entryIndex < 0 || !(trade.volume > 0)) throw Error('entry');
  const commRate = trade.commissionRate ?? commissionRateFor(profile.brokerTariff || DEFAULT_TARIFF, trade.instrumentType || 'stock').rate;
  let { patch } = planPaperUpdate({ trade, rules: strategy.exitRules || {}, candles: rows, entryIndex, commRate });
  const lastBar = rows.at(-1);
  if (patch?.status !== 'closed' && expiration && expiration <= end) {
    if (expiration - time(lastBar.date) > DAY || time(lastBar.date) > expiration) throw Error('expiry');
    const exp = planExpiryClose({trade:{...trade, ...patch}, lastBar, commRate});
    if (!exp.patch) throw Error('expiry');
    patch = { ...patch, ...exp.patch };
  }
  if (!patch) return {};
  const filled = patch.legs.filter(l=>l.type==='close').reduce((n,l)=>n+Number(l.quantity),0);
  if (filled + patch.remainingVolume !== Number(trade.volume) || !Number.isFinite(patch.pnl)
    || !Number.isFinite(patch.commission) || (patch.status === 'closed' && (time(patch.closedAt)<time(trade.openedAt)
    || time(patch.closedAt)>end))) throw Error('balance');
  return patch;
}

export function occupied(trades, key, multi, at) {
  return trades.some(t => t.ticker.toUpperCase() === key.ticker.toUpperCase()
    && (!multi || t.entryStrategyId === key.entryStrategyId)
    && time(t.openedAt) <= at && (t.status !== 'closed' || !(time(t.closedAt || t.closeDate) < at)));
}

export async function savePlan(db, uid, changes, version, snapshot, stamp) {
  if (!changes.length) return;
  if (changes.length > 230) throw Error('limit');
  const archive = db.collection('users').doc(uid).collection('paperRecovery').doc(version);
  await db.runTransaction(async tx => {
    if ((await tx.get(archive)).exists) throw Error('already applied');
    for (const original of snapshot) {
      const current = await tx.get(original.ref);
      if (!current.updateTime?.isEqual(original.updateTime)) throw Error('changed');
    }
    tx.create(archive, { uid, at:stamp, count:changes.length });
    for (const {original, patch} of changes) {
      const id = original?.id || paperId(uid, patch);
      const ref = db.collection('paperTrades').doc(id);
      if (original && (original.data().uid !== uid || !['partial','open'].includes(original.data().status))) throw Error('owner');
      tx.create(archive.collection('records').doc(id), { before:original?.data() || null, applied:patch });
      if (original) tx.update(ref, {...patch, updatedAt:stamp, recoveryId:version}, {lastUpdateTime:original.updateTime});
      else tx.create(ref, {...patch, uid, paper:true, createdAt:stamp, updatedAt:stamp, recoveryId:version, reconstructed:true});
    }
  });
}
