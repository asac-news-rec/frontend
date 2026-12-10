import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {openCollectionState} from '../scripts/logging-load/collection-state.mjs';
import {importK6Readers} from '../scripts/local-browser-readers.mjs';
import {convertPersonas} from '../scripts/nemotron-personas.mjs';

test('k6 migration validates entire cohort, keeps identity encrypted, and preserves source',()=>{
 const root=mkdtempSync(join(tmpdir(),'browser-migration-')),key=randomBytes(32);
 const personas=convertPersonas([{uuid:'one',persona:'AI 뉴스를 좋아한다.'},{uuid:'two',persona:'골프를 즐긴다.'}],{count:2}).personas;
 const personasText=JSON.stringify(personas),base='https://example.org',likeEvery=0;
 const fingerprint=createHash('sha256').update(JSON.stringify({base,personas:personasText,readers:2,likeEvery,policy:'nemotron-topics-v1'})).digest('hex');
 const directory=join(root,'source'),dest=join(root,'browser');
 const options={key,readers:2,initialSpreadMs:0,resumeSpreadMs:0};
 let source,state;
 try{
  source=openCollectionState({...options,directory,fingerprint});
  for(let slot=0;slot<2;slot++){
   const saved=source.get(slot);source.save(slot,{...saved,reader_id:`reader-${slot}`,persona_reader_key:personas[slot].reader_id,cookies:{news_reader:`secret-${slot}`},pending:slot===1?{kind:'open'}:null});
  }
  source.close();source=null;
  state=openCollectionState({...options,directory:dest,fingerprint:'browser'});
  const args={directory,key,state,personasText,personas,base,likeEvery};
  assert.throws(()=>importK6Readers(args),/IDLE/);assert.equal(state.get(0).reader_id,null);
  source=openCollectionState({...options,directory,fingerprint});const saved=source.get(1);source.save(1,{...saved,pending:null});source.close();source=null;
  const before=readFileSync(join(directory,'reader-0.enc'),'utf8');
  assert.throws(()=>importK6Readers({...args,likeEvery:3}),/MISMATCH/);
  importK6Readers(args);
  assert.equal(state.get(0).reader_id,'reader-0');assert.equal(state.get(1).browser_storage.cookies[0].value,'secret-1');
  assert(!readFileSync(join(dest,'reader-1.enc'),'utf8').includes('secret-1'));
  assert.equal(readFileSync(join(directory,'reader-0.enc'),'utf8'),before);
  assert.throws(()=>importK6Readers(args),/ALREADY_INITIALIZED/);
  state.close();state=openCollectionState({...options,directory:dest,fingerprint:'browser',requireExisting:true});
  assert.equal(state.get(0).browser_storage.cookies[0].value,'secret-0');
  assert.equal(state.readAux('browser-import').complete,true);
 }finally{source?.close();state?.close();rmSync(root,{recursive:true,force:true});}
});
