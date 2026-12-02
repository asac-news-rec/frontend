import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,writeFileSync,readFileSync,mkdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {openCollectionState} from '../scripts/logging-load/collection-state.mjs';
import {auditCounts,verifyCollection} from '../scripts/logging-load/verify-collection.mjs';
mkdirSync(resolve('data'),{recursive:true});

test('audit counts deduplicate event retries and retain unresolved IDs',()=>{
 const event={event_id:'one',event_type:'article_open'};
 const rows=[{kind:'event_intent',event},{kind:'event_intent',event},{kind:'event_ack',event_id:'one',status:'duplicate'},
 {kind:'event_intent',event:{event_id:'two',event_type:'like'}}];
 assert.equal(auditCounts(rows).acknowledged_clicks,1);
 assert.deepEqual(auditCounts(rows).unconfirmed_ids,['two']);
});

test('post collection verifies saved identity and unfiltered recommendation against a fresh control',async()=>{
 const directory=mkdtempSync(resolve('data/post-collection-')),prefix=join(directory,'run'),key=Buffer.alloc(32,9);
 const state=openCollectionState({directory:join(directory,'state'),key,fingerprint:'test',readers:1,initialSpreadMs:0});
 const saved=state.get(0);saved.reader_id='existing';saved.cookies={news_reader:'private-cookie'};saved.visits=1;
 state.save(0,saved);writeFileSync(prefix+'-state-summary.json',JSON.stringify({...state.summary(),exit_code:0}));state.close();
 writeFileSync(prefix+'-audit.jsonl',JSON.stringify({kind:'reader_binding',reader_slot:0,reader_id:'existing',reader_key:'reader-01',persona:'synthetic-tech'}));
 writeFileSync(join(directory,'mapping.json'),JSON.stringify({readers:[{reader_key:'reader-01',origin_persona_id:'synthetic-tech'}]}));
 let requests=0;
 const server=createServer(async(req,res)=>{
  requests++;let text='';for await(const chunk of req)text+=chunk;
  const active=req.headers.cookie?.includes('news_reader=private-cookie'),id=active?'existing':'control';
  let body={reader_id:id};
  if(req.url==='/api/v1/user/anonymous'&&!active)res.setHeader('Set-Cookie','news_reader=control-cookie; Path=/');
  if(req.url==='/api/v1/news/feed'){
   assert.deepEqual(JSON.parse(text),{sort_by:'recommended'});
   body={reader_id:id,collection_enabled:true,request_id:'request',items:[{article_id:'article',category:active?'테크·과학':'스포츠',position:1}]};
  }
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify(body));
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const env={BASE_URL:`http://127.0.0.1:${server.address().port}`,COLLECT_OUTPUT_PREFIX:prefix,COLLECT_STATE_DIR:join(directory,'state'),COLLECT_STATE_KEY:key.toString('base64'),MAPPING:join(directory,'mapping.json')};
 try{
  const report=await verifyCollection(env);
  assert.equal(report.identity_checks[0].same_reader,true);
  assert.equal(report.comparisons[0].active_interest_ratio,1);assert.equal(report.comparisons[0].control_interest_ratio,0);
  assert.equal(report.personalization_verified,false);assert.equal(report.status,'api_checks_complete_features_pending');
  assert(!readFileSync(prefix+'-verification.json','utf8').includes('private-cookie'));
  const before=requests;writeFileSync(prefix+'-state-summary.json',JSON.stringify({exit_code:1,readers:[],configured_readers:1}));
  await assert.rejects(()=>verifyCollection(env),/VERIFICATION_OUTPUT_ALREADY_EXISTS/);
  assert.equal((await verifyCollection({...env,COLLECT_VERIFICATION_OUTPUT:prefix+'-failed-verification.json'})).status,'collection_failed');assert.equal(requests,before);
 }finally{server.close();server.closeAllConnections();}
});
