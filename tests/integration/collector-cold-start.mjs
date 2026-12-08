// Offline real-k6 regression: production retry logic, no network or credentials.
import {collectorSource} from '../helpers/collector-source.mjs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const input=`
import {check} from 'k6';
import execution from 'k6/execution';
import {Counter,Trend,Rate} from 'k6/metrics';
import {createCollectionObserver} from '/app/scripts/logging-load/collection-observability.mjs';
import {validFeed} from '/app/scripts/logging-load/model.mjs';
const origin=v=>v,open=()=> '{}',dataset=()=>({groups:[]}),sleep=()=>{};
let calls=0;
const http={request(){calls++;return {status:200,json:()=>({collection_enabled:calls>1,collection_retryable:calls===1,reader_id:'fixture',request_id:'request',served_at:'2026-12-08T00:00:00Z',items:[{article_id:'article',impression_id:'impression-'+calls,position:1}]})};}};
${collectorSource().replace('const options={noCookiesReset:', 'const unusedOptions={noCookiesReset:').replace('function handleSummary(data)', 'function unusedSummary(data)')}
export const options={vus:1,iterations:1};
export default function(){
 observer.initialize();
 const response=coldStartRequest('POST','/api/v1/news/feed','{}','news/feed','fixture');
 ensure(calls===2&&response.json().items[0].impression_id==='impression-2','cold_start_recovered');
 console.log('COLD_START_RECOVERY_OK');
}
`;
const scripts=fileURLToPath(new URL('../../scripts/logging-load/',import.meta.url));
const result=spawnSync('docker',['run','--rm','-i','--network','none','--read-only','--tmpfs','/tmp',
 '-e','K6_NO_USAGE_REPORT=true','-e','BASE_URL=https://fixture.invalid',
 '-e','COLLECT_STATE_URL=http://127.0.0.1:4000','-e','COLLECT_STATE_TOKEN=fixture',
 '--mount',`type=bind,source=${scripts},target=/app/scripts/logging-load,readonly`,
 '--entrypoint','k6','news-behavior-collector:local','run','--quiet','-'],{input,encoding:'utf8',timeout:30000});
assert.ifError(result.error);assert.equal(result.status,0,result.stdout+result.stderr);
assert.match(result.stderr+result.stdout,/COLD_START_RECOVERY_OK/);
console.log('real k6: timed-out feed discarded, fresh acknowledged feed returned');
