import http from 'k6/http';
import {check,sleep} from 'k6';
import execution from 'k6/execution';
import crypto from 'k6/crypto';
import {Counter,Trend,Rate} from 'k6/metrics';
import {createCollectionObserver} from './collection-observability.mjs';
import {dataset,origin,validFeed,ackState} from './model.mjs';
import {interestCategories,interestClicks} from './interest.mjs';
import {recommendationSnapshot} from './interest-load.mjs';
import {nextVisitAt} from './collection-schedule.mjs';
import {viewedArticles} from './collection-view.mjs';

const base=origin(__ENV.BASE_URL,__ENV.ALLOW_REMOTE_LOAD);
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(__ENV.COLLECT_STATE_URL||'')||!__ENV.COLLECT_STATE_TOKEN)throw new Error('USE_COLLECTION_RUNNER');
const input=dataset(JSON.parse(open(__ENV.PATTERNS)),JSON.parse(open(__ENV.MAPPING)));
const readers=Number(__ENV.VUS),duration=Number(__ENV.DURATION_SECONDS),min=Number(__ENV.COLLECT_MIN_INTERVAL_SECONDS),max=Number(__ENV.COLLECT_MAX_INTERVAL_SECONDS);
const likeEvery=Number(__ENV.LIKE_EVERY),recommendEvery=Number(__ENV.RECOMMEND_EVERY);
export const options={noCookiesReset:true,maxRedirects:0,systemTags:['status','method','name','scenario','expected_response'],
 scenarios:{collection:{executor:'constant-vus',vus:readers,duration:`${duration}s`,gracefulStop:'0s'}},thresholds:{checks:['rate==1']}};
const completed=new Counter('completed_visits'),accepted=new Counter('events_accepted'),duplicates=new Counter('events_duplicate');
const observer=createCollectionObserver({Counter,Trend,Rate});
// k6 abort interrupts the VU without running finally; flush active delivery first.
let state,beforeAbort;
function json(response){try{return response.json();}catch{return null;}}
function ensure(ok,name){check(ok,{[name]:v=>Boolean(v)});if(!ok){beforeAbort?.(name);execution.test.abort(name);}}
function audit(row){console.log(JSON.stringify(row));}
function uuid(){const bytes=new Uint8Array(crypto.randomBytes(16));bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;const h=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;}
function local(path,value){
 const params={headers:{Authorization:'Bearer '+__ENV.COLLECT_STATE_TOKEN,'Content-Type':'application/json'},timeout:'10s',tags:{name:'local/state'}};
 const response=value===undefined?http.get(__ENV.COLLECT_STATE_URL+path,params):http.post(__ENV.COLLECT_STATE_URL+path,JSON.stringify(value),params);
 ensure(response.status===200,'state_checkpoint_available');return json(response);
}
function params(name){return {headers:{Origin:base,'Content-Type':'application/json',...(__ENV.COLLECT_SIMULATOR_TOKEN?{'X-News-Simulator-Token':__ENV.COLLECT_SIMULATOR_TOKEN}:{})},timeout:name==='user/anonymous'?'20s':'10s',redirects:0,tags:{name}};}
function remote(method,path,body,name){return observer.request(name,()=>http.request(method,base+path,body,params(name)));}
// Only read-like requests use this retry loop. Event IDs and like recovery keep their own contracts.
function coldStartRequest(method,path,body,name,reader){
 for(let attempt=1;attempt<=3;attempt++){
  const response=remote(method,path,body,name),payload=json(response);
  const transport=response.status===0||[502,503,504].includes(response.status);
  const ackTimeout=reader!==undefined&&response.status===200&&payload?.collection_enabled===false&&payload?.collection_retryable===true&&validFeed({...payload,collection_enabled:true},reader);
  if((!transport&&!ackTimeout)||attempt===3)return response;
  audit({kind:'cold_start_retry',route:name,attempt,http_status:response.status,reason:ackTimeout?'served_ack_timeout':'transport_unavailable'});
  sleep(2**(attempt-1));
 }
}
function save(slot){
 const cookies=http.cookieJar().cookiesForURL(base);
 state.cookies={};
 for(const name of ['news_reader','news_behavior_reader','news_behavior'])if(cookies[name]?.length===1)state.cookies[name]=cookies[name][0];
 state.revision=local('/reader/'+slot,state).revision;
}
function session(slot){
 const response=remote('POST','/api/behavior/session',JSON.stringify({reader_id:state.reader_id}),'behavior/session');
 ensure(response.status===200&&json(response)?.reader_id===state.reader_id,'collection_session_ready');save(slot);
 if(__ENV.COLLECT_SIMULATOR_TOKEN)ensure(json(response)?.source==='simulator','simulator_session_required');
}
export function setup(){
 observer.initialize();
 const meta=local('/meta');
 const response=coldStartRequest('GET','/api/behavior/status',null,'behavior/status');
 ensure(response.status===200&&json(response)?.enabled===true,'collection_enabled_preflight');
 if(__ENV.COLLECT_SIMULATOR_TOKEN)ensure(json(response)?.source==='simulator','simulator_source_preflight');
 const categories=remote('POST','/api/v1/category',null,'category');
 const list=json(categories)?.category_list;
 ensure(categories.status===200&&Array.isArray(list)&&input.groups.every(g=>interestCategories(g.reader).every(c=>list.includes(c))),'interest_categories_available');
 audit({kind:'run_config',run_id:meta.run_id,mode:'collect',selection:'interest',readers,groups:input.groups.length,interval_min_seconds:min,interval_max_seconds:max,view_policy:'synthetic-contiguous-5-v1',exposure_duration_ms:1000});
 return {run_id:meta.run_id};
}
function eventFor(kind,item){return {event_id:uuid(),event_type:kind,event_time:new Date().toISOString(),impression_id:item.impression_id,page_type:'list'};}
function deliver(slot,context,item){
 const event=state.pending.event,payload=JSON.stringify({events:[event]});
 audit({...context,kind:'event_intent',article_id:item.article_id,event});
 let confirmed=false,reported=false;
 const unconfirmed=reason=>{if(!confirmed&&!reported){reported=true;observer.eventUnconfirmed();audit({...context,kind:'event_unconfirmed',event_id:event.event_id,reason});}};
 beforeAbort=unconfirmed;
 try{
 for(let attempt=0;attempt<3;attempt++){
  observer.eventAttempt(attempt);
  const response=remote('POST','/api/behavior/events',payload,'behavior/events');
  const body=json(response),status=ackState(response.status,body,event.event_id);
  audit({...context,kind:'event_delivery_attempt',event_id:event.event_id,attempt:attempt+1,http_status:response.status,ack_status:status});
  if(__ENV.COLLECT_SIMULATOR_TOKEN&&response.status===200)ensure(body?.source==='simulator','simulator_event_source_required');
  if(status==='accepted'||status==='duplicate'){
   confirmed=true;
   (status==='accepted'?accepted:duplicates).add(1);
   audit({...context,kind:'event_ack',article_id:item.article_id,event_id:event.event_id,status});
   if(event.event_type==='article_open'){state.clicks++;state.seen[item.article_id]=(state.seen[item.article_id]||0)+1;}
   else if(event.event_type==='like'){state.likes++;if(!state.liked.includes(item.article_id))state.liked.push(item.article_id);}
   else if(event.event_type==='exposure'){state.exposures=(state.exposures||0)+1;}
   state.pending=null;state.cursor++;save(slot);return;
  }
  if(response.status===403&&body?.error==='SESSION_REQUIRED')session(slot);
  else if(status==='fatal')break;
  const retry=response.headers['Retry-After'];
  const backoff=retry===undefined?0:(/^\d+$/.test(retry)?Number(retry):(Date.parse(retry)-Date.now())/1000);
  if(Number.isFinite(backoff)&&backoff>30)break;
  if(attempt<2)sleep(Math.max(2**attempt,Number.isFinite(backoff)?backoff:0));
 }
 ensure(false,'event_ack_verified');
 }finally{
  beforeAbort=undefined;
  unconfirmed('delivery_exception');
 }
}
function probe(context,group,phase){
 const response=coldStartRequest('POST','/api/v1/news/feed','{"sort_by":"recommended"}','news/recommended',state.reader_id);
 const feed=json(response);
 const empty=feed?.collection_enabled===true&&(feed.reader_id===undefined||feed.reader_id===state.reader_id)&&typeof feed.request_id==='string'&&Number.isFinite(Date.parse(feed.served_at))&&Array.isArray(feed.items)&&feed.items.length===0;
 ensure(response.status===200&&(validFeed(feed,state.reader_id)||empty),'recommendation_response_verified');
 audit({...context,kind:'recommendation_snapshot',phase,served_at:feed.served_at,filter:{sort_by:'recommended'},...recommendationSnapshot(feed.items,interestCategories(group.reader),state.seen,10)});
}
export default function(data){
 const slot=execution.vu.idInTest-1,group=input.groups[slot%input.groups.length];
 if(!state){
  state=local('/reader/'+slot);
  for(const [name,value] of Object.entries(state.cookies))http.cookieJar().set(base,name,value,{path:'/',secure:base.startsWith('https:')});
 }
 if(Date.now()<state.next_at){sleep(Math.min(30,(state.next_at-Date.now())/1000));return;}
 const issued=remote('POST','/api/v1/user/anonymous',null,'user/anonymous'),id=json(issued)?.reader_id;
 ensure(issued.status===200&&typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id),'backend_reader_issued');
 ensure(state.reader_id===null||state.reader_id===id,'same_reader_after_resume');
 state.reader_id=id;save(slot);
 const context={run_id:data.run_id,reader_slot:slot,vu:execution.vu.idInTest,reader_id:id,reader_key:group.reader.reader_key,persona:group.reader.origin_persona_id,visit:state.visits};
 audit({...context,kind:'reader_binding'});session(slot);
 if(recommendEvery&&!state.baseline_done){probe(context,group,state.visits===0&&state.clicks===0?'baseline':'first_observation');state.baseline_done=true;save(slot);}
 if(state.queue===null){
  const filter={category:interestCategories(group.reader)[0]};
  const response=coldStartRequest('POST','/api/v1/news/feed',JSON.stringify(filter),'news/feed',id),feed=json(response);
  if(response.status!==200||!validFeed(feed,id))audit({...context,kind:'feed_validation_failed',http_status:response.status,collection_enabled:feed?.collection_enabled,item_count:Array.isArray(feed?.items)?feed.items.length:null,has_request_id:typeof feed?.request_id==='string',has_served_at:Number.isFinite(Date.parse(feed?.served_at)),reader_matches:feed?.reader_id===undefined||feed.reader_id===id});
  ensure(response.status===200&&validFeed(feed,id),'feed_and_served_ack_verified');
  audit({...context,kind:'feed',filter,served_at:feed.served_at,items:feed.items.map(i=>({article_id:i.article_id,impression_id:i.impression_id,position:i.position,category:i.category}))});
  const pattern=group.sessions[state.visits%group.sessions.length];
  const viewed=viewedArticles(feed.items,state.visits);
  audit({...context,kind:'view_plan',policy:'synthetic-contiguous-5-v1',duration_ms:1000,items:viewed.map(i=>({article_id:i.article_id,impression_id:i.impression_id}))});
  const choice=interestClicks(group.reader,viewed,pattern.clicks.length,state.visits,state.seen);
  ensure(choice.eligible>0,'interest_articles_available');
  audit({...context,kind:'interest_selection',requested:choice.requested,shortfall:choice.shortfall,selected:choice.selected.map(i=>({article_id:i.article_id,category:i.category}))});
  state.queue=[...viewed.map(item=>({kind:'exposure',item})),...choice.selected.flatMap(item=>[{kind:'open',item},{kind:'like',item}])];state.cursor=0;save(slot);
 }
 while(state.cursor<state.queue.length){
  const step=state.queue[state.cursor],item=step.item;
  if(step.kind==='exposure'){
   if(!state.pending){
    const event=eventFor('exposure',item);event.duration_ms=1000;event.ended_at=new Date(Date.parse(event.event_time)+1000).toISOString();
    state.pending={kind:'event',event};save(slot);
   }
   const remaining=Date.parse(state.pending.event.ended_at)-Date.now();
   if(remaining>0)sleep(remaining/1000);
   deliver(slot,context,item);continue;
  }
  if(step.kind==='open'){
   if(!state.pending){state.pending={kind:'event',event:eventFor('article_open',item)};save(slot);}
   deliver(slot,context,item);continue;
  }
  if(state.pending?.kind==='event'){deliver(slot,context,item);continue;}
  if(!likeEvery||state.clicks%likeEvery!==0||state.liked.includes(item.article_id)||item.is_liked===true){state.cursor++;save(slot);continue;}
  if(!state.pending){state.pending={kind:'like_api',event:eventFor('like',item),attempted:false};save(slot);}
  const replay=state.pending.attempted;state.pending.attempted=true;save(slot);
  audit({...context,kind:'like_intent',article_id:item.article_id,recovery:replay});
  const response=remote('PUT','/api/v1/news/'+encodeURIComponent(item.article_id)+'/like',null,'news/like'),result=json(response);
  ensure(response.status===200&&result?.article_id===item.article_id&&result?.is_liked===true&&typeof result.changed==='boolean','like_state_verified');
  if(replay&&!result.changed){audit({...context,kind:'like_ambiguous',article_id:item.article_id});ensure(false,'LIKE_RECOVERY_REQUIRES_RECONCILIATION');}
  audit({...context,kind:'like_result',article_id:item.article_id,changed:result.changed});
  if(result.changed){state.pending={kind:'event',event:state.pending.event};save(slot);deliver(slot,context,item);}
  else {state.liked.push(item.article_id);state.pending=null;state.cursor++;save(slot);}
 }
 if(recommendEvery&&(state.visits+1)%recommendEvery===0)probe(context,group,'after_activity');
 state.visits++;state.queue=null;state.cursor=0;state.next_at=nextVisitAt(Date.now(),min,max,Math.random(),Number(__ENV.COLLECT_NIGHT_MULTIPLIER));save(slot);
 audit({...context,kind:'visit_completed'});completed.add(1);
}
export function handleSummary(data){return {[__ENV.SUMMARY_PATH]:JSON.stringify({mode:'collect',metrics_version:2,inference_verified:false,notes:'Built-in HTTP metrics include local checkpoints; remote_* metrics exclude them. elapsed_ms includes connection setup and waiting, not just HTTP transfer. Retries count actual additional sends within one delivery loop, not checkpoint replay across runs. Missing route samples mean not called, not zero latency. State summary is cumulative; audit/metrics cover this process only.',metrics:data.metrics},null,2)};}
