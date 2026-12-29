import assert from 'node:assert/strict';
import {inspectMarket} from './moexHealth.mjs';
const now = Date.parse('2026-12-18T12:00:00Z');
const fake = (status, data) => async () => ({status,ok:status===200,json:async()=>data});
const pass = {candles:{columns:['begin','close'],data:[['2026-12-18 10:00:00',100]]},securities:{columns:['SECID'],data:[['TEST']]}};
for(const [request, expected] of [
  [fake(200,pass),undefined],
  [fake(200,{}),'MISSING_SERIES'],
  [fake(503,{}),'HTTP_503'],
  [fake(200,{...pass,candles:{columns:['begin','close'],data:[['2026-10-10',200]]}}),'CHECK_TRADING_CALENDAR'],
  [async()=>{throw Object.assign(new Error('test'),{cause:{code:'SELF_SIGNED_CERT_IN_CHAIN'}})},'SELF_SIGNED_CERT_IN_CHAIN'],
  [async()=>{throw Object.assign(new Error('test'),{cause:{code:'UND_ERR_CONNECT_TIMEOUT'}})},'UND_ERR_CONNECT_TIMEOUT']
]) {
  const report=await inspectMarket({request,now});
  assert.equal(report.ok,expected===undefined);
  assert.equal(report.results.length,3);
  assert.equal(report.results[0].error,expected);
}
console.log('6 scenarios passed');