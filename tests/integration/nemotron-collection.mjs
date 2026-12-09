// Execute inside the existing collector Docker image with --network none and the repo mounted read-only.
// Real k6 + local HTTP fixture + production encrypted state; no production API/credentials.
import {createServer} from 'node:http';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,readdirSync} from 'node:fs';
import {randomBytes,randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {convertPersonas} from '../../scripts/nemotron-personas.mjs';

const dir=mkdtempSync('/tmp/nemotron-k6-'),people=new Map(),impressions=new Map(),events=new Map();
let retryInjected=false,requests=0;
const token='fixture-simulator-token-000000000000';
const count=Number(process.env.NEMOTRON_TEST_READERS??3);
const texts=['골프를 즐긴다.','축구를 즐긴다.','차분한 사람이다.'];
const profiles=convertPersonas(Array.from({length:count},(_,i)=>({uuid:`authored-fixture-${i}`,persona:texts[i%3]})),{count}).personas;
profiles.forEach(p=>p.behavior.preferred_click_probability=1);
writeFileSync(dir+'/personas.json',JSON.stringify(profiles));
const server=createServer(async(req,res)=>{
 try{
 requests++;assert.equal(req.headers['x-news-simulator-token'],token);
 let raw='';for await(const c of req)raw+=c;const body=raw?JSON.parse(raw):null;
 const cookie=Object.fromEntries((req.headers.cookie??'').split(';').filter(Boolean).map(s=>s.trim().split('=')));
 let person=people.get(cookie.news_reader);let reply;
 if(req.url==='/api/behavior/status')reply={enabled:true,source:'simulator'};
 else if(req.url==='/api/v1/category')reply={category_list:['스포츠']};
 else if(req.url==='/api/v1/user/anonymous'){
  if(!person){const id=randomUUID().slice(0,14)+'7'+randomUUID().slice(15);person={id,clicks:[],exposures:0};people.set('fixture-'+id,person);}
  res.setHeader('Set-Cookie','news_reader=fixture-'+person.id+'; Path=/');reply={reader_id:person.id};
 }else{
  assert.ok(person,'saved reader cookie required');
  if(req.url==='/api/behavior/session'){
   assert.equal(body.reader_id,person.id);res.setHeader('Set-Cookie',['news_behavior=fixture-session; Path=/','news_behavior_reader=fixture-proof; Path=/']);reply={reader_id:person.id,source:'simulator'};
  }else if(req.url==='/api/v1/news/feed'){
   assert.equal(cookie.news_behavior,'fixture-session');
   assert.equal(req.method,'POST');assert.deepEqual(body,{sort_by:'recommended'});
   const items=[{article_id:'golf',title:'골프 소식'},{article_id:'football',title:'축구 소식'}];
   if(body.sort_by==='recommended'&&person.clicks.at(-1)==='football')items.reverse();
   items.forEach((i,n)=>{i.position=n+1;i.category='스포츠';i.impression_id=randomUUID();i.model_version='fixture-only';impressions.set(i.impression_id,{reader:person.id,article:i.article_id});});
   reply={reader_id:person.id,collection_enabled:true,request_id:randomUUID(),served_at:new Date().toISOString(),items};
  }else if(req.url==='/api/behavior/events'){
   const e=body.events[0],served=impressions.get(e.impression_id);assert.equal(served.reader,person.id);
   const duplicate=events.has(e.event_id);
   if(!duplicate){events.set(e.event_id,{...e,reader:person.id});if(e.event_type==='article_open')person.clicks.push(served.article);else person.exposures++;}
   if(!retryInjected){retryInjected=true;res.writeHead(503,{'Content-Type':'application/json'});res.end('{}');return;}
   reply={source:'simulator',results:[{event_id:e.event_id,status:duplicate?'duplicate':'accepted'}]};
  }else throw new Error('unexpected route');
 }
 res.setHeader('Content-Type','application/json');res.end(JSON.stringify(reply));
 }catch(error){console.error(error);res.writeHead(500);res.end('{}');}
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const env={...process.env,BASE_URL:`http://127.0.0.1:${server.address().port}`,PERSONAS:dir+'/personas.json',COLLECT_STATE_DIR:dir+'/state',COLLECT_STATE_KEY:randomBytes(32).toString('base64'),COLLECT_SIMULATOR_TOKEN:token,DURATION_SECONDS:count>3?'60':'7',COLLECT_MIN_INTERVAL_SECONDS:count>3?'60':'10',COLLECT_MAX_INTERVAL_SECONDS:count>3?'60':'10',COLLECT_NIGHT_MULTIPLIER:'1',COLLECT_INITIAL_SPREAD_SECONDS:count>3?'30':'0',COLLECT_RESUME_SPREAD_SECONDS:count>3?'30':'0',LIKE_EVERY:'0',K6_NO_USAGE_REPORT:'true'};
delete env.PATTERNS;delete env.MAPPING;delete env.VUS;
env.COLLECT_SLEEP_ENABLED='0'; // Wall-clock-independent protocol fixture; sleep has separate boundary tests.
if(process.env.LLM_LIVE_TEST==='1')Object.assign(env,{COLLECT_SELECTION:'llm',DURATION_SECONDS:'12',COLLECT_MIN_INTERVAL_SECONDS:'20',COLLECT_MAX_INTERVAL_SECONDS:'20'});
async function run(name,extra={}){
 const prefix=dir+'/'+name,child=spawn(process.execPath,['scripts/logging-load/collect.mjs'],{env:{...env,...extra,COLLECT_OUTPUT_PREFIX:prefix},stdio:['ignore','pipe','pipe'],timeout:count>3?240000:45000});
 let logs='';child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);
 const [code]=await once(child,'close');assert.equal(code,0,logs+(code!==0?readFileSync(prefix+'-verification.json','utf8'):''));
 const report=JSON.parse(readFileSync(prefix+'-verification.json'));
 assert.equal(report.status,'api_checks_complete_features_pending');
 assert.equal(report.personalization_verified,false);
 assert.ok(report.identity_checks.every(r=>r.same_reader));
 assert.ok(report.comparisons.every(r=>r.before));
 assert.ok(report.comparisons.every(r=>r.active_topics.topic_match_ratio===0.5||r.active_topics.topic_match_ratio===0));
 const audit=readFileSync(prefix+'-audit.jsonl','utf8').trim().split('\n').map(JSON.parse);
 const feeds=audit.filter(r=>r.kind==='feed');assert.ok(feeds.length>=count);
 for(const row of feeds)assert.deepEqual(row.filter,{sort_by:'recommended'});
 assert.ok(audit.some(r=>r.kind==='recommendation_snapshot'&&r.phase==='after_activity'));
 for(const name of readdirSync(dir+'/state'))assert.ok(!readFileSync(dir+'/state/'+name,'utf8').includes('fixture-session'));
 assert.ok(!JSON.stringify(report).includes('fixture-session'));
 console.log(JSON.stringify({phase:name,readers:report.identity_checks.length,same_reader:report.identity_checks.filter(r=>r.same_reader).length,comparisons:report.comparisons.length}));
 return {report,audit,state:JSON.parse(readFileSync(prefix+'-state-summary.json'))};
}
try{
 const first=await run('first');
 assert.ok(first.audit.some(r=>r.kind==='event_ack'&&r.status==='duplicate'));
 await new Promise(r=>setTimeout(r,Math.max(0,Math.max(...first.state.readers.map(r=>r.next_at))-Date.now()+100)));
 const second=await run('resume',{COLLECT_REQUIRE_EXISTING:'1'});
 assert.deepEqual(second.state.readers.map(r=>r.reader_id),first.state.readers.map(r=>r.reader_id));
 assert.deepEqual(second.state.readers.map(r=>r.persona_reader_key),profiles.map(p=>p.reader_id));
 assert.ok(second.state.readers.every((r,i)=>r.visits>first.state.readers[i].visits));
 assert.equal(second.report.collection.readers,count);
 assert.ok(second.audit.some(r=>r.kind==='recommendation_snapshot'&&r.phase==='before_activity'));
 if(process.env.LLM_LIVE_TEST==='1'){
  const choices=[...first.audit,...second.audit].filter(r=>r.kind==='interest_selection');
  assert.ok(choices.length>=count*2);assert.ok(choices.every(r=>r.policy==='nemotron-llm-v1'&&r.decision.status==='ok'));
  assert.ok(first.audit.some(r=>r.kind==='event_ack'&&r.article_id==='golf'));
  console.log(JSON.stringify({live_llm:true,choices:choices.length,cost_usd:choices.reduce((sum,r)=>sum+(r.decision.usage?.cost_usd??0),0)}));
 }
 assert.equal(second.report.pending_readers.length,0);
 console.log(JSON.stringify({verified:true,real_k6:true,network:'loopback-only',readers:count,runs:2,requests,unique_events:events.size,same_readers_after_restart:true,cookies_encrypted:true,duplicate_retry_verified:true,recommendation_before_after:true,personalization_quality_verified:false}));
}finally{server.close();server.closeAllConnections();}
