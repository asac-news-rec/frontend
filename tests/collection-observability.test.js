import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {createCollectionObserver} from '../scripts/logging-load/collection-observability.mjs';
import {collectorSource} from './helpers/collector-source.mjs';
import {ackState,validFeed} from '../scripts/logging-load/model.mjs';

function metrics(){
 const values={};
 class Metric{constructor(name){this.name=name;values[name]=[];}add(value){values[this.name].push(value);}}
 return {values,Counter:Metric,Trend:Metric,Rate:Metric};
}
test('remote elapsed includes connection wait, separates routes and records transport errors',()=>{
 const m=metrics();let now=0;const o=createCollectionObserver(m,()=>now);o.initialize();
 o.request('news/feed',()=>{now+=250;return {status:200,timings:{duration:20}};});
 o.request('news/like',()=>{now+=30;return {status:503};});
 assert.throws(()=>o.request('behavior/status',()=>{now+=10;throw new Error('transport');}));
 assert.deepEqual(m.values.remote_elapsed_ms,[250,30,10]);
 assert.deepEqual(m.values.remote_news_feed_elapsed_ms,[250]);
 assert.deepEqual(m.values.remote_http_failed,[false,true,true]);
 assert.throws(()=>o.request('news/like/private-id',()=>{}),/UNKNOWN_COLLECTION_ROUTE/);
 assert.equal(Object.keys(m.values).some(k=>k.includes('private-id')),false);
});

// Execute the real delivery loop with k6 imports replaced by deterministic doubles.
// No production HTTP requests, sleeps or credentials are used.
function collector(responses,overrides={}){
 const m=metrics(),audit=[],sent=[];
 const response=(status,body={},headers={})=>({status,headers,json:()=>body});
 const env={BASE_URL:'http://localhost:4173',COLLECT_STATE_URL:'http://127.0.0.1:4000',COLLECT_STATE_TOKEN:'fixture',VUS:'5',DURATION_SECONDS:'1',COLLECT_MIN_INTERVAL_SECONDS:'1',COLLECT_MAX_INTERVAL_SECONDS:'2'};
 Object.assign(env,overrides);
 const http={request(method,url,body){sent.push({method,url,body});return responses.shift();},post(){return response(200,{revision:1});},get(){return response(200,{});},cookieJar(){return {cookiesForURL:()=>({})};}};
 const source=collectorSource();
 const ctx={...m,http,__ENV:env,open:()=> '{}',dataset:()=>({groups:[]}),origin:v=>v,createCollectionObserver,ackState,validFeed,
  check:()=>true,sleep:()=>{},execution:{test:{abort(name){throw new Error(name);}}},console:{log:s=>audit.push(JSON.parse(s))}};
 const api=runInNewContext(source+'\n;({deliver,local,observer,coldStartRequest,setState(value){state=value;}})',ctx);
 const state={reader_id:'fixture-reader',pending:{kind:'event',event:{event_id:'fixture-event',event_type:'exposure'}},cursor:0,exposures:0};
 api.setState(state);api.observer.initialize();
 return {api,state,audit,sent,m,sum:name=>m.values[name].reduce((a,b)=>a+Number(b),0)};
}
const accepted={status:200,headers:{},json:()=>({results:[{event_id:'fixture-event',status:'accepted'}]})};
const retry={status:503,headers:{},json:()=>({})};
test('delivery retry counts actual additional sends and preserves event ID; local checkpoints excluded',()=>{
 const c=collector([retry,accepted]);
 c.api.local('/meta');c.api.deliver(0,{},{});
 assert.equal(c.sum('event_delivery_attempts'),2);assert.equal(c.sum('event_delivery_retries'),1);
 assert.equal(c.sum('remote_requests'),2);assert.equal(c.sum('events_unconfirmed'),0);
 assert.equal(c.sent[0].body,c.sent[1].body);assert.equal(c.state.pending,null);
 assert.deepEqual(c.audit.filter(r=>r.kind==='event_delivery_attempt').map(r=>r.attempt),[1,2]);
});
test('three failed attempts retain pending event and count one unconfirmed event',()=>{
 const c=collector([retry,retry,retry]);
 assert.throws(()=>c.api.deliver(0,{},{}),/event_ack_verified/);
 assert.equal(c.sum('event_delivery_attempts'),3);assert.equal(c.sum('event_delivery_retries'),2);
 assert.equal(c.sum('events_unconfirmed'),1);assert.equal(c.state.pending.event.event_id,'fixture-event');
});
test('fatal ACK and excessive Retry-After do not count an unsent retry',()=>{
 for(const r of [{status:400,headers:{},json:()=>({})},{...retry,headers:{'Retry-After':'31'}}]){
  const c=collector([r]);assert.throws(()=>c.api.deliver(0,{},{}),/event_ack_verified/);
  assert.equal(c.sum('event_delivery_attempts'),1);assert.equal(c.sum('event_delivery_retries'),0);
 }
});

test('source validation and session renewal failures count unconfirmed once',()=>{
 for(const responses of [[accepted],[{status:403,headers:{},json:()=>({error:'SESSION_REQUIRED'})},{status:503,headers:{},json:()=>({})}]]){
  const c=collector(responses,{COLLECT_SIMULATOR_TOKEN:'fixture'});
  assert.throws(()=>c.api.deliver(0,{},{}),/simulator_event_source_required|collection_session_ready/);
  assert.equal(c.sum('events_unconfirmed'),1);
  assert.equal(c.state.pending.event.event_id,'fixture-event');
  assert.equal(c.audit.filter(r=>r.kind==='event_unconfirmed').length,1);
 }
});
test('checkpoint failure after valid ACK is not an unconfirmed event',()=>{
 const c=collector([accepted]);
 Object.defineProperty(c.state,'cookies',{set(){throw new Error('checkpoint failure');}});
 assert.throws(()=>c.api.deliver(0,{},{}),/checkpoint failure/);
 assert.equal(c.sum('events_unconfirmed'),0);
 assert.equal(c.audit.filter(r=>r.kind==='event_ack').length,1);
});

test('redirects and transport status zero are failures; only 2xx are HTTP success',()=>{
 const m=metrics(),o=createCollectionObserver(m);
 for(const status of [0,199,200,204,299,300,302,399,400])o.request('news/feed',()=>({status}));
 assert.deepEqual(m.values.remote_http_failed,[true,true,false,false,false,true,true,true,true]);
});
test('source failure audit has reason and remains separate from server ACK',()=>{
 const c=collector([accepted],{COLLECT_SIMULATOR_TOKEN:'fixture'});
 assert.throws(()=>c.api.deliver(0,{},{}),/simulator_event_source_required/);
 assert.equal(c.audit.find(r=>r.kind==='event_unconfirmed').reason,'simulator_event_source_required');
 assert.equal(c.audit.find(r=>r.kind==='event_delivery_attempt').ack_status,'accepted');
 assert.equal(c.sum('events_accepted'),0);
});

test('cold start retries only transient failures and discards unacknowledged feed',()=>{
 const feed={reader_id:'fixture-reader',collection_enabled:false,collection_retryable:true,request_id:'request',served_at:'2026-12-08T00:00:00Z',items:[{article_id:'article',impression_id:'old',position:1}]};
 const response=body=>({status:200,json:()=>body});
 const good=response({...feed,collection_enabled:true,items:[{article_id:'article',impression_id:'new',position:1}]});
 const c=collector([response(feed),good]);
 const result=c.api.coldStartRequest('POST','/api/v1/news/feed','{}','news/feed','fixture-reader');
 assert.equal(result,good);assert.equal(result.json().items[0].impression_id,'new');
 assert.equal(c.sent.length,2);assert.equal(c.audit[0].reason,'served_ack_timeout');
 assert.equal(c.sum('event_delivery_attempts'),0);
 for(const invalid of [{...feed,collection_retryable:false},{...feed,reader_id:'other'},{...feed,items:[]}]){
  const c=collector([response(invalid)]);
  c.api.coldStartRequest('POST','/api/v1/news/feed','{}','news/feed','fixture-reader');
  assert.equal(c.sent.length,1);
 }
 for(const status of [401,403,400,302]){
  const c=collector([{status,json:()=>({})}]);
  c.api.coldStartRequest('GET','/api/behavior/status',null,'behavior/status');
  assert.equal(c.sent.length,1);
 }
 const exhausted=collector([retry,retry,retry]);
 assert.equal(exhausted.api.coldStartRequest('GET','/api/behavior/status',null,'behavior/status'),retry);
 assert.equal(exhausted.sent.length,3);assert.equal(exhausted.audit.length,2);
 const warmed=collector([{status:0,json:()=>null},good]);
 assert.equal(warmed.api.coldStartRequest('GET','/api/behavior/status',null,'behavior/status'),good);
 assert.equal(warmed.sum('remote_requests'),2);assert.equal(warmed.sum('remote_http_failed'),1);
});
