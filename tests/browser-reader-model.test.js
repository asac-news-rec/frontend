import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createScreenModel,screenRequest,validateScreenAction} from '../scripts/browser-reader-model.mjs';
import {browserConfig} from '../scripts/local-browser-readers.mjs';
const screen={kind:'list',text:'뉴스',targets:[{index:2,label:'AI 뉴스',article_id:'a'}]};
const input={persona:'AI 기술을 좋아하는 가상 독자',screen,history:[],cookie:'secret',reader_id:'private'};
const action={action:'click',target:2,seconds:3,reason:'관심 기사'};
function memory(){let value=null;return {readAux:()=>structuredClone(value),writeAux:(_,v)=>{value=structuredClone(v);}};}
test('screen prompt excludes credentials and rejects unobserved actions',()=>{
 const body=JSON.stringify(screenRequest(input));assert(!body.includes('secret'));assert(!body.includes('private'));
 assert.throws(()=>validateScreenAction({...action,target:99},screen),/TARGET/);
 assert.throws(()=>validateScreenAction({...action,action:'back',target:null},screen),/BACK/);
 assert.throws(()=>validateScreenAction({...action,seconds:100},screen),/ACTION/);
});
test('daily reservations persist across failed requests and restarts; no paid retries',async()=>{
 const state=memory();let calls=0;
 const options={state,apiKey:'test',dailyBudget:.003,fetchImpl:async()=>{calls++;throw new Error('network');}};
 await assert.rejects(createScreenModel(options)(input),/network/);
 assert(state.readAux().days[Object.keys(state.readAux().days)[0]].reserved>0);
 await assert.rejects(createScreenModel({...options,dailyBudget:.000001})(input),/DAILY_BUDGET/);assert.equal(calls,1);
});
test('known cost is settled, call cap enforced, overcharge halts after restart',async()=>{
 const state=memory();let cost=.00001;
 const options={state,apiKey:'test',maxCalls:1,fetchImpl:async()=>({ok:true,json:async()=>({choices:[{finish_reason:'stop',message:{content:JSON.stringify(action)}}],usage:{cost}})})};
 const choose=createScreenModel(options);assert.equal((await choose(input)).target,2);await assert.rejects(choose(input),/CALL_LIMIT/);
 cost=1;await assert.rejects(createScreenModel(options)(input),/COST_BOUND/);await assert.rejects(createScreenModel(options)(input),/COST_BOUND/);
});
test('runner validates local/remote URL, limits and cohort configuration before starting',()=>{
 const env={PERSONAS:'test',BROWSER_STATE_DIR:'data/test',COLLECT_KEY_FILE:'key'};
 assert.equal(browserConfig(env).headless,false);
 assert.throws(()=>browserConfig({...env,BASE_URL:'http://example.org'}),/URL/);
 assert.throws(()=>browserConfig({...env,BROWSER_MAX_STEPS:'0'}),/STEPS/);
 assert.throws(()=>browserConfig({...env,BROWSER_IMPORT_K6_STATE_DIR:'data/old'},['--new-cohort']),/CONFLICTING/);
});
