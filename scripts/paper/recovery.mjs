import admin from 'firebase-admin';
import fs from 'node:fs';
const ids = (process.env.ALERT_UIDS || '').split(',').map(s=>s.trim()).filter(Boolean);
if(ids.length !== 1) throw Error('Требуется единственный владелец');
const uid = ids[0];
admin.initializeApp({credential:admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))});
const db=admin.firestore();
const get = async name => (await db.collection(name).where('uid','==',uid).get()).docs.map(d=>d.data());
const profile=(await db.collection('users').doc(uid).get()).data();
const radar=await get('radarItems'), paper=await get('paperTrades');
const open=paper.filter(t=>['open','partial'].includes(t.status));
const tally=(list,fn)=>list.reduce((o,row)=>{ const k=fn(row);o[k]=(o[k]||0)+1; return o; },{});
const kind=v=>['stock','future','currency'].includes(v)?v:'other';
const tf=v=>['M5','M10','M15','H1','D1'].includes(v)?v:'other';
const since=Date.parse('2026-11-23T18:45:00Z');
const stats={open:tally(open,t=>kind(t.instrumentType)+':'+tf(t.entryTimeframe)),partial:open.filter(t=>t.status==='partial').length,
oldestDays:Math.round((Date.now()-Math.min(...open.map(t=>Date.parse(t.openedAt))))/86400000),
newEntries:paper.filter(t=>Date.parse(t.openedAt)>=since).length,exits:paper.filter(t=>Date.parse(t.closedAt)>=since).length,
radar:tally(radar,t=>kind(t.instrumentType)),added:radar.filter(t=>t.createdAt?.toMillis?.()>=since).length,
periods:tally(radar,t=>tf(profile.strategies?.find(s=>s.id===(t.strategyId||profile.activeStrategyId))?.timeframe||t.timeframe||profile.preferredTimeframe||'D1'))};
console.log('RECOVERY',JSON.stringify(stats));
fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, JSON.stringify(stats));
