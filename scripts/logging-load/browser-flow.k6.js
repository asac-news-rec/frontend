import http from 'k6/http';
import {check,sleep} from 'k6';
import execution from 'k6/execution';
import crypto from 'k6/crypto';
import {Counter,Rate} from 'k6/metrics';
import {dataset,integer,origin,validFeed,selectClicks,ackState} from './model.mjs';
import {interestCategories,interestClicks} from './interest.mjs';
import {interestLoadScenarios,recommendationSnapshot} from './interest-load.mjs';

const base=origin(__ENV.BASE_URL,__ENV.ALLOW_REMOTE_LOAD);
if(!__ENV.PATTERNS||!__ENV.MAPPING)throw new Error('PATTERNS_AND_MAPPING_REQUIRED');
const input=dataset(JSON.parse(open(__ENV.PATTERNS)),JSON.parse(open(__ENV.MAPPING)));
const mode=__ENV.MODE||'smoke',selection=__ENV.SELECTION||'rank';
if(!['smoke','load'].includes(mode)||!['rank','mapped','interest'].includes(selection))throw new Error('INVALID_MODE');
const vus=integer(__ENV.VUS,selection==='interest'?input.groups.length:1,1,500),visits=integer(__ENV.VISITS,1,1,10000);
const rate=integer(__ENV.RATE,1,1,1000),duration=integer(__ENV.DURATION_SECONDS,30,1,3600);
const maxVus=integer(__ENV.MAX_VUS,selection==='interest'?vus:Math.max(vus,10),vus,500);
const pause=integer(__ENV.PAUSE_MS,200,0,60000);
const visitPause=integer(__ENV.VISIT_PAUSE_MS,mode==='load'?0:pause,0,60000);
const recommendEvery=integer(__ENV.RECOMMEND_EVERY,0,0,10000),recommendTopK=integer(__ENV.RECOMMEND_TOP_K,10,1,100);
if(recommendEvery&&selection!=='interest')throw new Error('RECOMMENDATION_PROBE_REQUIRES_INTEREST');
if(selection==='interest'){
 if(vus%input.groups.length!==0||maxVus!==vus||__ENV.AUDIT!=='1')throw new Error('INTEREST_REQUIRES_BALANCED_FIXED_READERS_AUDIT');
 input.groups.forEach(g=>interestCategories(g.reader));
}
const summaryPath=__ENV.SUMMARY_PATH||'data/k6-summary.json';
const audit=__ENV.AUDIT==='1';
const likeEvery=integer(__ENV.LIKE_EVERY,0,0,10000);
if(likeEvery&&(selection!=='interest'||!audit))throw new Error('LIKES_REQUIRE_INTEREST_AUDIT');
const likedArticles=new Set();
let acknowledgedClicks=0;
const likesChanged=new Counter('likes_changed'),likesAlreadySet=new Counter('likes_already_set');
export const options={
 noCookiesReset:true, // Each VU is one reader, across repeated visits.
 maxRedirects:0,
 systemTags:['status','method','name','scenario','expected_response'],
 scenarios:selection==='interest'&&mode==='load'?interestLoadScenarios({readers:vus,groups:input.groups.length,rate,duration,maxVus}):{readers:mode==='smoke'
  ?{executor:'per-vu-iterations',vus,iterations:visits,maxDuration:'10m',gracefulStop:'20s'}
  :{executor:'constant-arrival-rate',rate,timeUnit:'1s',duration:`${duration}s`,preAllocatedVUs:vus,maxVUs:maxVus,gracefulStop:'30s'}},
 thresholds:{checks:['rate==1'],flow_failed:['rate==0'],
  ...(selection==='interest'?{issued_readers:[`count==${vus}`]}:{}),
  http_req_duration:['p(95)<5000'],completed_visits:['count>0'],
  ...(mode==='load'?{dropped_iterations:['count==0']}:{completed_visits:[`count==${vus*visits}`]})}
};
const flowFailed=new Rate('flow_failed'),completed=new Counter('completed_visits');
const accepted=new Counter('events_accepted'),duplicates=new Counter('events_duplicate'),unconfirmed=new Counter('events_unconfirmed');
const offered=new Counter('offered_records'),retries=new Counter('event_retries');
const issuedReaders=new Counter('issued_readers'),recommendations=new Counter('recommendation_queries');
let readerId=null;
const seenArticles={}; // VU-local; count only acknowledged clicks.
function body(response){try{return response.json();}catch{return null;}}
function params(name){return {headers:{Origin:base,'Content-Type':'application/json'},tags:{name},timeout:'10s',redirects:0};}
function ensure(ok,name){
 check(ok,{[name]:v=>Boolean(v)});
 if(!ok){flowFailed.add(true);execution.test.abort(name);}
}
function auditRow(row){if(audit)console.log(JSON.stringify(row));}
function session(){
 const r=http.post(base+'/api/behavior/session',JSON.stringify({reader_id:readerId}),params('behavior/session'));
 ensure(r.status===200&&body(r)?.reader_id===readerId,'collection_session_ready');
}
function uuid(){
 const b=new Uint8Array(crypto.randomBytes(16));b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;
 const h=Array.from(b,x=>x.toString(16).padStart(2,'0')).join('');
 return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
export function setup(){
 const r=http.get(base+'/api/behavior/status',params('behavior/status'));
 ensure(r.status===200&&body(r)?.enabled===true,'collection_enabled_preflight');
 if(selection==='interest'){
  const categories=http.post(base+'/api/v1/category',null,params('category'));
  const available=body(categories)?.category_list;
  ensure(categories.status===200&&Array.isArray(available)&&input.groups.every(g=>interestCategories(g.reader).every(c=>available.includes(c))),'interest_categories_available');
 }
 const run_id=uuid();
 auditRow({kind:'run_config',run_id,selection,mode,readers:vus,groups:input.groups.length,visits_per_reader:mode==='smoke'?visits:null,rate:mode==='load'?rate:null,duration_seconds:mode==='load'?duration:null,recommend_every:recommendEvery,like_every:likeEvery});
 return {run_id};
}
function probeRecommendation(context,group,phase){
 const response=http.post(base+'/api/v1/news/feed',JSON.stringify({sort_by:'recommended'}),params('news/recommended'));
 const feed=body(response);
 const empty=feed?.collection_enabled===true&&(feed.reader_id===undefined||feed.reader_id===readerId)&&typeof feed.request_id==='string'&&feed.request_id.length>0&&Number.isFinite(Date.parse(feed.served_at))&&Array.isArray(feed.items)&&feed.items.length===0;
 const valid=response.status===200&&(validFeed(feed,readerId)||empty);
 auditRow({...context,kind:'recommendation_response',phase,http_status:response.status,valid});
 ensure(valid,'recommendation_response_verified');
 const items=feed.items.map(i=>({...i,model_version:i.model_version===undefined?feed.model_version:i.model_version,features_as_of:i.features_as_of===undefined?feed.features_as_of:i.features_as_of}));
 auditRow({...context,kind:'recommendation_snapshot',phase,request_id:feed.request_id,served_at:feed.served_at,filter:{sort_by:'recommended'},
  persona:group.reader.origin_persona_id,categories:interestCategories(group.reader),...recommendationSnapshot(items,interestCategories(group.reader),seenArticles,recommendTopK)});
 recommendations.add(1);
}
function sendEvent(event,context){
 const payload=JSON.stringify({events:[event]}); // Freeze ID, time and body across attempts.
 let recovered=false;
 auditRow({...context,kind:'event_intent',event});
 for(let attempt=0;attempt<3;attempt++){
  const r=http.post(base+'/api/behavior/events',payload,params('behavior/events'));
  const result=body(r),state=ackState(r.status,result,event.event_id);
  if(state==='accepted'||state==='duplicate'){
   (state==='accepted'?accepted:duplicates).add(1);
   check(true,{event_ack_verified:v=>v});
   auditRow({...context,kind:'event_ack',event_id:event.event_id,status:state});return;
  }
  if(r.status===403&&result?.error==='SESSION_REQUIRED'&&!recovered){session();recovered=true;}
  else if(state==='fatal')break;
  if(attempt<2){
   const raw=r.headers['Retry-After'];
   const backoff=raw===undefined?0:(/^\d+$/.test(raw)?Number(raw):(Date.parse(raw)-Date.now())/1000);
   if(Number.isFinite(backoff)&&backoff>30)break;
   retries.add(1);sleep(Math.max(2**attempt,Number.isFinite(backoff)?backoff:0));
  }
 }
 unconfirmed.add(1);auditRow({...context,kind:'event_unconfirmed',event_id:event.event_id});
 ensure(false,'event_ack_verified');
}
export default function(data){
 const slot=selection==='interest'&&mode==='load'?Number(execution.scenario.name.slice('reader_'.length)):execution.vu.idInTest-1;
 const group=input.groups[slot%input.groups.length];
 // VU-local in both executors; scenario.iterationInTest would be global.
 const visit=execution.vu.iterationInScenario;
 const pattern=group.sessions[visit%group.sessions.length];
 // Repeat anonymous issuance with the existing jar to verify reader continuity.
 const response=http.post(base+'/api/v1/user/anonymous',null,params('user/anonymous'));
 const id=body(response)?.reader_id;
 ensure(response.status===200&&typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id),'backend_reader_issued');
 ensure(readerId===null||readerId===id,'same_reader_across_visits');
 if(readerId===null)issuedReaders.add(1);
 readerId=id;
 const context={run_id:data.run_id,reader_slot:slot,vu:execution.vu.idInTest,visit,reader_key:group.reader.reader_key,reader_id:readerId,...(selection==='interest'?{persona:group.reader.origin_persona_id}: {})};
 auditRow({...context,kind:'reader_binding'});
 session();
 if(recommendEvery&&visit===0)probeRecommendation(context,group,'baseline');
 const filter=selection==='interest'?{category:interestCategories(group.reader)[visit%interestCategories(group.reader).length]}:{};
 const feedResponse=http.post(base+'/api/v1/news/feed',JSON.stringify(filter),params('news/feed'));
 const feed=body(feedResponse);
 ensure(feedResponse.status===200&&validFeed(feed,readerId),'feed_and_served_ack_verified');
 offered.add(feed.items.length);
 auditRow({...context,kind:'feed',filter,request_id:feed.request_id,served_at:feed.served_at,items:feed.items.map(i=>({article_id:i.article_id,impression_id:i.impression_id,position:i.position,...(selection==='interest'?{category:i.category,title:i.title,subcategory:i.subcategory}: {})}))});
 let clicks;
 if(selection==='interest'){
  const choice=interestClicks(group.reader,feed.items,pattern.clicks.length,visit,seenArticles);
  auditRow({...context,kind:'interest_selection',persona:group.reader.origin_persona_id,categories:interestCategories(group.reader),policy:choice.policy,requested:choice.requested,eligible:choice.eligible,shortfall:choice.shortfall,
   selected:choice.selected.map(i=>({article_id:i.article_id,category:i.category,title:i.title,prior_clicks:seenArticles[i.article_id]||0}))});
  ensure(choice.eligible>0,'interest_articles_available');
  clicks=choice.selected;
 }else{
  try{clicks=selectClicks(pattern,feed.items,input.articles,selection);}catch{ensure(false,'article_mapping_valid');return;}
 }
 for(const item of clicks){
  sleep(pause/1000);
  sendEvent({event_id:uuid(),event_type:'article_open',event_time:new Date().toISOString(),impression_id:item.impression_id,page_type:'list'},
   {...context,article_id:item.article_id});
  seenArticles[item.article_id]=(seenArticles[item.article_id]||0)+1;
  acknowledgedClicks++;
  if(likeEvery&&acknowledgedClicks%likeEvery===0&&!likedArticles.has(item.article_id)){
   const likeContext={...context,article_id:item.article_id};
   if(item.is_liked===true){likedArticles.add(item.article_id);likesAlreadySet.add(1);auditRow({...likeContext,kind:'like_existing'});continue;}
   const at=new Date().toISOString();
   auditRow({...likeContext,kind:'like_intent'});
   // Do not retry an ambiguous mutation: changed=false on retry cannot prove when it changed.
   const response=http.put(base+'/api/v1/news/'+encodeURIComponent(item.article_id)+'/like',null,params('news/like'));
   const result=body(response);
   ensure(response.status===200&&result?.article_id===item.article_id&&result?.is_liked===true&&typeof result?.changed==='boolean','like_state_verified');
   likedArticles.add(item.article_id);
   auditRow({...likeContext,kind:'like_result',changed:result.changed});
   if(result.changed){
    likesChanged.add(1);
    sendEvent({event_id:uuid(),event_type:'like',event_time:at,impression_id:item.impression_id,page_type:'list'},likeContext);
   }else likesAlreadySet.add(1);
  }
 }
 if(recommendEvery&&(visit+1)%recommendEvery===0)probeRecommendation(context,group,'after_activity');
 auditRow({...context,kind:'visit_completed'});
 completed.add(1);flowFailed.add(false);
 sleep(visitPause/1000);
}
export function handleSummary(data){
 const result={mode,selection,like_every:likeEvery,configured_readers:vus,readers_per_persona:selection==='interest'?vus/input.groups.length:null,recommend_every:recommendEvery,source_on_server:'browser',inference_verified:false,database_verified:false,gcs_verified:false,
  notes:selection==='interest'?'Synthetic interest seeding; optional unfiltered recommended snapshots are observations, not proof of feature freshness or model quality. No durable cookie export or actual browser exposure.':'HTTP API simulation; no actual browser exposure. rank mode transfers click positions/counts, not article semantics.',metrics:data.metrics};
 return {[summaryPath]:JSON.stringify(result,null,2),stdout:JSON.stringify({summary:summaryPath,completed_visits:data.metrics.completed_visits?.values?.count||0,accepted:data.metrics.events_accepted?.values?.count||0,duplicates:data.metrics.events_duplicate?.values?.count||0})+'\n'};
}
