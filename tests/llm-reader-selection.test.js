import test from 'node:test';
import assert from 'node:assert/strict';
import {readerRequest,chooseWithLlm} from '../scripts/llm-reader-selection.mjs';
const context={persona:'골프를 즐긴다.',reader_id:'private-reader',cookies:'secret-cookie',expected:'secret-label',articles:[{article_id:'a',title:'골프 소식',summary:'대회 일정',score:99,position:1}]};
test('LLM receives only persona, article content and bounded reading history',()=>{
 const body=readerRequest(context),serialized=JSON.stringify(body);
 for(const secret of ['private-reader','secret-cookie','secret-label','score','position'])assert.equal(serialized.includes(secret),false);
 assert.equal(JSON.parse(body.messages[1].content).articles[0].summary,'대회 일정');
});
const fake=choice=>async()=>({ok:true,json:async()=>({model:'test',choices:[{finish_reason:'stop',message:{content:JSON.stringify(choice)}}],usage:{cost:0.001}})});
test('rejects invented candidate IDs and already-read selections; allows abstention',async()=>{
 await assert.rejects(chooseWithLlm(context,{apiKey:'test',fetchImpl:fake({article_id:'invented',reason:'x'})}),/INVALID_MODEL_CHOICE/);
 await assert.rejects(chooseWithLlm({...context,recent_history:[context.articles[0]]},{apiKey:'test',fetchImpl:fake({article_id:'a',reason:'x'})}),/ALREADY_READ/);
 const choice=await chooseWithLlm(context,{apiKey:'test',fetchImpl:fake({article_id:null,reason:'관심 없음'})});
 assert.equal(choice.article_id,null);assert.equal(choice.usage.cost_usd,0.001);
});
test('HTTP failures and truncated output do not become fabricated clicks',async()=>{
 await assert.rejects(chooseWithLlm(context,{apiKey:'test',fetchImpl:async()=>({ok:false,status:429})}),/HTTP_429/);
 await assert.rejects(chooseWithLlm(context,{apiKey:'test',fetchImpl:async()=>({ok:true,json:async()=>({choices:[{finish_reason:'length'}]})})}),/INCOMPLETE/);
});
