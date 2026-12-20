import test from 'node:test';
import assert from 'node:assert/strict';
import { settlement, occupied, verifySeries, savePlan, DAY } from './replayCore.mjs';
import { paperId } from '../lib/paperId.mjs';
import { legacyOwner, personalFeed, paperAccounts, assertFresh } from '../lib/robotAccounts.mjs';
import { fetchDailyCandles } from './runPaperTrades.mjs';

const rows=[100,105,110].map((v,i)=>({date:new Date(1700000000000+DAY*i),open:v,low:v-1,high:v+1,close:v}));
const trade={uid:'a',ticker:'TEST',direction:'long',entryTimeframe:'D1',entryStrategyId:'s',volume:5,lot:1,remainingVolume:5,
  status:'open',entryPrice:100,takeProfit:105,instrumentType:'stock',commissionRate:0,openedAt:rows[0].date.toISOString()};
const profile={strategies:[{id:'s',exitRules:{}}]};
test('Earlier target has priority over expiry; reruns cannot reopen the same bar',()=>{
  const result=settlement(trade,profile,rows,+rows[2].date,+rows[2].date);
  assert.equal(result.status,'closed');
  assert.equal(result.closedAt,rows[1].date.toISOString());
  assert.equal(result.legs.length,1);
  assert.equal(result.legs[0].quantity,5);
  const closed={...trade,...result};
  assert.ok(occupied([closed],trade,true,+rows[1].date));
  assert.ok(!occupied([closed],trade,true,+rows[2].date));
  assert.deepEqual(settlement(closed,profile,rows,null,+rows[2].date),{});
  assert.equal(paperId('a',trade),paperId('a',closed));
  assert.notEqual(paperId('a',trade),paperId('b',trade));
});
test('Missing candles, duplicate bars, stale data and missing strategy block settlement',()=>{
  assert.throws(()=>settlement(trade,profile,rows.slice(1),null,+rows[2].date));
  assert.throws(()=>settlement(trade,{},rows,null,+rows[2].date));
  assert.throws(()=>verifySeries([...rows,rows[2]]));
  assert.throws(()=>assertFresh(rows,15,+rows[2].date+DAY));
});
test('No fallback from minutes to daily candles', async()=>{
  for (const timeframe of ['M5','M15','invalid']) await assert.rejects(fetchDailyCandles({ticker:'TEST',timeframe,toDate:new Date()}),/токен|таймфрейм/);
  assert.equal(personalFeed({tinkoffToken:'example'},'M15'),'example');
  assert.equal(personalFeed({},'M15'),undefined);
});
test('Opt-in neither inherits chat routing nor duplicates the legacy account', async()=>{
  const db={collection:()=>({where:()=>({get:async()=>({docs:[{id:'a'},{id:'b'}]})})})};
  assert.equal(legacyOwner({ALERT_UIDS:'a,b'}),null);
  assert.deepEqual(await paperAccounts(db,{ALERT_UIDS:'a'}),['a','b']);
});
test('Backup and paper update share a transaction and reject changed snapshots', async()=>{
  const ref={collection:()=>ref,doc:()=>ref};
  let changed=false, ops=[];
  const tx={get:async r=>r===ref?{exists:false}:{updateTime:{isEqual:()=>!changed}},create:()=>ops.push('create'), update:()=>ops.push('update')};
  const db={...ref,runTransaction:cb=>cb(tx)};
  const original={id:'a',ref:{},data:()=>trade};
  const save=()=>savePlan(db,'a',[{original,patch:{status:'closed'}}],'v',[original],0);
  await save();
  assert.deepEqual(ops,['create','create','update']);
  changed=true;ops=[];
  await assert.rejects(save(),/changed/);
  assert.deepEqual(ops,[]);
});
