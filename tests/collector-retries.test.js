import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {collectorSource} from './helpers/collector-source.mjs';
import {createCollectionObserver} from '../scripts/logging-load/collection-observability.mjs';
import {validFeed,ackState} from '../scripts/logging-load/model.mjs';
const response=(status,body={},headers={})=>({status,headers,json:()=>body});
const feed={reader_id:'reader',collection_enabled:false,collection_retryable:true,request_id:'request',served_at:'2026-12-09T00:00:00Z',items:[{article_id:'a',impression_id:'old-impression',position:1}]};
function harness(responses,decisionResponses){
 const waits=[],calls=[],audit=[],states=new Map(),decisions=[];let vu=1,now=Date.parse('2026-12-09T00:00:00Z');
 class Metric{add(){}}
 const ctx={__ENV:{BASE_URL:'http://localhost:4173',COLLECT_STATE_URL:'http://127.0.0.1:4000',COLLECT_STATE_TOKEN:'fixture',VUS:'2',DURATION_SECONDS:'60',COLLECT_MIN_INTERVAL_SECONDS:'10',COLLECT_MAX_INTERVAL_SECONDS:'10',LIKE_EVERY:'0',RECOMMEND_EVERY:'0'},
  Counter:Metric,Trend:Metric,Rate:Metric,isNemotron:()=>Boolean(decisionResponses),origin:x=>x,dataset:()=>({groups:[{reader:{reader_key:'r',origin_persona_id:'p'},sessions:[{clicks:[]}]}]}),open:()=> '{}',createCollectionObserver,validFeed,ackState,
  Date:class extends Date{static now(){return now;}},check:()=>true,sleep:s=>{waits.push(s);},console:{log:s=>audit.push(JSON.parse(s))},
  execution:{vu:{get idInTest(){return vu;}},test:{abort:reason=>{throw new Error('ABORT:'+reason);}}},
  http:{request:(method,url,body)=>{calls.push({method,url,body});const next=responses.shift();assert.ok(next,'unexpected extra request');return next;},
   post:(url,body)=>{const s=JSON.parse(body);if(url.includes('/decision/')){decisions.push(s);return response(200,decisionResponses.shift());}states.set(vu,s);return response(200,{revision:s.revision+1});},get:()=>response(200,{}),cookieJar:()=>({set(){},cookiesForURL:()=>({news_reader:['stable-cookie']})})},
  interestCategories:()=>['sports'],nextVisitAt:t=>t+10000,interestClicks:()=>({eligible:1,selected:[],requested:0,shortfall:0}),viewedArticles:items=>decisionResponses?items:[]};
 if(decisionResponses)ctx.__ENV.COLLECT_SELECTION='llm';
 const api=runInNewContext(collectorSource()+'\n;({requestWithRetry,deliver,iteration,observer,setState(value){state=value;},getState(){return state;}})',ctx);
 api.observer.initialize();
 return {api,waits,calls,audit,states,decisions,setVu:n=>{vu=n;},advance:ms=>{now+=ms;}};
}

test('collector drops an unpaid deferred view and fetches fresh impressions the next day',()=>{
 const id='00000000-0000-7000-8000-000000000001',until=Date.parse('2026-12-10T00:00:00Z');
 const visit=impression=>[response(200,{reader_id:id}),response(200,{reader_id:id}),response(200,{...feed,reader_id:id,collection_enabled:true,items:[{...feed.items[0],impression_id:impression}]})];
 const h=harness([...visit('old'),...visit('fresh')],[{status:'deferred',reason:'daily_budget',until,refresh_view:true},{status:'deferred',reason:'concurrency_limit',until:until+15000,refresh_view:true}]);
 h.api.setState({revision:0,reader_id:id,cookies:{news_reader:'stable-cookie'},next_at:0,queue:null,pending:null,visits:0,clicks:0,seen:{},liked:[]});
 h.api.iteration({run_id:'run'});assert.equal(h.api.getState().decision_view,null);assert.equal(h.api.getState().queue,null);
 h.advance(86400000);h.api.iteration({run_id:'run'});
 assert.equal(h.decisions[0].articles[0].impression_id,'old');assert.equal(h.decisions[1].articles[0].impression_id,'fresh');
 const feeds=h.calls.filter(c=>c.url.endsWith('/api/v1/news/feed'));
 assert.equal(feeds.length,2);
 for(const call of feeds){assert.equal(call.method,'POST');assert.deepEqual(JSON.parse(call.body),{sort_by:'recommended'});}
 assert.equal(h.calls.filter(c=>c.url.endsWith('/events')).length,0);
});
test('regular collector requests only recommended candidates, including feed retries',()=>{
 const id='00000000-0000-7000-8000-000000000001';
 const h=harness([response(200,{reader_id:id}),response(200,{reader_id:id}),response(503),response(503),response(200,{...feed,reader_id:id,collection_enabled:true})]);
 h.api.setState({revision:0,reader_id:id,cookies:{news_reader:'stable-cookie'},next_at:0,queue:null,pending:null,visits:0,clicks:0,seen:{},liked:[]});
 h.api.iteration({run_id:'run'});
 const feeds=h.calls.filter(c=>c.url.endsWith('/api/v1/news/feed'));
 assert.equal(feeds.length,3);
 for(const call of feeds){assert.equal(call.method,'POST');assert.deepEqual(JSON.parse(call.body),{sort_by:'recommended'});}
 assert.deepEqual(JSON.parse(JSON.stringify(h.audit.find(r=>r.kind==='feed').filter)),{sort_by:'recommended'});
 assert.equal(h.api.getState().visits,1);
});
test('fifth transient failure followed by sixth success returns only the ACK-confirmed feed',()=>{
 const good={...feed,collection_enabled:true,items:[{...feed.items[0],impression_id:'new-impression'}]};
 const h=harness([...Array(5).fill(response(200,feed)),response(200,good)]);
 assert.equal(h.api.requestWithRetry('POST','/feed','{}','news/feed','reader').json().items[0].impression_id,'new-impression');
 assert.equal(h.calls.length,6);assert.deepEqual(h.waits,[1,2,4,8,16]);
});
test('authentication, mismatched reader and unmarked collection disable do not retry',()=>{
 for(const r of [response(403,{error:'FORBIDDEN'}),response(200,{...feed,collection_retryable:false})]){
  const h=harness([r]);assert.equal(h.api.requestWithRetry('POST','/feed','{}','news/feed','reader'),r);assert.equal(h.calls.length,1);
 }
 const h=harness([response(200,{...feed,reader_id:'other'})]);assert.throws(()=>h.api.requestWithRetry('POST','/feed','{}','news/feed','reader'),/ABORT:retry_reader_identity_verified/);assert.equal(h.calls.length,1);
});
test('same event payload survives five failures and duplicate ACK on the sixth attempt',()=>{
 const h=harness([...Array(5).fill(response(503)),response(200,{results:[{event_id:'event',status:'duplicate'}]})]);
 h.api.setState({revision:0,reader_id:'reader',pending:{event:{event_id:'event',event_type:'exposure'}},cursor:0,exposures:0});
 h.api.deliver(0,{},{});assert.equal(h.api.getState().pending,null);assert.equal(h.api.getState().exposures,1);
 assert.equal(new Set(h.calls.map(c=>c.body)).size,1);assert.equal(h.calls.length,6);
});

test('exhausted event burst recovers with duplicate ACK and advances cursor once',()=>{
 const h=harness([...Array(6).fill(response(503)),response(200,{results:[{event_id:'event',status:'duplicate'}]})]);
 h.api.setState({revision:0,reader_id:'reader',pending:{event:{event_id:'event',event_type:'exposure'}},queue:[{}],cursor:0,exposures:0});
 assert.throws(()=>h.api.deliver(0,{},{}),/VISIT_DEFERRED/);
 assert.equal(h.api.getState().pending.event.event_id,'event');assert.equal(h.api.getState().cursor,0);
 h.api.deliver(0,{},{});assert.equal(h.api.getState().cursor,1);assert.equal(h.api.getState().pending,null);
 assert.equal(new Set(h.calls.map(c=>c.body)).size,1);
 assert.equal(h.audit.filter(r=>r.kind==='event_unconfirmed').length,1);
 assert.equal(h.audit.filter(r=>r.kind==='event_ack').length,1);
});

test('lost first issuance cannot automatically create another reader after deferral',()=>{
 const h=harness([response(0)]);
 h.api.setState({revision:0,reader_id:null,cookies:{},next_at:0,queue:null,pending:null,visits:0,clicks:0,seen:{},liked:[]});
 h.api.iteration({run_id:'run'});assert.equal(h.calls.length,1);
 assert.equal(h.api.getState().identity_issuance_pending,true);
 h.advance(301000);
 assert.throws(()=>h.api.iteration({run_id:'run'}),/anonymous_issuance_requires_reconciliation/);
 assert.equal(h.calls.length,1);
});
test('six failed reader requests defer only that reader and another reader completes',()=>{
 const id='00000000-0000-7000-8000-000000000001';
 const bad=Array(6).fill(response(503));
 const good=[response(200,{reader_id:id}),response(200,{reader_id:id}),response(200,{...feed,reader_id:id,collection_enabled:true})];
 const h=harness([...bad,...good,...good]);
 const fresh=()=>({revision:0,reader_id:id,cookies:{news_reader:'stable-cookie'},next_at:0,queue:null,pending:null,visits:0,clicks:0,seen:{},liked:[]});
 h.api.setState(fresh());h.api.iteration({run_id:'run'});
 const deferred=h.api.getState();assert.equal(deferred.visits,0);assert.equal(deferred.next_at,Date.parse('2026-12-09T00:05:00Z'));assert.equal(deferred.deferred_visit.failures,1);
 h.setVu(2);h.api.setState(fresh());h.api.iteration({run_id:'run'});assert.equal(h.api.getState().visits,1);
 h.advance(301000);h.setVu(1);h.api.setState(deferred);h.api.iteration({run_id:'run'});assert.equal(h.api.getState().visits,1);assert.equal(h.api.getState().deferred_visit,null);
 assert.equal(h.audit.filter(r=>r.kind==='visit_deferred').length,1);assert.equal(h.audit.filter(r=>r.kind==='visit_recovered').length,1);
});
