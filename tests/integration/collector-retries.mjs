// Real k6 VUs with offline fault injection; no API credentials or server requests.
import {collectorSource} from '../helpers/collector-source.mjs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const source=`
import execution from 'k6/execution';
import {check} from 'k6';
import {Counter,Trend,Rate} from 'k6/metrics';
import {createCollectionObserver} from '/app/scripts/logging-load/collection-observability.mjs';
import {validFeed,ackState} from '/app/scripts/logging-load/model.mjs';
const origin=v=>v,open=()=> '{}',sleep=()=>{},nextVisitAt=t=>t+10000,isNemotron=()=>false;
const dataset=()=>({groups:[{reader:{reader_key:'fixture',origin_persona_id:'fixture'},sessions:[{clicks:[]}]}]});
const interestCategories=()=>['sports'],interestClicks=()=>({eligible:1,selected:[],requested:0,shortfall:0}),viewedArticles=()=>[];
const id=()=> '00000000-0000-7000-8000-00000000000'+execution.vu.idInTest;
const response=(status,body={})=>({status,headers:{},json:()=>body});
let tries=0;
const http={
 request(method,url){
  if(url.endsWith('/anonymous'))return response(200,{reader_id:id()});
  if(url.endsWith('/session'))return response(200,{reader_id:id()});
  tries++;
  const enabled=execution.vu.idInTest===2||(__ENV.CASE==='sixth'&&tries===6);
  return response(200,{reader_id:id(),collection_enabled:enabled,collection_retryable:!enabled,request_id:'request-'+tries,served_at:new Date().toISOString(),items:[{article_id:'a',impression_id:'impression-'+tries,position:1}]});
 },
 get(){return response(200,{revision:0,reader_id:id(),cookies:{news_reader:'stable'},next_at:0,queue:null,pending:null,visits:0,clicks:0,seen:{},liked:[]});},
 post(url,body){return response(200,{revision:JSON.parse(body).revision+1});},
 cookieJar(){return {set(){},cookiesForURL:()=>({news_reader:['stable']})};}
};
${collectorSource()}
export const options={scenarios:{readers:{executor:'per-vu-iterations',vus:2,iterations:1,maxDuration:'10s'}},thresholds:{checks:['rate==1']}};
export default function(){observer.initialize();iteration({run_id:'fixture'});}
export function handleSummary({metrics:m}){
 const completed=m.completed_visits?.values.count??0,deferred=m.visits_deferred?.values.count??0;
 const valid=completed===(__ENV.CASE==='sixth'?2:1)&&deferred===(__ENV.CASE==='sixth'?0:1)&&m.remote_requests.values.count===11;
 return {stdout:(valid?'RETRY_ISOLATION_OK':'RETRY_ISOLATION_FAILED')+'\\n'};
}
`;
const input=source.replace('const options={noCookiesReset:', 'const unusedOptions={noCookiesReset:').replace('function handleSummary(data)', 'function unusedSummary(data)');
const scripts=fileURLToPath(new URL('../../scripts/logging-load/',import.meta.url));
for(const scenario of ['sixth','exhausted']){
 const result=spawnSync('docker',['run','--rm','-i','--network','none','--read-only','--tmpfs','/tmp','-e','K6_NO_USAGE_REPORT=true','-e',`CASE=${scenario}`,
  '-e','BASE_URL=https://fixture.invalid','-e','VUS=2','-e','DURATION_SECONDS=1','-e','COLLECT_MIN_INTERVAL_SECONDS=10','-e','COLLECT_MAX_INTERVAL_SECONDS=10',
  '-e','COLLECT_STATE_URL=http://127.0.0.1:4000','-e','COLLECT_STATE_TOKEN=fixture','-e','LIKE_EVERY=0','-e','RECOMMEND_EVERY=0',
  '--mount',`type=bind,source=${scripts},target=/app/scripts/logging-load,readonly`,'--entrypoint','k6','news-behavior-collector:local','run','--quiet','-'],{input,encoding:'utf8',timeout:30000});
 assert.ifError(result.error);assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/RETRY_ISOLATION_OK/,result.stdout+result.stderr);
 console.log(`${scenario}: real k6 six-attempt policy and independent reader progress verified`);
}
