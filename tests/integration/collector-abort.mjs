// Run with: node tests/integration/collector-abort.mjs (Docker required).
// Uses real k6 abort and metrics but fake HTTP; no remote requests or reader data.
import {collectorSource} from '../helpers/collector-source.mjs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const fixture=`
import execution from 'k6/execution';
import {check} from 'k6';
import {Counter,Trend,Rate} from 'k6/metrics';
import {createCollectionObserver} from '/app/scripts/logging-load/collection-observability.mjs';
import {ackState} from '/app/scripts/logging-load/model.mjs';
const origin=v=>v,open=()=> '{}',dataset=()=>({groups:[]}),sleep=()=>{};
const retry={status:503,headers:{},json:()=>({})};
const http={request(){
 if(__ENV.CASE==='source')return {status:200,headers:{},json:()=>({results:[{event_id:'fixture-event',status:'accepted'}]})};
 if(__ENV.CASE==='session')return {status:403,headers:{},json:()=>({error:'SESSION_REQUIRED'})};
 return retry;
}};
${collectorSource()}
export const options={vus:1,iterations:1};
export default function(){
 observer.initialize();
 state={pending:{event:{event_id:'fixture-event',event_type:'exposure'}},reader_id:'fixture'};
 try{deliver(0,{},{});}catch(error){if(__ENV.CASE==='retry'&&error.message==='VISIT_DEFERRED')return;throw error;}
 throw new Error('EXPECTED_ABORT_MISSING');
}
export function handleSummary({metrics:m}){
 const attempts=__ENV.CASE==='retry'?6:1;
 const valid=m.events_unconfirmed.values.count===1&&m.event_delivery_attempts.values.count===attempts;
 return {stdout:(valid?'ABORT_METRICS_OK':'ABORT_METRICS_FAILED')+'\\n'};
}
`;
// Override collector exports only in this offline harness, while retaining real deliver/ensure/session.
const input=fixture.replace('const options={noCookiesReset:', 'const unusedOptions={noCookiesReset:')
 .replace('function handleSummary(data)', 'function unusedSummary(data)');
const scripts=fileURLToPath(new URL('../../scripts/logging-load/',import.meta.url));
for(const scenario of ['source','session','retry']){
 const result=spawnSync('docker',['run','--rm','-i','--network','none','--read-only','--tmpfs','/tmp',
  '-e','K6_NO_USAGE_REPORT=true','-e',`CASE=${scenario}`,'-e','BASE_URL=https://fixture.invalid',
  '-e','COLLECT_STATE_URL=http://127.0.0.1:4000','-e','COLLECT_STATE_TOKEN=fixture','-e','COLLECT_SIMULATOR_TOKEN=fixture',
  '--mount',`type=bind,source=${scripts},target=/app/scripts/logging-load,readonly`,
  '--entrypoint','k6','news-behavior-collector:local','run','--quiet','-'],{input,encoding:'utf8',timeout:30000});
 assert.ifError(result.error);
 assert.equal(result.status,scenario==='retry'?0:108,result.stderr);
 assert.match(result.stdout,/ABORT_METRICS_OK/,result.stdout+result.stderr);
 console.log(`${scenario}: real k6 ${scenario==='retry'?'deferred':'aborted'} and recorded one unconfirmed event`);
}
