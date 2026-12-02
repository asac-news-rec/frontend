import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,mkdirSync} from 'node:fs';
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
  const state=first.get(0);state.reader_id='reader';state.cookies={news_reader:'sensitive-cookie'};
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
 }finally{second.close();}
});
test('collection schedule slows KST midnight and schedules from now without catch-up',()=>{
 const day=Date.parse('2026-12-01T05:00:00Z'),night=Date.parse('2026-12-01T16:00:00Z');
 assert.equal(nextVisitAt(day,1500,2100,0.5)-day,1800000);
 assert.equal(nextVisitAt(night,1500,2100,0.5)-night,5400000);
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
