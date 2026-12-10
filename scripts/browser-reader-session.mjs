import {validateScreenAction} from './browser-reader-model.mjs';

// Only currently rendered, unobscured, half-visible controls are offered to the model.
export async function observeScreen(page){
 return page.evaluate(()=>{
  const visible=el=>{
   const r=el.getBoundingClientRect(),s=getComputedStyle(el);
   const w=Math.max(0,Math.min(r.right,innerWidth)-Math.max(r.left,0)),h=Math.max(0,Math.min(r.bottom,innerHeight)-Math.max(r.top,0));
   if(s.visibility!=='visible'||s.display==='none'||Number(s.opacity)===0||!r.width||!r.height||w*h/(r.width*r.height)<.5)return false;
   const top=document.elementFromPoint(Math.max(0,r.left)+w/2,Math.max(0,r.top)+h/2);
   return top!==null&&(el.contains(top)||top.contains(el));
  };
  const detail=!!document.querySelector('article.article-page');
  const nodes=[...document.querySelectorAll(detail?'a.back, .article-page .like-button:not([disabled])':'a.card[data-article], #more:not([disabled])')];
  const targets=nodes.map((el,index)=>({el,index})).filter(({el})=>visible(el)).slice(0,8).map(({el,index})=>({index,label:el.innerText.slice(0,900),article_id:el.getAttribute('data-article'),kind:el.matches('a.card')?'article':el.matches('.like-button')?'like':el.matches('a.back')?'back':'more',pressed:el.getAttribute('aria-pressed')}));
  const text=[...document.querySelectorAll(detail?'.article-page h1,.article-summary,.article-body p':'main h1, main h2, #sentinel')].filter(visible).map(el=>el.innerText).join('\n').slice(0,7000);
  return {kind:detail?'detail':'list',text,targets,at_bottom:scrollY+innerHeight>=document.documentElement.scrollHeight-5};
 });
}

// Observe the application's own requests; never synthesize behavior POSTs.
export function monitorEvents(page){
 const events=new Map(),tasks=new Set();let identity=null,enabled=false,identityChanged=false;
 const track=task=>{tasks.add(task);task.finally(()=>tasks.delete(task));};
 const onRequest=request=>{
  if(new URL(request.url()).pathname!=='/api/behavior/events'||request.method()!=='POST')return;
  try{for(const e of request.postDataJSON().events??[])if(e.event_id&&!events.has(e.event_id))events.set(e.event_id,{event_id:e.event_id,event_type:e.event_type,status:'unconfirmed'});}catch{}
 };
 const onResponse=response=>track((async()=>{
  try{
   const path=new URL(response.url()).pathname;
   if(path==='/api/behavior/session'&&response.ok()){
    const body=await response.json();if(identity&&identity!==body.reader_id)identityChanged=true;identity=body.reader_id;
   }
   if(path==='/api/behavior/status'&&response.ok())enabled=(await response.json()).enabled===true;
   if(path!=='/api/behavior/events'||!response.ok())return;
   const body=await response.json();
   for(const ack of body.results??[]){const e=events.get(ack.event_id);if(e&&['accepted','duplicate','rejected'].includes(ack.status)&&!['accepted','duplicate'].includes(e.status))e.status=ack.status;}
  }catch{}
 })());
 page.on('request',onRequest);page.on('response',onResponse);
 return {events,get identity(){return identity;},get enabled(){return enabled;},get identityChanged(){return identityChanged;},async settle(){await Promise.all([...tasks]);},close(){page.off('request',onRequest);page.off('response',onResponse);}};
}

export async function browseSession({page,url,persona,choose,expectedReader=null,history=[],maxSteps=8,ackTimeout=15000,pause=ms=>page.waitForTimeout(ms),audit=()=>{},checkpoint=async()=>{},stopping=()=>false}){
 const origin=new URL(url).origin,monitor=monitorEvents(page);let actions=0;
 page.setDefaultTimeout(15000);
 try{
  await page.goto(url,{waitUntil:'domcontentloaded'});
  await page.locator('#feed-sort').waitFor();
  const deadline=Date.now()+15000;
  while(!monitor.identity&&Date.now()<deadline){await page.waitForTimeout(100);await monitor.settle();}
  if(!monitor.enabled||!monitor.identity)throw new Error('BROWSER_COLLECTION_NOT_READY');
  if(expectedReader&&monitor.identity!==expectedReader)throw new Error('BROWSER_READER_CHANGED');
  await checkpoint(monitor.identity,history);
  await page.locator('#feed-sort').selectOption('recommended');
  await page.locator('a.card[data-article]').first().waitFor();
  // Start at the first article using a real scroll, rather than reading offscreen feed data.
  await page.locator('a.card[data-article]').first().scrollIntoViewIfNeeded();
  await pause(1500);
  for(let step=0;step<maxSteps&&!stopping();step++){
   if(new URL(page.url()).origin!==origin||monitor.identityChanged)throw new Error('BROWSER_SESSION_CHANGED');
   const screen=await observeScreen(page);
   const action=validateScreenAction(await choose({persona:persona.persona,screen,history}),screen);
   audit({kind:'decision',step,screen,action});actions++;
   if(action.action==='leave')break;
   if(action.action==='click'){
    const target=screen.targets.find(t=>t.index===action.target);
    if(target.kind==='article'&&history.some(h=>h.article_id===target.article_id))throw new Error('BROWSER_ALREADY_READ');
    const selector=screen.kind==='detail'?'a.back, .article-page .like-button:not([disabled])':'a.card[data-article], #more:not([disabled])';
    // Recheck the viewport before Playwright can auto-scroll a stale target into view.
    const fresh=await observeScreen(page);
    if(JSON.stringify(fresh.targets)!==JSON.stringify(screen.targets))throw new Error('BROWSER_SCREEN_CHANGED');
    if(target.kind==='like'&&target.pressed==='true')throw new Error('BROWSER_ALREADY_LIKED');
    await page.locator(selector).nth(target.index).click();
    if(target.kind==='article'){
     await page.locator('article.article-page h1').waitFor();
     history.push({article_id:target.article_id,title:target.label.slice(0,500)});history.splice(0,Math.max(0,history.length-10));
    }
   }else if(action.action==='scroll')await page.mouse.wheel(0,Math.round((page.viewportSize()?.height??800)*.75));
   else if(action.action==='back')await page.locator('a.back').first().click();
   await pause(action.seconds*1000);
   await checkpoint(monitor.identity,history);
  }
 }finally{
  try{
   // Close detail through UI so the ordinary article_close handler runs before teardown.
   if(await page.locator('article.article-page a.back').count())await page.locator('article.article-page a.back').first().click();
   // Hiding the active page naturally finalizes visible exposure segments.
   const blank=await page.context().newPage();await blank.goto('about:blank');await blank.bringToFront();
   const deadline=Date.now()+ackTimeout;
   await page.waitForTimeout(350);
   do{await monitor.settle();if(![...monitor.events.values()].some(e=>e.status==='unconfirmed'))break;await page.waitForTimeout(100);}while(Date.now()<deadline);
   // Keep this blank tab foregrounded until the caller closes the context.
   // Refocusing the reader here would start a new exposure after the ACK drain.
   await checkpoint(monitor.identity,history);
  }finally{
   await monitor.settle();monitor.close();
   audit({kind:'session_events',events:[...monitor.events.values()],actions,identity_verified:!!monitor.identity&&(!expectedReader||monitor.identity===expectedReader)&&!monitor.identityChanged});
  }
 }
 const events=[...monitor.events.values()];
 if(!events.length||events.some(e=>!['accepted','duplicate'].includes(e.status)))throw new Error('BROWSER_EVENTS_UNCONFIRMED');
 return {actions,events:events.length,reader_id:monitor.identity,history};
}
