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

test('k6 maintains reader cookies, replays lost ACK unchanged, and stops on collection outage',{skip:!process.env.K6_BIN,timeout:90000},async t=>{
 const root=resolve('.');
 const dir=await mkdtemp(resolve('data/k6-integration-'));
 const patterns=resolve(dir,'patterns.json'),mapping=resolve(dir,'mapping.json');
 await writeFile(patterns,JSON.stringify({metadata:{run_id:'fixture'},sessions:[{session_key:'s',reader_key:'r',offered_article_keys:['a'],clicks:[{article_key:'a'}]}]}));
 await writeFile(mapping,JSON.stringify({run_id:'fixture',readers:[{reader_key:'r',origin_persona_id:'synthetic-tech'}],articles:[{article_key:'a'}]}));
 const listen=async server=>{server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));return `http://127.0.0.1:${server.address().port}`;};
 const token=randomUUID(),secret=randomUUID(),testToken=randomUUID();let issued=0,lose=true,unavailable=false,duplicate=0;
 const offered=new Map(),actions=new Map(),feedReaders=[],likes=new Set();
 let likeRequests=0,likeFailure=false,alreadyLiked=false;
 const sign=id=>createHmac('sha256',secret).update(id).digest('hex');
 const decode=req=>{const value=/news_reader=([^;]+)/.exec(req.headers.cookie||'')?.[1];if(!value)return null;const [id,sig]=value.split('.');return sign(id)===sig?id:null;};
 const reply=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
 const logging=await listen(createServer(async(req,res)=>{
  assert.equal(req.headers.authorization,'Bearer '+token);
  const chunks=[];for await(const c of req)chunks.push(c);const body=JSON.parse(Buffer.concat(chunks));
  if(req.url==='/internal/served'){
   if(unavailable)return reply(res,503,{});
   for(const row of body.records){assert.equal(typeof row.test_run_id,'string');assert.equal(row.test_purpose,'load_test');offered.set(row.impression_id,row);}
   return reply(res,200,{results:body.records.map(r=>({impression_id:r.impression_id,status:'accepted'}))});
  }
  assert.equal(req.url,'/events');assert.equal(req.headers['x-news-source'],'browser');
  const results=body.events.map(e=>{
   assert.equal(offered.get(e.impression_id)?.reader_id,req.headers['x-news-reader']);
   const old=actions.get(e.event_id);if(old){assert.deepEqual(old,e);duplicate++;}else actions.set(e.event_id,e);
   return {event_id:e.event_id,status:old?'duplicate':'accepted'};
  });
  if(lose){lose=false;return reply(res,503,{});} // Stored, but ACK is lost to the client.
  reply(res,200,{results});
 }));
 const backend=await listen(createServer(async(req,res)=>{
  if(req.url==='/api/v1/category')return reply(res,200,{category_list:['테크·과학']});
  let id=decode(req);
  if(req.url==='/api/v1/user/anonymous'){
   if(!id){id=`019a0000-0000-7000-8000-${String(++issued).padStart(12,'0')}`;res.setHeader('Set-Cookie',`news_reader=${id}.${sign(id)}; Path=/; HttpOnly`);}
   return reply(res,200,{reader_id:id});
  }
  if(!id)return reply(res,401,{});
  if(req.url==='/api/v1/news/fixture-article/like'){
   assert.equal(req.method,'PUT');likeRequests++;
   if(likeFailure)return reply(res,503,{});
   const changed=!alreadyLiked&&!likes.has(id);likes.add(id);
   return reply(res,200,{article_id:'fixture-article',is_liked:true,changed});
  }
  assert.equal(req.url,'/api/v1/news/feed');feedReaders.push(id);
  const chunks=[];for await(const c of req)chunks.push(c);
  const filters=JSON.parse(Buffer.concat(chunks).toString());
  if(filters.category!==undefined)assert.equal(filters.category,'테크·과학');
  reply(res,200,{request_id:randomUUID(),served_at:new Date().toISOString(),next_cursor:null,items:[{article_id:'fixture-article',category:'테크·과학',title:'기술 기사',impression_id:randomUUID(),position:1}]});
 }));
 const reserve=createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');const port=reserve.address().port;await new Promise(r=>reserve.close(r));
 const base=`http://127.0.0.1:${port}`;
 const web=createDevServer({root,origin:base,backendBaseUrl:backend,logging:{url:logging,token,testToken}});
 web.listen(port,'127.0.0.1');await once(web,'listening');t.after(()=>new Promise(r=>web.close(r)));
 const run=async(name,visits,mode='smoke',selection='rank',likeEvery='0',runnerToken=testToken)=>{
  const summary=resolve(dir,name+'-summary.json');
  const child=spawn(process.execPath,['scripts/logging-load/run.mjs'],{env:{...process.env,BASE_URL:base,PATTERNS:patterns,MAPPING:mapping,VUS:selection==='interest'?'1':'2',VISITS:String(visits),MODE:mode,RATE:'2',DURATION_SECONDS:'2',MAX_VUS:'2',SELECTION:selection,LIKE_EVERY:likeEvery,PAUSE_MS:'0',VISIT_PAUSE_MS:'0',TEST_OUTPUT_PREFIX:resolve(dir,name),TEST_RUN_ID:name,TEST_PURPOSE:'load_test',LOGGING_TEST_TOKEN:runnerToken,K6_NO_USAGE_REPORT:'true'},stdio:['ignore','pipe','pipe']});
  let output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
  const kill=setTimeout(()=>child.kill(),45000);const [code]=await once(child,'close');clearTimeout(kill);
  const result=await readFile(summary,'utf8').catch(()=>{throw new Error(`k6 exited ${code}: ${output}`);});
  const exclusion=JSON.parse(await readFile(resolve(dir,name+'-exclusions.json'),'utf8'));
  const audit=await readFile(resolve(dir,name+'-audit.jsonl'),'utf8');
  assert.equal(exclusion.test_run_id,name);assert.equal(exclusion.malformed_audit_lines,0);
  return {code,output,audit,exclusion,summary:JSON.parse(result)};
 };
 const unauthorized=await run('unauthorized',1,'smoke','rank','0',randomUUID());
 assert.notEqual(unauthorized.code,0);assert.equal(issued,0);assert.equal(unauthorized.exclusion.reader_ids.length,0);
 assert.equal(unauthorized.exclusion.completed,false);
 const good=await run('success',2);assert.equal(good.code,0,good.output);
 assert.equal(issued,2);assert.equal(offered.size,4);assert.equal(actions.size,4);assert.equal(duplicate,1);
 assert.equal(new Set(feedReaders).size,2);assert.equal(good.summary.metrics.completed_visits.values.count,4);
 assert.equal(good.summary.metrics.events_duplicate.values.count,1);
 assert.equal(good.exclusion.reader_ids.length,2);assert.equal(good.exclusion.event_ids.length,4);assert.equal(good.exclusion.impression_ids.length,4);
 const load=await run('arrival-rate',1,'load');assert.equal(load.code,0,load.output);
 const arrivals=load.summary.metrics.completed_visits.values.count;
 assert(arrivals>=4&&arrivals<=5); // A visit on the duration boundary is scheduler-dependent.
 assert.equal(actions.size,4+arrivals);
 const interest=await run('interest',4,'smoke','interest');
 assert.equal(interest.code,0,interest.output);
 assert.equal(interest.summary.metrics.completed_visits.values.count,4);
 assert.equal(interest.summary.metrics.events_accepted.values.count,4);
 assert.match(interest.audit,/interest_selection/);
 assert.equal(interest.summary.inference_verified,false);
 const withLikes=await run('likes',4,'smoke','interest','1');
 assert.equal(withLikes.code,0,withLikes.output);
 assert.equal(likeRequests,1);assert.equal(likes.size,1);
 assert.equal(withLikes.summary.metrics.likes_changed.values.count,1);
 assert.equal(withLikes.summary.metrics.events_accepted.values.count,5);
 assert.equal([...actions.values()].filter(e=>e.event_type==='like').length,1);
 alreadyLiked=true;
 const existingLike=await run('like-already-set',2,'smoke','interest','1');
 assert.equal(existingLike.code,0,existingLike.output);
 assert.equal(existingLike.summary.metrics.likes_already_set.values.count,1);
 assert.equal(existingLike.summary.metrics.events_accepted.values.count,2);
 assert.equal([...actions.values()].filter(e=>e.event_type==='like').length,1);
 likeFailure=true;
 const failedLike=await run('like-failure',1,'smoke','interest','1');
 assert.notEqual(failedLike.code,0);
 assert.equal(failedLike.exclusion.completed,false);assert.equal(failedLike.exclusion.reader_ids.length,1);assert.equal(failedLike.exclusion.event_ids.length,1);
 assert.equal([...actions.values()].filter(e=>e.event_type==='like').length,1);
 unavailable=true;const before=actions.size;const bad=await run('outage',1);
 assert.notEqual(bad.code,0);assert.equal(actions.size,before);
 assert.equal(bad.summary.database_verified,false);
});
