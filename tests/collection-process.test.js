import {test} from 'node:test';
import assert from 'node:assert/strict';
import {collectionChildEnv,finishCollectionState} from '../scripts/logging-load/collection-process.mjs';

test('child environment excludes parent credentials and execution overrides',()=>{
 const safe={Path:'fixture-bin',SystemRoot:'fixture-system',TMP:'fixture-temp',BASE_URL:'https://example.test',ALLOW_REMOTE_LOAD:'1',PATTERNS:'patterns',MAPPING:'mapping'};
 const env=collectionChildEnv({...safe,LOGGING_TOKEN:'secret',AWS_SECRET_ACCESS_KEY:'secret',GOOGLE_APPLICATION_CREDENTIALS:'private-path',COLLECT_STATE_KEY:'secret',COLLECT_KEY_FILE:'private-path',COLLECT_SIMULATOR_TOKEN_FILE:'private-path',COLLECT_SIMULATOR_TOKEN:'unvalidated',NODE_OPTIONS:'--inspect',K6_HTTP_DEBUG:'full',HTTPS_PROXY:'private-proxy',UNRELATED:'value'});
 assert.deepEqual(env,safe);
});

test('summary write failures are sanitized and release state without claiming success',()=>{
 for(const code of ['EEXIST','ENOSPC']){
  const calls=[],messages=[];
  const ok=finishCollectionState({state:{summary:()=>({readers:[]}),close:()=>calls.push('state')},server:{close:()=>calls.push('server')},file:'summary',code:0,signal:null,write:()=>{throw Object.assign(new Error('sensitive path'),{code});},report:m=>messages.push(m)});
  assert.equal(ok,false);assert.deepEqual(calls,['server','state']);assert.deepEqual(messages,['COLLECTION_STATE_SUMMARY_FAILED']);
 }
});

test('cleanup failure still attempts lock release and returns failure',()=>{
 let released=false;
 assert.equal(finishCollectionState({state:{summary:()=>({}),close:()=>{released=true;}},server:{close:()=>{throw new Error();}},file:'summary',code:0,signal:null,write:()=>{},report:()=>{}}),false);
 assert(released);
});
