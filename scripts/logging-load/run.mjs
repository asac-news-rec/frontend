import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {exclusions} from './exclusions.mjs';

const id=process.env.TEST_RUN_ID||randomUUID();
const purpose=process.env.TEST_PURPOSE||(process.env.SELECTION==='interest'?'recommendation_validation':'load_test');
if(!/^[-a-zA-Z0-9_]{1,80}$/.test(id)||!['load_test','recommendation_validation'].includes(purpose))throw new Error('INVALID_TEST_CONTEXT');
if(!process.env.LOGGING_TEST_TOKEN||process.env.LOGGING_TEST_TOKEN.length<32)throw new Error('LOGGING_TEST_TOKEN_REQUIRED');
const prefix=resolve(process.env.TEST_OUTPUT_PREFIX||`data/k6-${id}`);
const paths={audit:prefix+'-audit.jsonl',summary:prefix+'-summary.json',exclusions:prefix+'-exclusions.json',manifest:prefix+'-manifest.json'};
if(Object.values(paths).some(existsSync))throw new Error('OUTPUT_ALREADY_EXISTS');
mkdirSync(dirname(prefix),{recursive:true});
const manifest={test_run_id:id,test_purpose:purpose,started_at:new Date().toISOString(),source_audit:paths.audit};
writeFileSync(paths.manifest,JSON.stringify(manifest,null,2),{flag:'wx'});
writeFileSync(paths.audit,'',{flag:'wx'});
// Create a usable empty exclusion file even if k6 cannot start. Recovery uses the same audit.
writeFileSync(paths.exclusions,JSON.stringify(exclusions('',{...manifest,completed:false}),null,2),{flag:'wx'});
let child,finished=false;
function finish(code,signal){
 if(finished)return;finished=true;
 const result=exclusions(readFileSync(paths.audit,'utf8'),{...manifest,finished_at:new Date().toISOString(),exit_code:code,signal,completed:code===0});
 writeFileSync(paths.exclusions,JSON.stringify(result,null,2)+'\n');
 console.log(JSON.stringify({exclusions:paths.exclusions,readers:result.reader_ids.length,events:result.event_ids.length,impressions:result.impression_ids.length}));
 process.exitCode=code===0&&result.malformed_audit_lines===0?0:1;
}
try{
 child=spawn(process.env.K6_BIN||'k6',['run','--quiet','--log-format','raw','--console-output',paths.audit,fileURLToPath(new URL('./browser-flow.k6.js',import.meta.url))],
  {env:{...process.env,TEST_RUN_ID:id,TEST_PURPOSE:purpose,EXCLUSIONS_MANAGED:'1',AUDIT:'1',SUMMARY_PATH:paths.summary,K6_NO_USAGE_REPORT:'true'},stdio:'inherit'});
 child.once('error',()=>finish(null,'SPAWN_ERROR'));
 child.once('close',(code,signal)=>finish(code,signal));
 for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>child.kill(signal));
}catch{finish(null,'START_ERROR');}
