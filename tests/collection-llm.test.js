import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {openCollectionState} from '../scripts/logging-load/collection-state.mjs';
import {readerSleepProfile,nextAwakeAt} from '../scripts/logging-load/collection-schedule.mjs';
import {createCollectionLlm} from '../scripts/logging-load/collection-llm.mjs';
import {runInNewContext} from 'node:vm';
import {collectorSource} from './helpers/collector-source.mjs';
import {createCollectionObserver} from '../scripts/logging-load/collection-observability.mjs';

test('individual sleep spans midnight in KST, wakes exactly once and is deterministic',()=>{
 const profiles=Array.from({length:100},(_,i)=>readerSleepProfile('reader-'+i));
 assert.ok(new Set(profiles.map(p=>JSON.stringify(p))).size>90);
 assert.deepEqual(profiles[3],readerSleepProfile('reader-3'));
 const p={version:1,bedtime_minute:1410,duration_minutes:480};
 const bed=Date.parse('2026-12-09T23:30:00+09:00'),wake=Date.parse('2026-12-10T07:30:00+09:00');
 assert.equal(nextAwakeAt(bed-1,p),bed-1);assert.equal(nextAwakeAt(bed,p),wake);
 assert.equal(nextAwakeAt(wake-1,p),wake);assert.equal(nextAwakeAt(wake,p),wake);
 const late={version:1,bedtime_minute:1560,duration_minutes:360};
 assert.equal(nextAwakeAt(Date.parse('2026-12-10T02:00:00+09:00'),late),Date.parse('2026-12-10T08:00:00+09:00'));
});
function fixture(){
 const config={directory:mkdtempSync(join(tmpdir(),'reader-llm-')),key:randomBytes(32),fingerprint:'fixture',readers:1,initialSpreadMs:0,resumeSpreadMs:0};
 const state=openCollectionState(config),articles=[{article_id:'golf',title:'골프',impression_id:'private-impression',position:1}];
 const saved=state.get(0);state.save(0,{...saved,decision_view:articles,cookies:{news_reader:'private-cookie'}});
 const groups=[{reader:{reader_id:'private-profile',persona:'골프를 즐긴다.',behavior:{preferred_click_probability:1}}}];
 const payload={visit:0,articles};return {config,state,groups,payload};
}
test('paid choice and daily accounting survive restart without duplicating calls or changing cookies',async()=>{
 const f=fixture();let calls=0;
 const choose=async c=>{calls++;assert.equal(JSON.stringify(c).includes('private-'),false);return {article_id:'golf',reason:'관련',usage:{cost_usd:0.0001}};};
 try{
  const decide=createCollectionLlm({...f,apiKey:'fake',choose});
  const [a,b]=await Promise.all([decide(0,f.payload),decide(0,f.payload)]);assert.deepEqual(a,b);assert.equal(calls,1);
  assert.equal(f.state.readAux('llm-ledger').days[Object.keys(f.state.readAux('llm-ledger').days)[0]].spent,0.0001);
  assert.ok(!readFileSync(join(f.config.directory,'aux-llm-ledger.enc'),'utf8').includes('golf'));
  f.state.close();f.state=openCollectionState(f.config);
  const resumed=createCollectionLlm({...f,apiKey:'fake',choose});assert.deepEqual(await resumed(0,f.payload),a);assert.equal(calls,1);
  assert.equal(f.state.get(0).cookies.news_reader,'private-cookie');
  await assert.rejects(resumed(0,{...f.payload,articles:[]}),/PLAN_MISMATCH/);
 }finally{f.state.close();}
});
test('sleep and budget exhaustion defer without paying; provider failures are explicit and cached',async()=>{
 const f=fixture();let calls=0;const choose=async()=>{calls++;throw new Error('secret provider body');};
 try{
  const time=Date.parse('2026-12-10T01:00:00+09:00');
  f.state.save(0,{...f.state.get(0),sleep_profile:{version:1,bedtime_minute:1380,duration_minutes:480}});
  const sleeping=createCollectionLlm({...f,apiKey:'fake',choose,now:()=>time});
  assert.equal((await sleeping(0,f.payload)).reason,'sleep');assert.equal(calls,0);
  const noon=()=>time+12*3600000;
  const budget=createCollectionLlm({...f,apiKey:'fake',choose,now:noon,dailyBudget:0.000001});
  assert.equal((await budget(0,f.payload)).reason,'daily_budget');assert.equal(calls,0);
  const failing=createCollectionLlm({...f,apiKey:'fake',choose,now:noon});
  const r=await failing(0,f.payload);assert.equal(r.status,'unavailable');assert.equal(r.reason,'provider_failure');
  await failing(0,f.payload);assert.equal(calls,1);assert.ok(Object.values(f.state.readAux('llm-ledger').days)[0].reserved>0);
 }finally{f.state.close();}
});

test('sleep profile persists and JSON property reordering does not change identity',()=>{
 const f=fixture(),p=readerSleepProfile('fixture');
 try{
  f.state.save(0,{...f.state.get(0),sleep_profile:p});
  f.state.close();f.state=openCollectionState(f.config);
  assert.deepEqual(f.state.get(0).sleep_profile,p);
  f.state.save(0,{...f.state.get(0),sleep_profile:Object.fromEntries(Object.entries(p).reverse())});
  assert.throws(()=>f.state.save(0,{...f.state.get(0),sleep_profile:{...p,duration_minutes:361}}),/SLEEP_PROFILE_CHANGED/);
 }finally{f.state.close();}
});
test('actual collector iteration makes no remote requests while reader sleeps',()=>{
 const time=Date.parse('2026-12-10T03:00:00+09:00'),profile={version:1,bedtime_minute:1380,duration_minutes:480};
 let saved;const sleeper={revision:0,next_at:0,cookies:{},sleep_profile:profile};
 class Metric{add(){}}
 const ctx={__ENV:{BASE_URL:'http://localhost:4173',COLLECT_STATE_URL:'http://127.0.0.1:4000',COLLECT_STATE_TOKEN:'test',VUS:'1',DURATION_SECONDS:'1',COLLECT_SLEEP_ENABLED:'1'},
  Counter:Metric,Trend:Metric,Rate:Metric,origin:x=>x,dataset:()=>({groups:[{}]}),open:()=> '{}',createCollectionObserver,nextAwakeAt,
  Date:class extends Date{static now(){return time;}},execution:{vu:{idInTest:1},test:{abort:reason=>{throw new Error(reason);}}},check:()=>true,console:{log(){}},sleep(){},
  http:{request(){assert.fail('sleeping reader called backend');},get:()=>({status:200,json:()=>sleeper}),post:(url,body)=>{assert.ok(url.includes('/reader/'));saved=JSON.parse(body);return {status:200,json:()=>({revision:1})};},cookieJar:()=>({set(){},cookiesForURL:()=>({})})}};
 const iteration=runInNewContext(collectorSource()+'\n;iteration',ctx);iteration({run_id:'test'});
 assert.equal(saved.next_at,Date.parse('2026-12-10T07:00:00+09:00'));
});

test('uncertain paid request after crash is not charged twice and stays reserved',async()=>{
 const f=fixture();let calls=0;
 const choose=async()=>{calls++;throw new Error('timeout');};
 try{
  const decide=createCollectionLlm({...f,apiKey:'test',choose});await decide(0,f.payload);
  const ledger=f.state.readAux('llm-ledger');delete ledger.slots[0].result;f.state.writeAux('llm-ledger',ledger);
  f.state.close();f.state=openCollectionState(f.config);
  const resumed=createCollectionLlm({...f,apiKey:'test',choose});
  assert.equal((await resumed(0,f.payload)).reason,'interrupted_request');assert.equal(calls,1);
  assert.ok(Object.values(f.state.readAux('llm-ledger').days)[0].reserved>0);
 }finally{f.state.close();}
});

test('concurrent readers share a four-call limit and the same durable daily reservation',async()=>{
 const articles=[{article_id:'a',title:'골프'}],groups=Array.from({length:5},(_,i)=>({reader:{reader_id:'r'+i,persona:'골프',behavior:{preferred_click_probability:1}}}));
 let ledger,calls=0;const release=[];
 const state={get:()=>({visits:0,decision_view:articles}),readAux:()=>null,writeAux:(_,value)=>{ledger=structuredClone(value);}};
 const choose=()=>{calls++;return new Promise(resolve=>release.push(()=>resolve({article_id:'a',reason:'골프',usage:{cost_usd:0.0001}})));};
 const decide=createCollectionLlm({state,groups,apiKey:'test',choose});
 const pending=Array.from({length:4},(_,slot)=>decide(slot,{visit:0,articles}));
 assert.equal((await decide(4,{visit:0,articles})).reason,'concurrency_limit');assert.equal(calls,4);
 assert.equal(Object.values(ledger.days)[0].calls,4);assert.ok(Object.values(ledger.days)[0].reserved>0);
 release.forEach(resolve=>resolve());await Promise.all(pending);await decide.drain();
 assert.equal(Object.values(ledger.days)[0].spent,0.0004);
});

test('daily budget deferral permits fresh candidates on the next KST day without a paid prior',async()=>{
 const f=fixture();let clock=Date.parse('2026-12-09T12:00:00+09:00'),calls=0;
 try{
  f.state.writeAux('llm-ledger',{days:{'2026-12-09':{spent:2,reserved:0,calls:1}},slots:{}});
  const decide=createCollectionLlm({...f,apiKey:'test',now:()=>clock,choose:async c=>{calls++;assert.equal(c.articles[0].article_id,'fresh');return {article_id:'fresh',usage:{cost_usd:0.0001}};}});
  const deferred=await decide(0,f.payload);assert.equal(deferred.reason,'daily_budget');assert.equal(deferred.refresh_view,true);assert.equal(calls,0);
  const articles=[{article_id:'fresh',title:'오늘 골프'}];f.state.save(0,{...f.state.get(0),decision_view:articles});clock=deferred.until;
  assert.equal((await decide(0,{visit:0,articles})).article_id,'fresh');assert.equal(calls,1);
 }finally{f.state.close();}
});

test('cost exceeding reservation halts further paid calls across restart',async()=>{
 const f=fixture();let calls=0;
 const choose=async()=>{calls++;return {article_id:'golf',usage:{cost_usd:3}};};
 try{
  const decide=createCollectionLlm({...f,apiKey:'test',choose});
  assert.equal((await decide(0,f.payload)).reason,'cost_bound_exceeded');
  assert.equal(f.state.readAux('llm-ledger').halted,true);
  f.state.save(0,{...f.state.get(0),visits:1});f.state.close();f.state=openCollectionState(f.config);
  const resumed=createCollectionLlm({...f,apiKey:'test',choose});
  assert.equal((await resumed(0,{...f.payload,visit:1})).reason,'cost_bound_exceeded');assert.equal(calls,1);
 }finally{f.state.close();}
});
