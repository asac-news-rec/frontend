// Real k6 + actual Node cookie/proxy code, with strict in-memory HTTP fixtures.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomUUID,createHmac} from 'node:crypto';
import {spawn} from 'node:child_process';
import {mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createDevServer} from '../../.local/server/dev-http.js';
import {interestReport} from '../../scripts/logging-load/interest-report.mjs';

test('k6 maintains reader cookies, replays lost ACK unchanged, and stops on collection outage',{skip:!process.env.K6_BIN,timeout:90000},async t=>{
 const root=resolve('.');
 const dir=await mkdtemp(resolve('data/k6-integration-'));
 const patterns=resolve(dir,'patterns.json'),mapping=resolve(dir,'mapping.json');
 await writeFile(patterns,JSON.stringify({metadata:{run_id:'fixture'},sessions:[{session_key:'s',reader_key:'r',offered_article_keys:['a'],clicks:[{article_key:'a'}]}]}));
 await writeFile(mapping,JSON.stringify({run_id:'fixture',readers:[{reader_key:'r',origin_persona_id:'synthetic-tech'}],articles:[{article_key:'a'}]}));
 const listen=async server=>{server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));return `http://127.0.0.1:${server.address().port}`;};
 const token=randomUUID(),secret=randomUUID(),simulatorToken='fixture-simulator-token-1234567890';let issued=0,lose=true,unavailable=false,duplicate=0,expectedSource='browser';
 const offered=new Map(),actions=new Map(),feedReaders=[],likes=new Set();
 const categories=['테크·과학','스포츠','문화','사회','건강'];
 let likeRequests=0,likeFailure=false,alreadyLiked=false,recommendationEmpty=false,recommendationUnavailable=false;
 const sign=id=>createHmac('sha256',secret).update(id).digest('hex');
 const decode=req=>{const value=/news_reader=([^;]+)/.exec(req.headers.cookie||'')?.[1];if(!value)return null;const [id,sig]=value.split('.');return sign(id)===sig?id:null;};
 const reply=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
 const logging=await listen(createServer(async(req,res)=>{
  assert.equal(req.headers.authorization,'Bearer '+token);
  const chunks=[];for await(const c of req)chunks.push(c);const body=JSON.parse(Buffer.concat(chunks));
  if(req.url==='/internal/served'){
   if(unavailable)return reply(res,503,{});
   for(const row of body.records)offered.set(row.impression_id,row);
   return reply(res,200,{results:body.records.map(r=>({impression_id:r.impression_id,status:'accepted'}))});
  }
  assert.equal(req.url,'/events');assert.equal(req.headers['x-news-source'],expectedSource);
  const results=body.events.map(e=>{
   assert.equal(offered.get(e.impression_id)?.reader_id,req.headers['x-news-reader']);
   const old=actions.get(e.event_id);if(old){assert.deepEqual(old,e);duplicate++;}else actions.set(e.event_id,e);
   return {event_id:e.event_id,status:old?'duplicate':'accepted'};
  });
  if(lose){lose=false;return reply(res,503,{});} // Stored, but ACK is lost to the client.
  reply(res,200,{results});
 }));
 const backend=await listen(createServer(async(req,res)=>{
  if(req.url==='/api/v1/category')return reply(res,200,{category_list:categories});
  let id=decode(req);
  if(req.url==='/api/v1/user/anonymous'){
   if(!id){id=`019a0000-0000-7000-8000-${String(++issued).padStart(12,'0')}`;res.setHeader('Set-Cookie',`news_reader=${id}.${sign(id)}; Path=/; HttpOnly`);}
   return reply(res,200,{reader_id:id});
  }
  if(!id)return reply(res,401,{});
  if(/^\/api\/v1\/news\/fixture-article-\d\/like$/.test(req.url)){
   assert.equal(req.method,'PUT');likeRequests++;
   if(likeFailure)return reply(res,503,{});
   const changed=!alreadyLiked&&!likes.has(id);likes.add(id);
   return reply(res,200,{article_id:req.url.split('/')[4],is_liked:true,changed});
  }
  assert.equal(req.url,'/api/v1/news/feed');feedReaders.push(id);
  const chunks=[];for await(const c of req)chunks.push(c);
  const filters=JSON.parse(Buffer.concat(chunks).toString());
  assert.equal(req.method,'POST');assert.deepEqual(filters,{sort_by:'recommended'});
  if(recommendationUnavailable)return reply(res,503,{});
  if(recommendationEmpty)return reply(res,200,{request_id:randomUUID(),served_at:new Date().toISOString(),next_cursor:null,items:[]});
  // The server offers mixed categories; interest selection must happen client-side.
  reply(res,200,{request_id:randomUUID(),served_at:new Date().toISOString(),next_cursor:null,items:categories.map((category,i)=>({article_id:'fixture-article-'+i,category,title:'fixture 기사',impression_id:randomUUID(),position:i+1,model_version:'fixture-model',score:0.5}))});
 }));
 const reserve=createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');const port=reserve.address().port;await new Promise(r=>reserve.close(r));
 const base=`http://127.0.0.1:${port}`;
 const web=createDevServer({root,origin:base,backendBaseUrl:backend,logging:{url:logging,token,simulatorToken}});
 web.listen(port,'127.0.0.1');await once(web,'listening');t.after(()=>new Promise(r=>web.close(r)));
 const run=async(name,visits,mode='smoke',selection='rank',likeEvery='0',overrides={})=>{
  const summary=resolve(dir,name+'.json');
  const auditPath=resolve(dir,name+'-audit.jsonl');
  const child=spawn(process.env.K6_BIN,['run','--quiet','--log-format','raw','--console-output',auditPath,'scripts/logging-load/browser-flow.k6.js'],{env:{...process.env,BASE_URL:base,PATTERNS:patterns,MAPPING:mapping,VUS:selection==='interest'?'1':'2',VISITS:String(visits),MODE:mode,RATE:'2',DURATION_SECONDS:'2',MAX_VUS:selection==='interest'?'1':'2',SELECTION:selection,LIKE_EVERY:likeEvery,RECOMMEND_EVERY:'0',PAUSE_MS:'0',VISIT_PAUSE_MS:'0',SUMMARY_PATH:summary,AUDIT:selection==='interest'?'1':'0',K6_NO_USAGE_REPORT:'true',...overrides},stdio:['ignore','pipe','pipe']});
  let output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
  const kill=setTimeout(()=>child.kill(),45000);const [code]=await once(child,'close');clearTimeout(kill);
  const result=await readFile(summary,'utf8').catch(()=>{throw new Error(`k6 exited ${code}: ${output}`);});
  const audit=(await readFile(auditPath,'utf8')).split(/\r?\n/).filter(Boolean).map(JSON.parse);
  return {code,output,audit,summary:JSON.parse(result)};
 };
 const good=await run('success',2);assert.equal(good.code,0,good.output);
 assert.equal(issued,2);assert.equal(offered.size,20);assert.equal(actions.size,4);assert.equal(duplicate,1);
 assert.equal(new Set(feedReaders).size,2);assert.equal(good.summary.metrics.completed_visits.values.count,4);
 assert.equal(good.summary.metrics.events_duplicate.values.count,1);
 const load=await run('arrival-rate',1,'load');assert.equal(load.code,0,load.output);
 const arrivals=load.summary.metrics.completed_visits.values.count;
 assert(arrivals>=4&&arrivals<=5); // A visit on the duration boundary is scheduler-dependent.
 assert.equal(actions.size,4+arrivals);
 await writeFile(mapping,JSON.stringify({run_id:'fixture',readers:[{reader_key:'r',origin_persona_id:'synthetic-tech'}],articles:[{article_key:'a',backend_article_id:'fixture-article-0'}]}));
 const mapped=await run('mapped',1,'smoke','mapped');assert.equal(mapped.code,0,mapped.output);
 const interest=await run('interest',4,'smoke','interest');
 assert.equal(interest.code,0,interest.output);
 assert.equal(interest.summary.metrics.completed_visits.values.count,4);
 assert.equal(interest.summary.metrics.events_accepted.values.count,4);
 assert(interest.audit.some(r=>r.kind==='interest_selection'));
 assert(interest.audit.filter(r=>r.kind==='feed').every(r=>r.filter.sort_by==='recommended'&&Object.keys(r.filter).length===1&&r.items.length===5));
 assert(interest.audit.filter(r=>r.kind==='interest_selection').every(r=>r.eligible===1&&r.selected.every(i=>i.category==='테크·과학')));
 assert.equal(interest.summary.inference_verified,false);
 const withLikes=await run('likes',4,'smoke','interest','1');
 assert.equal(withLikes.code,0,withLikes.output);
 assert.equal(likeRequests,1);assert.equal(likes.size,1);
 assert.equal(withLikes.summary.metrics.likes_changed.values.count,1);
 assert.equal(withLikes.summary.metrics.events_accepted.values.count,5);
 assert.equal([...actions.values()].filter(e=>e.event_type==='like').length,1);
 const personaIds=['synthetic-tech','synthetic-sports','synthetic-culture','synthetic-society','synthetic-lifestyle'];
 await writeFile(patterns,JSON.stringify({metadata:{run_id:'fixture'},sessions:personaIds.map((_,i)=>({session_key:'s'+i,reader_key:'r'+i,offered_article_keys:['a'],clicks:[{article_key:'a'}]}))}));
 await writeFile(mapping,JSON.stringify({run_id:'fixture',readers:personaIds.map((origin_persona_id,i)=>({reader_key:'r'+i,origin_persona_id})),articles:[{article_key:'a'}]}));
 const cohort=await run('cohort-load',1,'load','interest','1',{VUS:'100',MAX_VUS:'100',RATE:'20',DURATION_SECONDS:'10',RECOMMEND_EVERY:'2'});
 assert.equal(cohort.code,0,cohort.output);
 const bindings=cohort.audit.filter(r=>r.kind==='reader_binding');
 assert.equal(new Set(bindings.map(r=>r.reader_id)).size,100);
 assert.equal(cohort.summary.metrics.issued_readers.values.count,100);
 for(const persona of personaIds)assert.equal(new Set(bindings.filter(r=>r.persona===persona).map(r=>r.reader_id)).size,20);
 for(let slot=0;slot<100;slot++){
  const visits=bindings.filter(r=>r.reader_slot===slot);
  assert(visits.length>=2);assert.equal(new Set(visits.map(r=>r.reader_id)).size,1);
 }
 const probes=cohort.audit.filter(r=>r.kind==='recommendation_snapshot');
 assert.equal(probes.filter(r=>r.phase==='baseline').length,100);
 assert.equal(probes.filter(r=>r.phase==='after_activity').length,100);
 assert(probes.every(r=>r.filter.sort_by==='recommended'&&r.filter.category===undefined&&r.model_metadata_present));
 assert(probes.filter(r=>r.phase==='after_activity').every(r=>r.interest_match_ratio===0.2));
 assert.equal(cohort.summary.metrics.likes_changed.values.count,100);
 const cohortReport=await interestReport(cohort.audit);
 assert.equal(cohortReport.all_configured_readers_observed,true);assert.equal(cohortReport.identity_conflicts,0);
 assert.equal(cohortReport.unacknowledged_events,0);assert.equal(cohortReport.totals.likes,100);
 assert(cohortReport.totals.visits_completed>=200);assert.equal(cohortReport.inference_verified,false);
 const confirmedLikes=[...actions.values()].filter(e=>e.event_type==='like').length;
 // Restore the original one-person fixture for outage/no-op tests below.
 await writeFile(patterns,JSON.stringify({metadata:{run_id:'fixture'},sessions:[{session_key:'s',reader_key:'r',offered_article_keys:['a'],clicks:[{article_key:'a'}]}]}));
 await writeFile(mapping,JSON.stringify({run_id:'fixture',readers:[{reader_key:'r',origin_persona_id:'synthetic-tech'}],articles:[{article_key:'a'}]}));
 recommendationEmpty=true;
 const beforeEmptyFeed=actions.size;
 const emptyRecommendation=await run('empty-recommendation',1,'smoke','interest','0',{RECOMMEND_EVERY:'1'});
 assert.notEqual(emptyRecommendation.code,0);assert.equal(actions.size,beforeEmptyFeed);
 const emptyProbes=emptyRecommendation.audit.filter(r=>r.kind==='recommendation_snapshot');
 assert.equal(emptyProbes.length,1);assert.equal(emptyProbes[0].returned,0);assert.equal(emptyProbes[0].interest_match_ratio,null);
 recommendationEmpty=false;recommendationUnavailable=true;
 const beforeRecommendationFailure=actions.size;
 const failedRecommendation=await run('recommendation-outage',1,'smoke','interest','0',{RECOMMEND_EVERY:'1'});
 assert.notEqual(failedRecommendation.code,0);assert.equal(actions.size,beforeRecommendationFailure);
 recommendationUnavailable=false;
 alreadyLiked=true;
 const existingLike=await run('like-already-set',2,'smoke','interest','1');
 assert.equal(existingLike.code,0,existingLike.output);
 assert.equal(existingLike.summary.metrics.likes_already_set.values.count,1);
 assert.equal(existingLike.summary.metrics.events_accepted.values.count,2);
 assert.equal([...actions.values()].filter(e=>e.event_type==='like').length,confirmedLikes);
 likeFailure=true;
 const failedLike=await run('like-failure',1,'smoke','interest','1');
 assert.notEqual(failedLike.code,0);
 assert.equal([...actions.values()].filter(e=>e.event_type==='like').length,confirmedLikes);
 unavailable=true;const before=actions.size;const bad=await run('outage',1);
 assert.notEqual(bad.code,0);assert.equal(actions.size,before);
 assert.equal(bad.summary.database_verified,false);
 // Two separate k6 processes restore the encrypted cohort and replay a lost event ACK.
 unavailable=false;likeFailure=false;alreadyLiked=false;lose=true;
 const beforeCollection=new Set(actions.keys());
 expectedSource='simulator';
 await writeFile(patterns,JSON.stringify({metadata:{run_id:'fixture'},sessions:personaIds.map((_,i)=>({session_key:'s'+i,reader_key:'r'+i,offered_article_keys:['a'],clicks:[{article_key:'a'}]}))}));
 await writeFile(mapping,JSON.stringify({run_id:'fixture',readers:personaIds.map((origin_persona_id,i)=>({reader_key:'r'+i,origin_persona_id})),articles:[{article_key:'a'}]}));
 const collect=async name=>{
  const prefix=resolve(dir,name);
  const child=spawn(process.execPath,['scripts/logging-load/collect.mjs'],{env:{...process.env,BASE_URL:base,PATTERNS:patterns,MAPPING:mapping,VUS:'5',DURATION_SECONDS:'7',COLLECT_MIN_INTERVAL_SECONDS:'1',COLLECT_MAX_INTERVAL_SECONDS:'1',COLLECT_INITIAL_SPREAD_SECONDS:'0',COLLECT_RESUME_SPREAD_SECONDS:'0',COLLECT_NIGHT_MULTIPLIER:'1',COLLECT_SLEEP_ENABLED:'0',LIKE_EVERY:'1',RECOMMEND_EVERY:'1',COLLECT_SIMULATOR_TOKEN:simulatorToken,COLLECT_STATE_DIR:resolve(dir,'collection-state'),COLLECT_STATE_KEY:Buffer.alloc(32,7).toString('base64'),COLLECT_OUTPUT_PREFIX:prefix},stdio:['ignore','pipe','pipe']});
  let output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
  const kill=setTimeout(()=>child.kill(),15000);const [code]=await once(child,'close');clearTimeout(kill);
  assert.equal(code,0,output);
  return JSON.parse(await readFile(prefix+'-state-summary.json','utf8'));
 };
 const first=await collect('collection-first'),issuedAfterFirst=issued;
 assert.equal(first.readers.length,5);assert(first.readers.every(r=>r.reader_id&&r.visits>=1));
 const second=await collect('collection-resume');
 assert.equal(second.resumed,true);assert.equal(issued,issuedAfterFirst);
 assert.deepEqual(second.readers.map(r=>r.reader_id),first.readers.map(r=>r.reader_id));
 assert(second.readers.every((r,i)=>r.visits>first.readers[i].visits));
 assert.equal(second.readers.reduce((sum,r)=>sum+r.likes,0),5);
 assert(duplicate>=2);
 const collectionEvents=[...actions].filter(([id])=>!beforeCollection.has(id)).map(([,event])=>event);
 const exposures=collectionEvents.filter(e=>e.event_type==='exposure');
 assert(exposures.length>=10);
 for(const event of exposures){
  assert.equal(event.page_type,'list');assert.equal(event.duration_ms,1000);
  assert.equal(Date.parse(event.ended_at)-Date.parse(event.event_time),1000);
 }
 for(const event of collectionEvents.filter(e=>e.event_type==='article_open')){
  const exposure=exposures.find(e=>e.impression_id===event.impression_id);
  assert(exposure,'every new collection click must follow a viewed impression');
  assert(Date.parse(event.event_time)>=Date.parse(exposure.ended_at));
 }
 assert(second.readers.every(r=>r.exposures>=r.clicks));
});
