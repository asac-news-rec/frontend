import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {createDevServer} from '../../.local/server/dev-http.js';
import {browseSession,observeScreen} from '../../scripts/browser-reader-session.mjs';

test('actual UI creates acknowledged exposure/open/close; browser state preserves reader across visits',async t=>{
 let browser;t.after(async()=>browser?.close());
 const listen=async server=>{server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));return `http://127.0.0.1:${server.address().port}`;};
 const records=[];let issued=0,rejectEvents=false;const sorts=[];
 const logging=await listen(createServer(async(req,res)=>{
  const chunks=[];for await(const b of req)chunks.push(b);const body=JSON.parse(Buffer.concat(chunks));const rows=body.records??body.events;
  if(req.url==='/events')records.push(...rows);
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({results:rows.map(r=>({...('event_id' in r?{event_id:r.event_id}:{impression_id:r.impression_id}),status:rejectEvents&&req.url==='/events'?'rejected':'accepted'}))}));
 }));
 const articles=Array.from({length:12},(_,i)=>({article_id:'a'+i,title:'AI 기술 가상 기사 '+i,summary:'인공지능 관심 독자를 위한 가상 요약',category:'IT',published_at:new Date().toISOString(),is_synthetic:true,is_liked:false}));
 const backend=await listen(createServer(async(req,res)=>{
  let payload;const chunks=[];for await(const c of req)chunks.push(c);
  if(req.url==='/api/v1/user/anonymous'){
   let id=req.headers.cookie?.match(/news_reader=([^;]+)/)?.[1];if(!id){issued++;id=`019a0000-0000-7000-8000-${String(issued).padStart(12,'0')}`;res.setHeader('Set-Cookie',`news_reader=${id}; Path=/; HttpOnly`);}payload={reader_id:id};
  }else if(req.url==='/api/v1/category')payload={category_list:['IT']};
  else if(req.url==='/api/v1/news/feed'){sorts.push(JSON.parse(Buffer.concat(chunks)).sort_by);payload={request_id:randomUUID(),served_at:new Date().toISOString(),items:articles.map((a,i)=>({...a,impression_id:randomUUID(),position:i+1})),next_cursor:null};}
  else {const a=articles.find(a=>req.url===`/api/v1/news/${a.article_id}`);if(!a){res.writeHead(404);res.end('{}');return;}payload={request_id:randomUUID(),served_at:new Date().toISOString(),content:{...a,paragraphs:Array.from({length:20},()=> '실제 브라우저에서 읽는 가상 AI 기사 본문입니다. '.repeat(8))}};}
  res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(payload));
 }));
 const reserve=createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');const port=reserve.address().port;await new Promise(r=>reserve.close(r));const url=`http://127.0.0.1:${port}`;
 const web=createDevServer({root:fileURLToPath(new URL('../../',import.meta.url)),origin:url,backendBaseUrl:backend,logging:{url:logging,token:randomUUID()}});web.listen(port,'127.0.0.1');await once(web,'listening');t.after(()=>new Promise(r=>web.close(r)));
 browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHANNEL?{channel:process.env.PLAYWRIGHT_CHANNEL}:{})});
 let storage,identity;const audit=[];
 for(let visit=0;visit<2;visit++){
  const context=await browser.newContext({viewport:{width:1280,height:900},storageState:storage});
  try{
   const page=await context.newPage();let step=0;
   const result=await browseSession({page,url,persona:{persona:'AI 관심 독자'},expectedReader:identity,maxSteps:4,pause:()=>page.waitForTimeout(400),audit:r=>audit.push(r),choose:async({screen})=>{
    step++;if(step===1){assert.equal(screen.kind,'list');assert(screen.targets.length<12);assert(!screen.targets.some(t=>t.article_id==='a11'));return {action:'click',target:screen.targets.find(t=>t.kind==='article').index,seconds:2,reason:'AI 관심'};}
    if(step===2){assert.equal(screen.kind,'detail');return {action:'scroll',target:null,seconds:2,reason:'본문 읽기'};}
    if(step===3)return {action:'back',target:null,seconds:2,reason:'다른 기사 탐색'};
    return {action:'leave',target:null,seconds:2,reason:'방문 종료'};
   }});
   assert(result.events>0);identity=result.reader_id;storage=await context.storageState();
  }finally{await context.close();}
 }
 assert.equal(issued,1);assert(sorts.filter(s=>s==='recommended').length>=2);
 for(const kind of ['exposure','article_open','article_close'])assert(records.some(r=>r.event_type===kind),kind);
 assert(audit.filter(r=>r.kind==='session_events').every(r=>r.events.every(e=>e.status==='accepted')));
 await t.test('reader mismatch stops before any model call',async()=>{
  const context=await browser.newContext({storageState:storage});let calls=0;
  try{await assert.rejects(browseSession({page:await context.newPage(),url,persona:{persona:'AI'},expectedReader:'wrong-reader',choose:async()=>{calls++;},ackTimeout:500}),/READER_CHANGED/);assert.equal(calls,0);}
  finally{await context.close();}
 });
 await t.test('rejected event ACK cannot be reported as a successful visit',async()=>{
  rejectEvents=true;const context=await browser.newContext({storageState:storage});
  try{await assert.rejects(browseSession({page:await context.newPage(),url,persona:{persona:'AI'},choose:async()=>({action:'leave',target:null,seconds:2,reason:'종료'}),ackTimeout:500,pause:()=>new Promise(r=>setTimeout(r,400))}),/UNCONFIRMED/);}
  finally{rejectEvents=false;await context.close();}
 });
 const context=await browser.newContext();try{
  const page=await context.newPage();await page.setContent('<main><a class="card" data-article="hidden" style="display:none">숨김</a><a class="card" data-article="off" style="position:absolute;top:5000px">화면 밖</a></main>');assert.deepEqual((await observeScreen(page)).targets,[]);
 }finally{await context.close();}
});
