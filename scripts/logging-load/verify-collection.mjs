import {nemotronDataset,isNemotron,topicSnapshot} from './nemotron-input.mjs';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {createDecipheriv} from 'node:crypto';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {origin} from './model.mjs';
import {interestCategories} from './interest.mjs';
import {openCollectionState} from './collection-state.mjs';
import {simulatorToken} from './simulator-auth.mjs';

export function auditCounts(rows){
 const intents=new Map(rows.filter(r=>r.kind==='event_intent').map(r=>[r.event.event_id,r.event.event_type]));
 const ack=new Set(rows.filter(r=>r.kind==='event_ack'&&['accepted','duplicate'].includes(r.status)).map(r=>r.event_id));
 return {readers:new Set(rows.filter(r=>r.kind==='reader_binding').map(r=>r.reader_id)).size,
  completed_visits:rows.filter(r=>r.kind==='visit_completed').length,
  unique_event_intents:intents.size,acknowledged_events:ack.size,
  acknowledged_clicks:[...intents].filter(([id,type])=>type==='article_open'&&ack.has(id)).length,
  acknowledged_exposures:[...intents].filter(([id,type])=>type==='exposure'&&ack.has(id)).length,
  acknowledged_likes:[...intents].filter(([id,type])=>type==='like'&&ack.has(id)).length,
  unconfirmed_ids:[...intents.keys()].filter(id=>!ack.has(id))};
}

export async function verifyCollection(env=process.env){
 const base=origin(env.BASE_URL,env.ALLOW_REMOTE_LOAD),prefix=resolve(env.COLLECT_OUTPUT_PREFIX);
 const collectorToken=simulatorToken(env,base);
 const summary=JSON.parse(readFileSync(prefix+'-state-summary.json','utf8'));
 const rows=readFileSync(prefix+'-audit.jsonl','utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
 const report={created_at:new Date().toISOString(),run_id:summary.run_id,collection_exit_code:summary.exit_code,
  collection:auditCounts(rows),configured_readers:summary.configured_readers,
  cumulative_visits:summary.readers.reduce((n,r)=>n+r.visits,0),
  pending_readers:summary.readers.filter(r=>r.pending||r.inflight||r.deferred).map(r=>r.reader_slot),
  feature_verification:{status:'not_verified',reason:'Requires authorized BigQuery/Feast access and pipeline completion; API success is insufficient.'},
  comparisons:[],identity_checks:[],personalization_verified:false};
 const output=env.COLLECT_VERIFICATION_OUTPUT?resolve(env.COLLECT_VERIFICATION_OUTPUT):prefix+'-verification.json';
 if(existsSync(output))throw new Error('VERIFICATION_OUTPUT_ALREADY_EXISTS');
 const write=()=>writeFileSync(output,JSON.stringify(report,null,2),{mode:0o600});
 // A failed run must never be promoted into a successful personalization test.
 if(summary.exit_code!==0){report.status='collection_failed';write();return report;}
 const key=Buffer.from(env.COLLECT_STATE_KEY??readFileSync(env.COLLECT_KEY_FILE,'utf8').trim(),'base64');
 const directory=resolve(env.COLLECT_STATE_DIR),sealed=JSON.parse(readFileSync(join(directory,'meta.enc'),'utf8'));
 const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(sealed.nonce,'base64'));
 decipher.setAuthTag(Buffer.from(sealed.tag,'base64'));
 const meta=JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext,'base64')),decipher.final()]).toString());
 const mapping=env.PERSONAS?{readers:nemotronDataset(JSON.parse(readFileSync(env.PERSONAS,'utf8'))).groups.map(g=>g.reader)}:JSON.parse(readFileSync(env.MAPPING,'utf8'));
 const state=openCollectionState({directory,lockDirectory:env.COLLECT_LOCK_DIR,key,fingerprint:meta.fingerprint,readers:meta.readers,initialSpreadMs:0,resumeSpreadMs:0});
 const bindings=new Map(rows.filter(r=>r.kind==='reader_binding').map(r=>[r.reader_slot,r]));
 const controls=new Map();
 async function post(path,cookies,body){
  const response=await fetch(base+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
   headers:{Origin:base,'Content-Type':'application/json',Cookie:Object.entries(cookies).map(([k,v])=>`${k}=${v}`).join('; '),...(collectorToken?{'X-News-Simulator-Token':collectorToken}:{})},
   body:body===undefined?undefined:JSON.stringify(body)});
  for(const line of response.headers.getSetCookie()){
   const pair=line.split(';',1)[0],i=pair.indexOf('=');
   if(i>0)cookies[pair.slice(0,i)]=pair.slice(i+1);
  }
  if(response.status!==200)throw new Error(`HTTP_${response.status}`);
  return response.json();
 }
 async function recommended(cookies,id){
  const session=await post('/api/behavior/session',cookies,{reader_id:id});
  if(collectorToken&&session.source!=='simulator')throw new Error('SIMULATOR_SOURCE_REQUIRED');
  if(session.reader_id!==id)throw new Error('SESSION_ID_MISMATCH');
  const feed=await post('/api/v1/news/feed',cookies,{sort_by:'recommended'});
  if(!Array.isArray(feed.items)||feed.collection_enabled!==true||!feed.request_id||(feed.reader_id!==undefined&&feed.reader_id!==id))throw new Error('INVALID_RECOMMENDATION');
  return {reader_id:id,request_id:feed.request_id,served_at:feed.served_at,items:feed.items.slice(0,10).map(i=>({article_id:i.article_id,category:i.category,position:i.position,title:i.title,summary:i.summary,score:i.score,model_version:i.model_version,features_as_of:i.features_as_of}))};
 }
 try{
  for(const r of summary.readers){
   if(!r.reader_id)continue;
   const saved=state.get(r.reader_slot),cookies={...saved.cookies};
   const check={reader_slot:r.reader_slot,reader_id:r.reader_id,same_reader:false};
   report.identity_checks.push(check);
   try{
    const issued=await post('/api/v1/user/anonymous',cookies);
    check.same_reader=issued.reader_id===r.reader_id;
    if(!check.same_reader)throw new Error('READER_ID_CHANGED');
    const binding=bindings.get(r.reader_slot);
    if(!binding)throw new Error('MISSING_RUN_BINDING');
    const profile=mapping.readers.find(p=>p.reader_key===binding.reader_key),categories=interestCategories(profile);
    if(isNemotron(profile)&&saved.persona_reader_key!==profile.reader_key)throw new Error('PERSONA_READER_MISMATCH');
    const active=await recommended(cookies,r.reader_id);
    // Fresh non-clicking control per legacy persona, or one shared control for Nemotron.
    const controlKey=isNemotron(profile)?'nemotron-control':binding.persona;
    if(!controls.has(controlKey)){
     const fresh={};const issuedControl=await post('/api/v1/user/anonymous',fresh);
     if(!issuedControl.reader_id)throw new Error('CONTROL_ID_MISSING');
     controls.set(controlKey,await recommended(fresh,issuedControl.reader_id));
    }
    const control=controls.get(controlKey),ratio=items=>categories.length&&items.length?items.filter(i=>categories.includes(i.category)).length/items.length:null;
    report.comparisons.push({reader_slot:r.reader_slot,persona:binding.persona,active,control,
     active_interest_ratio:ratio(active.items),control_interest_ratio:ratio(control.items),
     overlap:active.items.filter(i=>control.items.some(j=>j.article_id===i.article_id)).length,
     before:rows.find(row=>row.kind==='recommendation_snapshot'&&row.reader_id===r.reader_id&&['baseline','before_activity','first_observation'].includes(row.phase))??null,
     active_topics:topicSnapshot(profile,active.items),control_topics:topicSnapshot(profile,control.items)});
   }catch(error){check.error=/^(HTTP_\d+|SESSION_ID_MISMATCH|INVALID_RECOMMENDATION|READER_ID_CHANGED|MISSING_RUN_BINDING|CONTROL_ID_MISSING|SIMULATOR_SOURCE_REQUIRED|PERSONA_READER_MISMATCH)$/.test(error.message)?error.message:'REQUEST_OR_VALIDATION_FAILED';}
   if(check.same_reader){
    const kept=Object.fromEntries(Object.entries(cookies).filter(([name])=>['news_reader','news_behavior_reader','news_behavior'].includes(name)));
    state.save(r.reader_slot,{...saved,cookies:kept});
   }
   write();
   await new Promise(resolve=>setTimeout(resolve,500));
  }
  report.status=report.identity_checks.some(r=>r.error)||report.pending_readers.length||report.collection.unconfirmed_ids.length||report.collection.readers!==summary.configured_readers?'needs_review':'api_checks_complete_features_pending';
 }finally{state.close();write();}
 return report;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{const result=await verifyCollection();console.log(JSON.stringify({verification_status:result.status,personalization_verified:false}));}
 catch{console.error('COLLECTION_VERIFICATION_FAILED');process.exitCode=1;}
}
