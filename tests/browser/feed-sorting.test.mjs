import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {createDevServer} from '../../.local/server/dev-http.js';

test('다섯 정렬·분류·커서·오류 복구와 늦은 응답을 실제 화면과 프록시로 검증한다',async t=>{
 let browser,release;
 t.after(async()=>{release?.();await browser?.close();});
 const listen=async server=>{
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
 };
 const calls=[],identityCalls=[],feedCookies=[];let nextStatus=200,firstStatus=200,empty=false,held=null,serial=0;
 const article=(id)=>({article_id:id,title:id,summary:'가상 테스트 기사',category:'경제',subcategory:'증권',
  published_at:'2026-12-01T00:00:00Z',is_synthetic:true,is_liked:false});
 const cursorFor=body=>body.sort_by==='latest'?{published_at:'2026-12-01T00:00:00Z',article_id:'last',returned_count:12}:
  body.sort_by==='recommended'?'opaque+/recommendation==':{sort_by:body.sort_by,snapshot_at:'2026-12-01T09:00:00+09:00',rank_position:27,returned_count:12,category:body.category??null,subcategory:body.subcategory??null};
 const backend=await listen(createServer(async(req,res)=>{
  let payload,status=200;
  if(req.url==='/api/v1/user/anonymous'){
   identityCalls.push(req.headers.cookie??'');
   res.setHeader('Set-Cookie','news_reader=test-only; Path=/; HttpOnly');
   payload={reader_id:'019a0000-0000-7000-8000-000000000001'};
  }else if(req.url==='/api/v1/category')payload={category_list:['경제','사회']};
  else if(req.url==='/api/v1/subcategory')payload={sub_category_list:['증권']};
  else if(req.url==='/api/v1/news/feed'){
   let raw='';for await(const chunk of req)raw+=chunk;
   const body=JSON.parse(raw);calls.push(body);
   feedCookies.push(req.headers.cookie??'');
   const id=++serial;
   status=body.cursor?nextStatus:firstStatus;
   payload={request_id:`request-${id}`,served_at:'2026-12-01T00:05:00Z',
    items:empty?[]:Array.from({length:body.cursor?2:12},(_,i)=>({...article(`${body.sort_by}-${body.cursor?'next':'first'}-${id}-${i}`),impression_id:`imp-${id}-${i}`,position:(body.cursor?13:1)+i})),
    next_cursor:empty||body.cursor?null:cursorFor(body)};
   if(held&&held.next===Boolean(body.cursor)&&held.sort===body.sort_by){const gate=held;held=null;gate.started();await gate.wait;}
  }else if(req.url?.startsWith('/api/v1/news/'))payload={request_id:'detail',served_at:'2026-12-01T00:05:00Z',content:{...article(decodeURIComponent(req.url.split('/').pop())),paragraphs:['본문']}};
  else status=404;
  res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(payload??{}));
 }));
 const reserve=createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');const port=reserve.address().port;await new Promise(r=>reserve.close(r));
 const origin=`http://127.0.0.1:${port}`;
 const web=createDevServer({root:fileURLToPath(new URL('../../',import.meta.url)),origin,backendBaseUrl:backend});
 web.listen(port,'127.0.0.1');await once(web,'listening');t.after(()=>new Promise(r=>web.close(r)));
 browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHANNEL?{channel:process.env.PLAYWRIGHT_CHANNEL}:{})});
 const page=await browser.newPage({viewport:{width:1280,height:800}});page.setDefaultTimeout(10000);
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 const ready=async sort=>{
  await page.waitForFunction(sort=>document.querySelector('#results')?.getAttribute('aria-busy')==='false'&&document.querySelector('a.card')?.getAttribute('data-article')?.startsWith(sort+'-first'),sort);
 };
 const choose=async sort=>{await page.locator('#feed-sort').focus();await page.locator('#feed-sort').selectOption(sort);await ready(sort);};
 const hold=(sort,next)=>{
  let started;const arrived=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Held request not received: '+sort+' next='+next)),10000);started=()=>{clearTimeout(timer);resolve();};});
  held={sort,next,started,wait:new Promise(r=>release=r)};return arrived;
 };
 await page.goto(origin);await ready('latest');
 assert.equal(await page.getByLabel('정렬 기준').inputValue(),'latest');
 assert.deepEqual(calls.at(-1),{sort_by:'latest'});
 await page.getByRole('button',{name:'경제',exact:true}).click();await ready('latest');
 await page.getByLabel('소분류').selectOption('증권');await ready('latest');
 for(const sort of ['popular','likes','trending','recommended','latest']){
  await choose(sort);
  const first=calls.at(-1);assert.deepEqual(first,{sort_by:sort,category:'경제',subcategory:'증권'});
  assert.equal(await page.locator('#feed-sort').evaluate(el=>el===document.activeElement),true);
  await page.locator('#more').dispatchEvent('click');
  await page.getByText('모든 기사를 확인했어요.',{exact:true}).waitFor();
  assert.equal(await page.locator('a.card').count(),14);
  assert.deepEqual(calls.at(-1),{...first,cursor:cursorFor(first)});
  const count=calls.length;
  await page.evaluate(()=>window.dispatchEvent(new Event('scroll')));
  await page.evaluate(()=>new Promise(requestAnimationFrame));assert.equal(calls.length,count);
 }
 await choose('recommended');
 await page.getByRole('button',{name:'사회',exact:true}).click();await ready('recommended');
 assert.deepEqual(calls.at(-1),{sort_by:'recommended',category:'사회'});
 const beforeDetail=calls.length;
 await page.locator('a.card').first().click();await page.locator('.article-body').waitFor();
 await page.locator('article .back').first().click();await ready('recommended');
 assert.equal(await page.locator('#feed-sort').inputValue(),'recommended');assert.equal(calls.length,beforeDetail);


 // 503 keeps both visible articles and the exact cursor; manual retry uses it again.
 await choose('popular');const before=await page.locator('a.card').evaluateAll(nodes=>nodes.map(n=>n.dataset.article));
 nextStatus=503;await page.locator('#more').dispatchEvent('click');await page.locator('#pagination [role=alert]').waitFor();
 const failed=calls.at(-1);
 assert.deepEqual(await page.locator('a.card').evaluateAll(nodes=>nodes.map(n=>n.dataset.article)),before);
 assert.match(await page.locator('#pagination').innerText(),/잠시 후 다시 시도/);
 nextStatus=200;await page.locator('#more').dispatchEvent('click');await page.getByText('모든 기사를 확인했어요.',{exact:true}).waitFor();
 assert.deepEqual(calls.at(-1),failed);


 // 410 resets the list once, keeping selected sort and category.
 for(const sort of ['likes','recommended']){
  await choose(sort);nextStatus=410;const count=calls.length;
  await page.locator('#sentinel').scrollIntoViewIfNeeded();await page.locator('.feed-notice').waitFor();await ready(sort);
  await page.locator('#sentinel').scrollIntoViewIfNeeded();await page.evaluate(()=>new Promise(requestAnimationFrame));
  assert.equal(calls.length,count+2);
  assert.deepEqual(calls.at(-1),{sort_by:sort,category:'사회'});
  assert.equal(await page.locator('a.card').count(),12);nextStatus=200;
 }

 // Failed recovery discards expired content, retains the explanation, and retries without a cursor.
 await choose('likes');nextStatus=410;firstStatus=503;
 const recoveryStart=calls.length;
 await page.locator('#more').dispatchEvent('click');
 await page.getByRole('heading',{name:'잠시 연결이 어려워요'}).waitFor();
 assert.equal(calls.length,recoveryStart+2);
 assert.equal(await page.locator('a.card').count(),0);
 assert.equal(await page.locator('#more').count(),0);
 assert.match(await page.locator('.feed-notice').innerText(),/기사와 순서가 달라질 수/);
 firstStatus=200;nextStatus=200;await page.locator('#retry').click();await ready('likes');
 assert.deepEqual(calls.at(-1),{sort_by:'likes',category:'사회'});
 assert.equal(await page.locator('.feed-notice').count(),0);
 await page.locator('#sentinel').scrollIntoViewIfNeeded();
 await page.getByText('모든 기사를 확인했어요.',{exact:true}).waitFor();

 // Changing filters after recovery restores automatic paging independently of the notice text.
 await choose('recommended');nextStatus=410;
 await page.locator('#more').dispatchEvent('click');await page.locator('.feed-notice').waitFor();await ready('recommended');
 nextStatus=200;
 await page.getByRole('button',{name:'경제',exact:true}).click();await ready('recommended');
 assert.equal(await page.locator('.feed-notice').count(),0);
 await page.locator('#sentinel').scrollIntoViewIfNeeded();await page.getByText('모든 기사를 확인했어요.',{exact:true}).waitFor();
 await page.getByRole('button',{name:'사회',exact:true}).click();await ready('recommended');

 // A late first page must not replace the newly selected sort.
 const arrived=hold('trending',false);
 await page.locator('#feed-sort').selectOption('trending');await arrived;
 await choose('latest');const late=page.waitForResponse(r=>r.url().endsWith('/news/feed')&&r.request().postDataJSON().sort_by==='trending');
 release();await (await late).finished();await page.evaluate(()=>new Promise(requestAnimationFrame));await ready('latest');

 // Neither a late next page nor its errors may mutate the new list.
 for(const status of [200,410,503]){

  await choose('popular');nextStatus=status;const arrived=hold('popular',true);
  await page.locator('#more').dispatchEvent('click');await arrived;await choose('latest');
  const late=page.waitForResponse(r=>r.url().endsWith('/news/feed')&&r.request().postDataJSON().sort_by==='popular');
  release();await late;await page.evaluate(()=>new Promise(requestAnimationFrame));
  await ready('latest');assert.equal(await page.locator('a.card').count(),12);assert.equal(await page.locator('.feed-notice').count(),0);
  nextStatus=200;
 }

 // Refresh resets the cursor, retains conditions, and separates empty/error states.
 empty=true;await page.locator('#refresh').click();await page.getByRole('heading',{name:'아직 준비된 기사가 없어요'}).waitFor();
 assert.deepEqual(calls.at(-1),{sort_by:'latest',category:'사회'});assert.equal(await page.locator('#more').count(),0);
 empty=false;firstStatus=503;await page.locator('#refresh').click();await page.getByRole('heading',{name:'잠시 연결이 어려워요'}).waitFor();
 firstStatus=200;await page.locator('#retry').click();await ready('latest');
 // Real IntersectionObserver triggers the next page without pressing More.
 await page.locator('#sentinel').scrollIntoViewIfNeeded();await page.getByText('모든 기사를 확인했어요.',{exact:true}).waitFor();
 assert.equal(await page.locator('a.card').count(),14);
 await page.setViewportSize({width:375,height:812});await choose('likes');
 assert(await page.getByLabel('정렬 기준').isVisible());
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
 if(process.env.FEED_SCREENSHOT)await page.screenshot({path:process.env.FEED_SCREENSHOT,fullPage:false});
 // A fresh browser context has no reader cookie. Bootstrap precedes feed requests, including an empty recommendation.
 const fresh=await browser.newContext();const newcomer=await fresh.newPage();
 const issuedBefore=identityCalls.length;
 await newcomer.goto(origin);await newcomer.locator('a.card').first().waitFor();
 assert.equal(identityCalls.length,issuedBefore+1);assert.equal(identityCalls.at(-1),'');
 assert.equal(feedCookies.at(-1),'news_reader=test-only');
 empty=true;await newcomer.getByLabel('정렬 기준').selectOption('recommended');
 await newcomer.getByRole('heading',{name:'아직 준비된 기사가 없어요'}).waitFor();
 assert.equal(feedCookies.at(-1),'news_reader=test-only');
 assert.equal(identityCalls.length,issuedBefore+1);
 assert.deepEqual(calls.at(-1),{sort_by:'recommended'});
 assert.equal(await newcomer.locator('#more').count(),0);
 assert.equal(await newcomer.locator('#results').getAttribute('aria-live'),'polite');
 assert.equal(await newcomer.locator('#results').getAttribute('aria-busy'),'false');
 await fresh.close();empty=false;
 assert.deepEqual(errors,[]);
});
