import {readFileSync,mkdirSync,writeFileSync,appendFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {openCollectionState} from './logging-load/collection-state.mjs';
import {nemotronDataset} from './logging-load/nemotron-input.mjs';
import {readerSleepProfile,nextAwakeAt} from './logging-load/collection-schedule.mjs';
import {createScreenModel} from './browser-reader-model.mjs';
import {browseSession} from './browser-reader-session.mjs';
import {DEFAULT_READER_MODEL} from './llm-reader-selection.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function browserConfig(env,args=[]){
 const number=(name,fallback,min,max)=>{const n=Number(env[name]??fallback);if(!Number.isSafeInteger(n)||n<min||n>max)throw new Error(`INVALID_${name}`);return n;};
 const base=new URL(env.BASE_URL??'https://news-feed-981523912705.asia-northeast3.run.app');
 if(base.username||base.password||base.search||base.hash||base.pathname!=='/'||(!['localhost','127.0.0.1','[::1]'].includes(base.hostname)&&base.protocol!=='https:')||!['http:','https:'].includes(base.protocol))throw new Error('INVALID_BROWSER_URL');
 if(!env.PERSONAS||!env.BROWSER_STATE_DIR||!env.COLLECT_KEY_FILE)throw new Error('PERSONAS_BROWSER_STATE_DIR_COLLECT_KEY_FILE_REQUIRED');
 if(args.some(a=>!['--new-cohort','--headless','--ignore-sleep','--help'].includes(a)))throw new Error('UNKNOWN_BROWSER_ARGUMENT');
 if(args.includes('--new-cohort')&&env.BROWSER_IMPORT_K6_STATE_DIR)throw new Error('CONFLICTING_COHORT_OPTIONS');
 return {base:base.origin,directory:resolve(env.BROWSER_STATE_DIR),newCohort:args.includes('--new-cohort'),headless:args.includes('--headless'),sleep:!args.includes('--ignore-sleep'),
  duration:number('BROWSER_DURATION_SECONDS',600,1,86400),steps:number('BROWSER_MAX_STEPS',8,1,30),calls:number('BROWSER_MAX_CALLS',100,1,10000),limit:number('BROWSER_READER_LIMIT',1,1,500),interval:number('BROWSER_VISIT_INTERVAL_SECONDS',1800,60,86400),likeEvery:number('BROWSER_IMPORT_LIKE_EVERY',3,0,10000)};
}

export function importK6Readers({directory,key,state,personasText,personas,base,likeEvery}){
 if(resolve(directory)===resolve(state.directory??''))throw new Error('SEPARATE_BROWSER_STATE_REQUIRED');
 const fingerprint=hash({base,personas:personasText,readers:personas.length,likeEvery,policy:'nemotron-topics-v1'});
 const source=openCollectionState({directory,key,fingerprint,readers:personas.length,initialSpreadMs:0,resumeSpreadMs:0,requireExisting:true});
 try{
  const imported=personas.map((persona,slot)=>{
   const saved=source.get(slot);
   if(saved.persona_reader_key!==persona.reader_id||!saved.cookies.news_reader)throw new Error('IMPORT_PERSONA_IDENTITY_MISMATCH');
   if(saved.pending||saved.queue!==null||saved.decision_view||saved.deferred_visit)throw new Error('IMPORT_REQUIRES_IDLE_K6_READERS');
   return saved;
  });
  // Validate the entire cohort before writing any destination reader.
  for(let slot=0;slot<imported.length;slot++){
   const old=state.get(slot);if(old.reader_id)throw new Error('BROWSER_IMPORT_ALREADY_INITIALIZED');
  }
  imported.forEach((saved,slot)=>{
   const target=state.get(slot),cookies=Object.entries(saved.cookies).map(([name,value])=>({name,value,domain:new URL(base).hostname,path:'/',expires:-1,httpOnly:true,secure:base.startsWith('https:'),sameSite:'Lax'}));
   state.save(slot,{...target,reader_id:saved.reader_id,persona_reader_key:personas[slot].reader_id,cookies:saved.cookies,browser_storage:{cookies,origins:[]},recent_history:saved.recent_history??[],sleep_profile:saved.sleep_profile??readerSleepProfile(personas[slot].reader_id),next_at:saved.next_at});
  });
  state.writeAux('browser-import',{complete:true,readers:imported.length});
 }finally{source.close();}
}

export async function main(env=process.env,args=process.argv.slice(2)){
 if(args.includes('--help')){console.log('Set BASE_URL, PERSONAS, BROWSER_STATE_DIR, COLLECT_KEY_FILE, OPENROUTER_API_KEY. First run: BROWSER_IMPORT_K6_STATE_DIR (preserve readers) or --new-cohort. Then reuse state. Defaults: headed, one reader, 8 steps, 100 calls, $0.25/day, 10 minutes. See docs/behavior-collection/local-browser-readers.md.');return;}
 const config=browserConfig(env,args),personasText=readFileSync(env.PERSONAS,'utf8'),personas=JSON.parse(personasText);
 nemotronDataset(personas);
 if(config.limit>personas.length)throw new Error('BROWSER_READER_LIMIT_EXCEEDS_COHORT');
 const key=Buffer.from(readFileSync(env.COLLECT_KEY_FILE,'utf8').trim(),'base64');
 if(key.length!==32)throw new Error('STATE_KEY_MUST_BE_32_BYTES');
 if(env.BROWSER_IMPORT_K6_STATE_DIR&&resolve(env.BROWSER_IMPORT_K6_STATE_DIR)===config.directory)throw new Error('SEPARATE_BROWSER_STATE_REQUIRED');
 const state=openCollectionState({directory:config.directory,key,fingerprint:hash({base:config.base,personasText,policy:'browser-reader-v1'}),readers:personas.length,initialSpreadMs:0,resumeSpreadMs:0});
 let browser,stopped=false;const stop=()=>{stopped=true;};
 try{
  if(env.BROWSER_IMPORT_K6_STATE_DIR){
   if(!state.readAux('browser-import'))importK6Readers({directory:resolve(env.BROWSER_IMPORT_K6_STATE_DIR),key,state,personasText,personas,base:config.base,likeEvery:config.likeEvery});
  }else if(!state.resumed&&!config.newCohort)throw new Error('EXPLICIT_NEW_COHORT_OR_IMPORT_REQUIRED');
  if(!config.newCohort&&!state.readAux('browser-import')&&!state.readAux('browser-created'))throw new Error('BROWSER_COHORT_NOT_INITIALIZED');
  if(config.newCohort)state.writeAux('browser-created',{is_synthetic:true});
  const choose=createScreenModel({state,apiKey:env.OPENROUTER_API_KEY,model:env.OPENROUTER_MODEL??DEFAULT_READER_MODEL,dailyBudget:Number(env.BROWSER_DAILY_BUDGET_USD??.25),maxCalls:config.calls});
  const runId=randomUUID(),output=join(config.directory,`run-${runId}.jsonl`);
  mkdirSync(config.directory,{recursive:true,mode:0o700});writeFileSync(output,'',{flag:'wx',mode:0o600});
  const audit=row=>appendFileSync(output,JSON.stringify({time:new Date().toISOString(),run_id:runId,is_synthetic:true,...row})+'\n');
  audit({kind:'run_config',base:config.base,model:env.OPENROUTER_MODEL??DEFAULT_READER_MODEL,readers:config.limit,steps:config.steps,headless:config.headless,daily_budget_usd:Number(env.BROWSER_DAILY_BUDGET_USD??.25)});
  const {chromium}=await import('playwright');
  browser=await chromium.launch({headless:config.headless,...(env.PLAYWRIGHT_CHANNEL?{channel:env.PLAYWRIGHT_CHANNEL}:{})});
  process.on('SIGINT',stop);process.on('SIGTERM',stop);
  const end=Date.now()+config.duration*1000;let completed=0,failed=0;
  while(!stopped&&Date.now()<end){
   let worked=false;
   for(let slot=0;slot<config.limit&&!stopped&&Date.now()<end;slot++){
    let saved=state.get(slot);
    const sleep=saved.sleep_profile??readerSleepProfile(personas[slot].reader_id);
    if(saved.next_at>Date.now()||(config.sleep&&nextAwakeAt(Date.now(),sleep)>Date.now()))continue;
    worked=true;
    if(saved.browser_inflight){audit({kind:'interrupted_visit',slot});saved.browser_inflight=false;saved.next_at=Date.now()+config.interval*1000;state.save(slot,saved);continue;}
    const context=await browser.newContext({viewport:{width:1280,height:900},locale:'ko-KR',timezoneId:'Asia/Seoul',storageState:saved.browser_storage});
    try{
     await context.route('**/*',route=>{const req=route.request();if(req.isNavigationRequest()&&new URL(req.url()).origin!==config.base)return route.abort();return route.continue();});
     if(saved.browser_session)await context.addInitScript(({origin,values})=>{if(location.origin===origin)for(const [k,v] of Object.entries(values))sessionStorage.setItem(k,v);},{origin:config.base,values:saved.browser_session});
     const page=await context.newPage();
     saved.browser_inflight=true;saved.sleep_profile=sleep;saved.persona_reader_key=personas[slot].reader_id;saved.revision=state.save(slot,saved);
     const checkpoint=async(identity,history)=>{
      if(!identity||(saved.reader_id&&saved.reader_id!==identity))return;
      saved.reader_id=identity;saved.browser_storage=await context.storageState();saved.cookies=Object.fromEntries(saved.browser_storage.cookies.map(c=>[c.name,c.value]));saved.recent_history=history;
      if(new URL(page.url()).origin===config.base)saved.browser_session=await page.evaluate(()=>Object.fromEntries(Object.entries(sessionStorage)));
      saved.revision=state.save(slot,saved);
     };
     await browseSession({page,url:config.base,persona:personas[slot],expectedReader:saved.reader_id,history:saved.recent_history??[],choose,maxSteps:config.steps,checkpoint,audit:row=>audit({slot,...row}),stopping:()=>stopped||Date.now()>=end});
     saved.visits++;completed++;audit({kind:'visit_completed',slot});
    }catch(error){
     failed++;const code=/^[A-Z_0-9]+$/.test(error.message)?error.message:'BROWSER_VISIT_FAILED';audit({kind:'visit_failed',slot,code});
     if(['MODEL_DAILY_BUDGET','MODEL_CALL_LIMIT','MODEL_COST_BOUND_EXCEEDED','BROWSER_READER_CHANGED'].includes(code))stopped=true;
    }finally{
     saved.browser_inflight=false;saved.next_at=Date.now()+config.interval*1000;saved.revision=state.save(slot,saved);await context.close();
    }
   }
   if(!worked&&!stopped)await new Promise(r=>setTimeout(r,Math.min(1000,Math.max(0,end-Date.now()))));
  }
  audit({kind:'run_finished',completed,failed,database_verified:false,gcs_verified:false});
  console.log(JSON.stringify({completed,failed,audit:output}));
  if(failed)process.exitCode=1;
 }finally{process.off('SIGINT',stop);process.off('SIGTERM',stop);await browser?.close();state.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error(/^[A-Z_0-9]+$/.test(error.message)?error.message:'LOCAL_BROWSER_RUN_FAILED');process.exitCode=1;});
