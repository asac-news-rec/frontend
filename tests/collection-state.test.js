import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,mkdirSync,existsSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {openCollectionState,replaceCheckpoint} from '../scripts/logging-load/collection-state.mjs';
mkdirSync(resolve('data'),{recursive:true});

test('checkpoint replacement retries transient locks but preserves permanent failures',()=>{
 let attempts=0;const waits=[];
 replaceCheckpoint('temp','target',()=>{if(attempts++<2)throw Object.assign(new Error(),{code:'EPERM'});},ms=>waits.push(ms));
 assert.equal(attempts,3);assert.deepEqual(waits,[50,100]);
 assert.throws(()=>replaceCheckpoint('temp','target',()=>{throw Object.assign(new Error('disk full'),{code:'ENOSPC'});},()=>assert.fail()),/disk full/);
 attempts=0;
 assert.throws(()=>replaceCheckpoint('temp','target',()=>{attempts++;throw Object.assign(new Error('locked'),{code:'EBUSY'});},()=>{}),/locked/);
 assert.equal(attempts,6);
});
import {nextVisitAt} from '../scripts/logging-load/collection-schedule.mjs';

test('encrypted checkpoint restores cookie, pending event and identity with exclusive writer',()=>{
 const directory=mkdtempSync(resolve('data/collection-state-'));
 const options={directory,key:Buffer.alloc(32,7),fingerprint:'fixture',readers:2,initialSpreadMs:1000,resumeSpreadMs:500,now:()=>1000};
 const first=openCollectionState(options);
 try{
  assert.throws(()=>openCollectionState(options),/STATE_ALREADY_RUNNING/);
  const state=first.get(0);state.reader_id='reader';state.cookies={news_reader:'sensitive-cookie'};state.persona_reader_key='fixed-profile';
  state.pending={kind:'event',event:{event_id:'fixed-event'}};
  assert.equal(first.save(0,state),1);
  assert.throws(()=>first.save(0,state),/REVISION_CONFLICT/);
  assert(!readFileSync(join(directory,'reader-0.enc'),'utf8').includes('sensitive-cookie'));
  assert(!JSON.stringify(first.summary()).includes('sensitive-cookie'));
 }finally{first.close();}
 assert.throws(()=>openCollectionState({...options,key:Buffer.alloc(32,8)}));
 assert.throws(()=>openCollectionState({...options,fingerprint:'different'}),/CONFIGURATION_MISMATCH/);
 const second=openCollectionState({...options,now:()=>3000});
 try{
  const restored=second.get(0);
  assert.equal(restored.cookies.news_reader,'sensitive-cookie');assert.equal(restored.pending.event.event_id,'fixed-event');
  assert.equal(restored.next_at,3000);
  assert.throws(()=>second.save(0,{...restored,reader_id:'new-reader'}),/READER_ID_CHANGED/);
  assert.equal(restored.persona_reader_key,'fixed-profile');
  assert.throws(()=>second.save(0,{...restored,persona_reader_key:'another-profile'}),/PERSONA_READER_CHANGED/);
 }finally{second.close();}
});
test('collection schedule slows KST midnight and schedules from now without catch-up',()=>{
 const day=Date.parse('2026-12-01T05:00:00Z'),night=Date.parse('2026-12-01T16:00:00Z');
 assert.equal(nextVisitAt(day,1500,2100,0.5)-day,1800000);
 assert.equal(nextVisitAt(night,1500,2100,0.5)-night,5400000);
});

test('deferred visit, pending ID, queue and ambiguous issuance survive encrypted restart',()=>{
 const options={directory:mkdtempSync(resolve('data/collection-deferred-')),key:Buffer.alloc(32,17),fingerprint:'deferred',readers:1,initialSpreadMs:0,resumeSpreadMs:0,now:()=>1000};
 const first=openCollectionState(options),saved=first.get(0);
 Object.assign(saved,{pending:{kind:'event',event:{event_id:'unchanged'}},queue:[{article_id:'a'}],next_at:301000,deferred_visit:{route:'behavior/events',reason:'event_ack_unconfirmed',failures:1},identity_issuance_pending:true});
 first.save(0,saved);first.close();
 const second=openCollectionState({...options,now:()=>2000});
 try{
  assert.equal(second.get(0).pending.event.event_id,'unchanged');
  assert.deepEqual(second.get(0).queue,saved.queue);assert.equal(second.get(0).next_at,301000);
  assert.equal(second.get(0).identity_issuance_pending,true);
  assert.deepEqual(second.summary().readers[0].deferred,saved.deferred_visit);
 }finally{second.close();}
});

test('container checkpoint resumes with a different ephemeral PID lock directory',()=>{
 const directory=mkdtempSync(resolve('data/collection-container-state-'));
 const options={directory,key:Buffer.alloc(32,9),fingerprint:'container',readers:1,initialSpreadMs:0};
 const first=openCollectionState({...options,lockDirectory:mkdtempSync(resolve('data/collection-pod-one-'))});
 const saved=first.get(0);saved.reader_id='fixture-reader';saved.pending={kind:'event',event:{event_id:'same-id'}};
 first.save(0,saved);first.close();
 const second=openCollectionState({...options,lockDirectory:mkdtempSync(resolve('data/collection-pod-two-'))});
 try{assert.equal(second.get(0).reader_id,'fixture-reader');assert.equal(second.get(0).pending.event.event_id,'same-id');}
 finally{second.close();}
});

test('server migration rejects empty or partial state without creating replacement readers',()=>{
 const directory=mkdtempSync(resolve('data/collection-migration-'));
 const options={directory,key:Buffer.alloc(32,12),fingerprint:'migration',readers:2,initialSpreadMs:0};
 assert.throws(()=>openCollectionState({...options,requireExisting:true}),/EXISTING_COLLECTION_STATE_REQUIRED/);
 assert.equal(existsSync(join(directory,'meta.enc')),false);
 assert.equal(existsSync(join(directory,'writer.lock')),false);
 const first=openCollectionState(options);
 first.save(0,{...first.get(0),reader_id:'reader-a',cookies:{news_reader:'cookie-a'}});first.close();
 const before=readFileSync(join(directory,'reader-0.enc'),'utf8');
 assert.throws(()=>openCollectionState({...options,requireExisting:true}),/EXISTING_READER_STATE_REQUIRED/);
 assert.equal(readFileSync(join(directory,'reader-0.enc'),'utf8'),before);
 assert.equal(existsSync(join(directory,'reader-1.enc')),false);
 assert.equal(existsSync(join(directory,'writer.lock')),false);
 const finish=openCollectionState(options);
 finish.save(1,{...finish.get(1),reader_id:'reader-b',cookies:{news_reader:'cookie-b'},pending:{kind:'event',event:{event_id:'same-event'}}});finish.close();
 const restored=openCollectionState({...options,requireExisting:true});
 try{assert.equal(restored.get(1).pending.event.event_id,'same-event');assert.equal(restored.get(0).reader_id,'reader-a');}
 finally{restored.close();}
 assert.equal(readFileSync(join(directory,'reader-0.enc'),'utf8'),before);
});

test('server migration rejects lost cookies, duplicate identities and wrong encryption key',()=>{
 for(const kind of ['cookies','duplicate','key']){
  const directory=mkdtempSync(resolve('data/collection-migration-invalid-'));
  const options={directory,key:Buffer.alloc(32,13),fingerprint:'migration',readers:2,initialSpreadMs:0};
  const first=openCollectionState(options);
  for(let slot=0;slot<2;slot++)first.save(slot,{...first.get(slot),reader_id:kind==='duplicate'?'same-reader':`reader-${slot}`,cookies:kind==='cookies'?{}:{news_reader:'cookie'}});
  first.close();
  const before=readFileSync(join(directory,'reader-0.enc'),'utf8');
  const attempt=()=>openCollectionState({...options,requireExisting:true,key:kind==='key'?Buffer.alloc(32,14):options.key});
  if(kind==='key')assert.throws(attempt);else assert.throws(attempt,kind==='cookies'?/EXISTING_READER_IDENTITY_REQUIRED/:/DUPLICATE_READER_IDENTITY/);
  assert.equal(existsSync(join(directory,'writer.lock')),false);
  assert.equal(readFileSync(join(directory,'reader-0.enc'),'utf8'),before);
 }
});
