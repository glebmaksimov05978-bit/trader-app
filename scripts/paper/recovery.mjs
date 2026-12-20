// Manual only. No broker, no outgoing messages. Run in the workflow concurrency group.
import admin from 'firebase-admin';
import { createHash } from 'node:crypto';
import { checkItem, initFirebase, roll, strategiesFor, timeframeFor, fetchDailyCandles, TIMEFRAMES, shouldWatchNow, loadSpecs } from './runPaperTrades.mjs';
import { verifySeries, time, DAY, settlement, occupied, savePlan } from './replayCore.mjs';

const start = Date.parse('2026-11-23T18:45:00Z');
const end = Date.parse('2026-12-20T20:59:59Z');
const version = 'iss-20261123-20261220';
const ids = (process.env.ALERT_UIDS || '').split(',').map(s=>s.trim()).filter(Boolean);
if (ids.length !== 1) throw Error('owner');
const uid = ids[0];
const db = initFirebase();
const profileDoc = await db.collection('users').doc(uid).get();
const profile = profileDoc.data();
const collect = async name => (await db.collection(name).where('uid','==',uid).get()).docs;
const paper = await collect('paperTrades');
const radar = await collect('radarItems');
const trades = paper.map(d=>d.data());
const open = paper.filter(d=>['open','partial'].includes(d.data().status));
const stats = {open:open.length,radar:radar.length,closed:0,partial:0,unchanged:0,added:0,addedClosed:0,checked:0,errors:0,unsupported:0};
const changes = [];
const savedMargin = (await db.collection('futuresMargin').doc(uid).get()).data() || {};
const records = Object.values(savedMargin.items || {});
console.log('RECOVERY',JSON.stringify({snapshotAgeDays:Math.floor((end-time(savedMargin.at))/DAY),
  stored:records.length, viaBroker:records.filter(r=>r.src==='tbank').length,
  previous:records.filter(r=>r.prevBuy!=null).length, historical:records.filter(r=>r.history).length,
  priorEntries:trades.filter(r=>r.instrumentType==='future'&&r.marginSource==='tbank').length}));
const cache = new Map();
const memo = (key,fn) => { if (!cache.has(key)) cache.set(key,fn()); return cache.get(key); };
const fetchSeries = (ticker,type,tf) => memo([ticker,type,tf].join(':'), async ()=>{
  if (!TIMEFRAMES[tf] || TIMEFRAMES[tf].requiresToken) throw Error('unsupported');
  const earliest = Math.min(start,...open.map(d=>time(d.data().openedAt)));
  const lookbackDays = Math.ceil((end-earliest)/DAY)+TIMEFRAMES[tf].lookbackDays;
  const rows = await fetchDailyCandles({ticker,instrumentType:type,timeframe:tf,toDate:new Date(end),lookbackDays});
  const result = rows.filter(r=>time(r.date)<=end);
  verifySeries(result);
  return result;
});
const expiry = (ticker,type) => type!=='future' ? null : memo('expiry:'+ticker,async()=>{
  for (let n=0;n<3;n++) {
    try {
      const res = await fetch('https://iss.moex.com/iss/securities/'+encodeURIComponent(ticker)+'.json?iss.meta=off');
      const table = (await res.json()).description;
      const field = name=>table.data.find(r=>r[table.columns.indexOf('name')]===name)?.[table.columns.indexOf('value')];
      const date = Date.parse(field('LSTTRADE')+'T23:59:59+03:00');
      if (Number.isFinite(date) && field('SECID')?.toUpperCase()===ticker.toUpperCase()) return date;
    } catch { /* retry */ }
  }
  throw Error('expiry');
});
const resolveTrade = async trade => {
  const type = trade.instrumentType || 'stock';
  const rows = await fetchSeries(trade.ticker,type,trade.entryTimeframe || 'D1');
  return settlement(trade,profile,rows,await expiry(trade.ticker,type),end);
};
const fail = e => {
  const code = ['expiry','strategy','entry','balance','series','unsupported','specs','session','config'].includes(e.message) ? e.message : 'other';
  stats[code]=(stats[code]||0)+1;
  stats.errors++;
};
const queue = [...open.map(d=>[d.data().ticker,d.data().instrumentType||'stock',d.data().entryTimeframe||'D1']),
 ...radar.flatMap(d=>strategiesFor(d.data(),profile).list.map(s=>[d.data().ticker,d.data().instrumentType||'stock',timeframeFor(s,d.data(),profile)]))]
 .filter(([t,type])=>type!=='future'||!roll.isFuturesRoot(t));
await Promise.all(Array.from({length:3},async()=>{
  while(queue.length) {
    try { await fetchSeries(...queue.shift()); } catch { /* counted below */ }
  }
}));
for (const original of open) {
  try {
    const patch = await resolveTrade(original.data());
    if (patch.status) {
      changes.push({original,patch});
      Object.assign(trades[paper.indexOf(original)],patch);
      stats[patch.status]++;
    } else stats.unchanged++;
  } catch (e) { stats.oldErrors=(stats.oldErrors||0)+1; fail(e); }
}

let journal;
const latestTrades = async at => {
  if (!journal) journal=(await collect('trades')).map(d=>d.data());
  return journal.filter(t=>time(t.closedAt||t.closeDate)<at);
};
const baseSpecsAt = (ticker,type,at) => memo('spec:'+ticker+':'+at,async()=>{
  const past = paper.map(d=>d.data()).filter(t=>t.ticker===ticker && time(t.openedAt)<=at && t.lot>0)
    .sort((a,b)=>time(b.openedAt)-time(a.openedAt))[0];
  if (past && (type!=='future' || (past.minStep>0 && past.minStepAmount>0 && past.marginPerContract>0))) {
    return { lot:past.lot, minStep:past.minStep||1, minStepAmount:past.minStepAmount||0,
      initialMargin:past.marginPerContract||0, marginSource:past.marginSource||'none', approx:type==='future' };
  }
  let specs = await memo('card:'+ticker,()=>loadSpecs(ticker,type,false));
  if (type==='future' && specs.approx && await expiry(ticker,type) <= end) {
    // The old series is no longer listed. Resolve a matching series by ASSETCODE
    // using the same fallback as futuresSpecs. Never represent this as observed historical margin.
    const candidates = await memo('cards',async()=>{
      const res = await fetch('https://iss.moex.com/iss/engines/futures/markets/forts/securities.json?iss.meta=off&iss.only=securities&securities.columns=SECID,ASSETCODE,LASTTRADEDATE,MINSTEP,STEPPRICE,INITIALMARGIN');
      return (await res.json()).securities.data;
    });
    const asset=await memo('asset:'+ticker,async()=>{
      const res=await fetch('https://iss.moex.com/iss/securities/'+encodeURIComponent(ticker)+'.json?iss.meta=off');
      return (await res.json()).description.data.find(r=>r[0]==='ASSETCODE')?.[2];
    });
    const row=candidates.filter(r=>asset && r[1]===asset && r[3]>0 && r[4]>0 && r[5]>0 && r[0].slice(0,-2)===ticker.slice(0,-2))
      .sort((a,b)=>a[2].localeCompare(b[2]))[0];
    if (row) return {lot:1,minStep:row[3],minStepAmount:row[4],initialMargin:row[5],marginSource:'replay_estimate', approx:true};
  }
  if (specs.approx || (type==='future' && !specs.initialMargin)) {stats[type==='future'?'futureNoSpec':'stockNoSpec']=(stats[type==='future'?'futureNoSpec':'stockNoSpec']||0)+1;throw Error('specs');}
  return { ...specs, approx:type==='future' };
});
const specsAt = async (ticker,type,at) => {
  const base = await baseSpecsAt(ticker,type,at);
  if (type !== 'future') return base;
  const entry = Object.entries(savedMargin.items || {}).find(([k])=>k.toUpperCase()===ticker.toUpperCase())?.[1];
  if (entry?.src==='tbank' && entry.buy>0 && entry.sell>0 && time(savedMargin.at)<=at) {
    return {...base, initialMarginBuy:entry.buy, initialMarginSell:entry.sell,
      marginSource:'tbank_last_known', approx:true, asOf:savedMargin.at};
  }
  return {...base, marginSource:base.marginSource==='replay_estimate'?'replay_estimate':'estimated_same_contract', approx:true};
};
const events=[];
for (const doc of radar) {
  const item = {...doc.data(), id:doc.id};
  const type=item.instrumentType||'stock';
  const {list,multi}=strategiesFor(item,profile);
  for (const strategy of list) {
    try {
      const tf=timeframeFor(strategy,item,profile);
      if (!['D1','H1','M10'].includes(tf)) throw Error('unsupported');
      const minDays=Number(profile.alertPrefs?.futuresMinDaysToExpiry)||roll.DEFAULT_MIN_DAYS_TO_EXPIRY;
      const root=type==='future' && roll.FUTURES_ROOTS[item.ticker.toUpperCase()];
      const options=[];
      if (root) {
        const months=root.cycle==='monthly'?[[2026,12],[2027,1],[2027,2]]:[[2026,12],[2027,3]];
        for (const [year,month] of months) {
          const secid=roll.contractCode(root.prefix,year,month);
          options.push({secid,expiry:new Date(await expiry(secid,type)),year,month});
        }
      } else {
        const exp=await expiry(item.ticker,type);
        options.push({secid:item.ticker,expiry:exp?new Date(exp):null});
      }
      for (const contract of options) {
        if (contract.expiry && +contract.expiry < start) continue;
        const ticker=contract.secid;
        const rows=await fetchSeries(ticker,type,tf);
        for (const [index,bar] of rows.entries()) {
          const at=time(bar.date);
          if (at<start || at>end || at<time(item.createdAt)) continue;
          const begin=tf==='D1'?Math.floor((at+10800000)/DAY)*DAY-10800000+420*60000:at;
          const session = Array.from({length:tf==='D1'?68:tf==='H1'?4:1},(_,i)=>new Date(begin+i*15*60000))
            .find(t=>shouldWatchNow(type,profile.alertPrefs,t));
          if (!session) continue;
          if (type==='future' && roll.pickContracts(options,session,minDays).tradable?.secid!==ticker) continue;
          events.push({at,tf,rows,index,contract,item,strategy,multi,root,type,ticker});
        }
      }
    } catch (e) { stats.feedErrors=(stats.feedErrors||0)+1; fail(e); }
  }
}
stats.events=events.length;
events.sort((a,b)=>a.at-b.at);
for (const {at,tf,rows,index,contract,item,strategy,multi,root,type,ticker} of events) {
  try {
    const key={ticker,entryStrategyId:strategy.id};
    if (occupied(trades,key,multi,at)) continue;
    const floor=at-TIMEFRAMES[tf].lookbackDays*DAY;
    let candles=rows.slice(0,index+1).filter(r=>time(r.date)>=floor);
    if (root) {
      const older=[];
      for (const prev of roll.previousCodes(root,contract.year,contract.month,root.cycle==='monthly'?6:4).reverse()) {
        const past=await fetchSeries(prev.code,type,tf);
        older.push({candles:past.filter(r=>time(r.date)>=floor && time(r.date)<at)});
      }
      candles=roll.stitchContracts([...older,{candles}]);
    }
    const result=await checkItem({uid,profile,item,strategy,multi,openTickers:new Set(),getAllTrades:()=>latestTrades(at),
      replay:{candles,guard:{ok:true,ticker,rootTicker:root?item.ticker:null},specs:()=>specsAt(ticker,type,at)}});
    stats.checked++;
    if (!result.opened) continue;
    const next=result.opened;
    const patch={...next,...await resolveTrade(next), reconstructionBasis:'historical_bars_current_profile', sizingApprox:next.instrumentType==='future'||next.sizingApprox};
    if (next.instrumentType==='future') {
      stats.futureEntries=(stats.futureEntries||0)+1;
      const specs = await specsAt(ticker,type,at);
      if (specs.asOf) {
        stats.matched=(stats.matched||0)+1;
        patch.marginSnapshot={at:specs.asOf,source:'tbank_last_known',buy:specs.initialMarginBuy,sell:specs.initialMarginSell};
      }
      const volumeAt = async margin => (await checkItem({uid,profile,item,strategy,multi,openTickers:new Set(),getAllTrades:()=>latestTrades(at),
         replay:{candles,guard:{ok:true,ticker,rootTicker:root?item.ticker:null},specs:async()=>({...specs,initialMargin:margin,initialMarginBuy:margin,initialMarginSell:margin})}})).opened?.volume;
      if (await volumeAt(1) === next.volume && await volumeAt(next.marginPerContract*2) === next.volume) stats.stable=(stats.stable||0)+1;
    }
    if (next.marginSource==='replay_estimate') stats.rolledEstimates=(stats.rolledEstimates||0)+1;
    if (trades.some(t=>t.ticker===ticker && (!multi || t.entryStrategyId===strategy.id) &&
      time(t.openedAt)>at && time(t.openedAt)<=time(patch.closedAt||end))) throw Error('balance');
    changes.push({patch});
    trades.push(patch);
    stats.added++;
    if (patch.status==='closed') stats.addedClosed++;
  } catch (e) { fail(e); }
}
stats.oldPartial=changes.filter(c=>c.original && c.patch.status==='partial').length;
stats.closedBefore=paper.filter(d=>d.data().status==='closed').length;
stats.planned=changes.length;
const summary = changes.map(({original,patch})=>[original?.id||null,patch]);
const digest = createHash('sha256').update(JSON.stringify(summary)).digest('hex');
stats.saved=0;
if (process.env.APPROVED_PLAN) {
  if (stats.errors || digest!==process.env.APPROVED_PLAN) {
    console.log('RECOVERY',JSON.stringify({...stats,digest,changed:1}));
    throw Error('different or incomplete plan');
  }
  for (const {original,patch} of changes) {
    const t={...original?.data(),...patch};
    if (!(Number(t.entryPrice)>0 && Number(t.volume)>0 && Number(t.remainingVolume)>=0)
        || !['open','closed','partial'].includes(t.status)
        || !Number.isFinite(time(t.openedAt)) || time(t.openedAt)>end
        || (!original && time(t.openedAt)<start) || (original && !['open','partial'].includes(original.data().status))) throw Error('bounds');
    const before=original?.data().legs || [];
    if (!before.every((leg,i)=>JSON.stringify(leg)===JSON.stringify(t.legs[i]))) throw Error('history');
    if ((t.legs||[]).filter(l=>l.type==='close').reduce((n,l)=>n+Number(l.quantity),0)+Number(t.remainingVolume)!==Number(t.volume)) throw Error('volume');
  }
  await savePlan(db,uid,changes,version,[profileDoc,...radar,...paper],admin.firestore.FieldValue.serverTimestamp());
  stats.saved=changes.length;
  const after = await collect('paperTrades');
  stats.openAfter=after.filter(d=>['open','partial'].includes(d.data().status)).length;
  stats.closedAfter=after.filter(d=>d.data().status==='closed').length;
  stats.backup=(await db.collection('users').doc(uid).collection('paperRecovery').doc(version).collection('records').get()).size;
  stats.verified=after.filter(d=>d.data().recoveryId===version).length;
  stats.unchangedClosed=paper.filter(d=>d.data().status==='closed' && after.some(t=>t.id===d.id && t.updateTime.isEqual(d.updateTime))).length;
  if (stats.unchangedClosed!==stats.closedBefore || stats.backup!==stats.saved || stats.verified!==stats.saved) throw Error('verify');
}
console.log('RECOVERY',JSON.stringify({...stats,digest}));
if (stats.errors) process.exitCode=1;
