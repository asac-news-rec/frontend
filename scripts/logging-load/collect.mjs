import {nemotronDataset} from './nemotron-input.mjs';
import {spawn} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFileSync,mkdirSync,existsSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {dataset,integer,origin} from './model.mjs';
import {interestCategories} from './interest.mjs';
import {openCollectionState,collectionStateServer} from './collection-state.mjs';
import {verifyCollection} from './verify-collection.mjs';
import {simulatorToken} from './simulator-auth.mjs';
import {collectionChildEnv,finishCollectionState} from './collection-process.mjs';
import {readerSleepProfile} from './collection-schedule.mjs';
import {createCollectionLlm} from './collection-llm.mjs';
import {DEFAULT_READER_MODEL} from '../llm-reader-selection.mjs';

const base=origin(process.env.BASE_URL,process.env.ALLOW_REMOTE_LOAD);
const collectorToken=simulatorToken(process.env,base);
const personas=process.env.PERSONAS?readFileSync(process.env.PERSONAS,'utf8'):null;
const patterns=personas?null:readFileSync(process.env.PATTERNS,'utf8'),mapping=personas?null:readFileSync(process.env.MAPPING,'utf8');
if(personas&&!collectorToken)throw new Error('NEMOTRON_REQUIRES_SIMULATOR_TOKEN');
const data=personas?nemotronDataset(JSON.parse(personas)):dataset(JSON.parse(patterns),JSON.parse(mapping));data.groups.forEach(g=>interestCategories(g.reader));
const readers=integer(process.env.VUS,personas?data.groups.length:100,1,500),duration=integer(process.env.DURATION_SECONDS,3600,1,86400);
if(personas&&readers!==data.groups.length)throw new Error('ONE_SERVER_READER_PER_NEMOTRON_PROFILE');
if(readers%data.groups.length)throw new Error('READERS_MUST_BALANCE_PERSONAS');
const local=/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(base);
const min=integer(process.env.COLLECT_MIN_INTERVAL_SECONDS,1500,local?1:60,86400),max=integer(process.env.COLLECT_MAX_INTERVAL_SECONDS,2100,min,86400);
const spread=integer(process.env.COLLECT_INITIAL_SPREAD_SECONDS,min,0,86400),resumeSpread=integer(process.env.COLLECT_RESUME_SPREAD_SECONDS,60,0,86400);
const likeEvery=integer(process.env.LIKE_EVERY,3,0,10000),recommendEvery=integer(process.env.RECOMMEND_EVERY,personas?1:0,0,10000);
const nightMultiplier=integer(process.env.COLLECT_NIGHT_MULTIPLIER,3,1,24);
const selection=process.env.COLLECT_SELECTION??'topics',sleepEnabled=process.env.COLLECT_SLEEP_ENABLED!=='0';
if(!['topics','llm'].includes(selection)||selection==='llm'&&!personas)throw new Error('INVALID_COLLECTION_SELECTION');
if(selection==='llm'&&!process.env.OPENROUTER_API_KEY?.trim())throw new Error('OPENROUTER_API_KEY_REQUIRED');
const attempts=integer(process.env.COLLECT_HTTP_MAX_ATTEMPTS,6,1,6),deferSeconds=integer(process.env.COLLECT_RETRY_DEFER_SECONDS,300,local?1:60,86400);
const keyText=process.env.COLLECT_STATE_KEY??(process.env.COLLECT_KEY_FILE?readFileSync(process.env.COLLECT_KEY_FILE,'utf8').trim():'');
if(!/^[A-Za-z0-9+/]{43}=$/.test(keyText))throw new Error('BASE64_STATE_KEY_REQUIRED');
if(!process.env.COLLECT_STATE_DIR)throw new Error('COLLECT_STATE_DIR_REQUIRED');
const fingerprint=createHash('sha256').update(JSON.stringify(personas?{base,personas,readers,likeEvery,policy:'nemotron-topics-v1'}:{base,patterns,mapping,readers,likeEvery,categories:data.groups.map(g=>interestCategories(g.reader))})).digest('hex');
const prefix=resolve(process.env.COLLECT_OUTPUT_PREFIX||`data/collection-${new Date().toISOString().replace(/[:.]/g,'-')}-${randomUUID()}`);
const files={audit:prefix+'-audit.jsonl',summary:prefix+'-summary.json',stateSummary:prefix+'-state-summary.json'};
if(Object.values(files).some(existsSync))throw new Error('OUTPUT_ALREADY_EXISTS');
mkdirSync(dirname(prefix),{recursive:true});
const state=openCollectionState({directory:resolve(process.env.COLLECT_STATE_DIR),lockDirectory:process.env.COLLECT_LOCK_DIR,key:Buffer.from(keyText,'base64'),fingerprint,readers,initialSpreadMs:spread*1000,resumeSpreadMs:resumeSpread*1000,requireExisting:process.env.COLLECT_REQUIRE_EXISTING==='1'});
const collectionSource=collectorToken?'simulator':'browser';
try{
 for(let slot=0;slot<readers;slot++){
  const saved=state.get(slot);
  if((saved.collection_source??'browser')!==collectionSource&&(saved.pending||saved.queue))throw new Error('SOURCE_MIGRATION_REQUIRES_RECONCILIATION');
  if(saved.collection_source==='simulator'&&collectionSource!=='simulator')throw new Error('SIMULATOR_SOURCE_DOWNGRADE_REJECTED');
  if((saved.selection_policy??'topics')!==selection&&(saved.pending||saved.queue||saved.decision_view))throw new Error('SELECTION_MIGRATION_REQUIRES_RECONCILIATION');
 }
 for(let slot=0;slot<readers;slot++){
  const saved=state.get(slot);
  state.save(slot,{...saved,collection_source:collectionSource,selection_policy:selection,...(sleepEnabled&&!saved.sleep_profile?{sleep_profile:readerSleepProfile(data.groups[slot%data.groups.length].reader.reader_key+':'+slot)}:{})});
 }
}catch(error){state.close();throw error;}
let decide;
try{if(selection==='llm')decide=createCollectionLlm({state,groups:data.groups,apiKey:process.env.OPENROUTER_API_KEY,model:process.env.OPENROUTER_MODEL??DEFAULT_READER_MODEL,dailyBudget:Number(process.env.COLLECT_LLM_DAILY_BUDGET_USD??2)});}catch(error){state.close();throw error;}
const token=randomBytes(32).toString('hex'),server=collectionStateServer(state,token,decide);
server.listen(0,'127.0.0.1');await once(server,'listening');
const selectionEnv={COLLECT_SELECTION:selection,COLLECT_SLEEP_ENABLED:sleepEnabled?'1':'0'};
const env={...collectionChildEnv(process.env),VUS:String(readers),DURATION_SECONDS:String(duration),COLLECT_MIN_INTERVAL_SECONDS:String(min),COLLECT_MAX_INTERVAL_SECONDS:String(max),COLLECT_NIGHT_MULTIPLIER:String(nightMultiplier),LIKE_EVERY:String(likeEvery),RECOMMEND_EVERY:String(recommendEvery),COLLECT_STATE_URL:`http://127.0.0.1:${server.address().port}`,COLLECT_STATE_TOKEN:token,SUMMARY_PATH:files.summary,K6_NO_USAGE_REPORT:'true',COLLECT_SIMULATOR_TOKEN:collectorToken};
Object.assign(env,selectionEnv);
Object.assign(env,{COLLECT_HTTP_MAX_ATTEMPTS:String(attempts),COLLECT_RETRY_DEFER_SECONDS:String(deferSeconds)});
const child=spawn(process.env.K6_BIN||'k6',['run','--quiet','--log-format','raw','--console-output',files.audit,fileURLToPath(new URL('./collect.k6.js',import.meta.url))],{env,stdio:'inherit'});
let finished=false;
async function finish(code,signal){
 if(finished)return;finished=true;
 await decide?.drain();
 if(!finishCollectionState({state,server,file:files.stateSummary,code,signal})){process.exitCode=1;return;}
 console.log(JSON.stringify({state_summary:files.stateSummary,audit:files.audit,resumed:state.resumed}));process.exitCode=code===0?0:1;
 if((process.env.COLLECT_VERIFY_AFTER??(personas&&!sleepEnabled?'1':'0'))==='1'){
  try{const report=await verifyCollection({...process.env,COLLECT_OUTPUT_PREFIX:prefix});console.log(JSON.stringify({verification_status:report.status}));if(report.status!=='api_checks_complete_features_pending')process.exitCode=1;}
  catch{console.error('COLLECTION_VERIFICATION_FAILED');process.exitCode=1;}
 }
}
const finishSafely=(code,signal)=>{void finish(code,signal).catch(()=>{console.error('COLLECTION_FINISH_FAILED');process.exitCode=1;});};
child.once('error',()=>finishSafely(null,'SPAWN_ERROR'));child.once('close',finishSafely);
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{
 // During post-run verification k6 has exited; do not swallow Pod shutdown.
 if(finished)process.exit(signal==='SIGINT'?130:143);
 child.kill(signal);
});
