import {readFileSync,writeFileSync,mkdirSync,renameSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {chooseByTopics} from './topic-selection.mjs';
import {chooseWithLlm,readerRequest,DEFAULT_READER_MODEL} from './llm-reader-selection.mjs';

export function comparisonCases(personas,fixture){
 if(personas.length<10||fixture.profiles.length!==10)throw new Error('TEN_PERSONAS_REQUIRED');
 return fixture.profiles.flatMap(p=>{
  const persona=personas[p.slot];
  if(!persona?.is_synthetic||!persona.source_fields?.hobbies_and_interests)throw new Error('SYNTHETIC_PERSONA_REQUIRED');
  return ['direct','semantic','unrelated','history'].flatMap(kind=>[0,1].map(order=>{
   const target={article_id:'candidate-a',title:kind==='semantic'?p.semantic:p.direct,summary:p.summary};
   const distractors=[{article_id:'candidate-b',title:'반도체 웨이퍼 공정 특허 출원 통계',summary:'기업별 산업용 제조 공정 특허 수를 집계한다.'},{article_id:'candidate-c',title:'국제 벌크선 운임 지수 주간 집계',summary:'원자재 화물 운송 시장의 선박 규모별 지수 변동을 다룬다.'}];
   const articles=kind==='unrelated'?distractors:[target,...distractors];
   if(order)articles.reverse();
   return {id:`${p.slot}-${kind}-${order}`,slot:p.slot,kind,order,expected:kind==='unrelated'||kind==='history'?null:target.article_id,evidence:p.evidence,
    context:{...persona,articles,recent_history:kind==='history'?[target]:[]}};
  }));
 });
}
export function summarize(results){
 const score=rows=>Object.fromEntries(['rules','rules_conditional','llm'].map(method=>{
  const valid=rows.filter(r=>!r[method].error),correct=valid.filter(r=>r[method].article_id===r.expected).length;
  return [method,{correct,total:rows.length,accuracy:rows.length?correct/rows.length:null,errors:rows.length-valid.length,mean_latency_ms:valid.length?valid.reduce((s,r)=>s+r[method].latency_ms,0)/valid.length:null}];
 }));
 return {overall:score(results),by_kind:Object.fromEntries([...new Set(results.map(r=>r.kind))].map(kind=>[kind,score(results.filter(r=>r.kind===kind))])),reported_cost_usd:results.reduce((s,r)=>s+(r.llm.usage?.cost_usd??0),0),missing_cost_count:results.filter(r=>r.llm.usage?.cost_usd==null).length,
  order_disagreements:Object.fromEntries(['rules','rules_conditional','llm'].map(method=>[method,results.filter(r=>r.order===0&&!r[method].error).filter(r=>{const other=results.find(s=>s.slot===r.slot&&s.kind===r.kind&&s.order===1);return other&&!other[method].error&&r[method].article_id!==other[method].article_id;}).length]))};
}
async function main(){
 const args=process.argv.slice(2),arg=(name,fallback)=>{const i=args.indexOf(name);return i<0?fallback:args[i+1];};
 const personaFile=arg('--personas','data/nemotron-personas-100.json'),fixtureFile=arg('--cases','examples/reader-comparison-cases.json');
 const raw=readFileSync(personaFile),fixtureRaw=readFileSync(fixtureFile),personas=JSON.parse(raw),fixture=JSON.parse(fixtureRaw);
 const expectedPersonaHash=fixture.personas_sha256??'9f3a99231938e016583db29bcc8c07a4585eead83fe9b99fcafbdc5e0f874af8';
 if(createHash('sha256').update(raw).digest('hex')!==expectedPersonaHash)throw new Error('FIXTURE_PERSONA_MISMATCH');
 const model=arg('--model',DEFAULT_READER_MODEL),cases=comparisonCases(personas,fixture);
 const output=resolve(arg('--output',`data/reader-comparison-${new Date().toISOString().replace(/[:.]/g,'-')}.json`));
 if(!process.env.OPENROUTER_API_KEY?.trim())throw new Error('OPENROUTER_API_KEY_REQUIRED');
 // Max provider price is enforced in each request. UTF-8 byte count plus
 // generous overhead bounds input tokens; no retries or automatic model fallback.
 const reserve=cases.map(c=>(Buffer.byteLength(JSON.stringify(readerRequest(c.context,model)))+2048)*0.1/1e6+300*0.5/1e6);
 const reserved=reserve.reduce((a,b)=>a+b,0);
 if(reserved>0.25)throw new Error('EXPERIMENT_BUDGET_EXCEEDED');
 mkdirSync(dirname(output),{recursive:true});writeFileSync(output,'{}\n',{flag:'wx'});
 const hash=data=>createHash('sha256').update(data).digest('hex');
 const report={model,started_at:new Date().toISOString(),completed:false,source:'simulator',candidate_data:'authored-diagnostic-fixtures',production_events_sent:0,personas_sha256:hash(raw),fixture_sha256:hash(fixtureRaw),readers:10,planned_calls:cases.length,max_reserved_usd:reserved,limitations:['Author-defined leisure-interest expectations, not human click ground truth.','First ten personas, not a representative sample.','Two candidate orders are paired checks, not independent samples.','No recommendation-server quality or event persistence evaluation.'],results:[]};
 const save=()=>{report.summary=summarize(report.results);writeFileSync(output+'.tmp',JSON.stringify(report,null,2)+'\n');renameSync(output+'.tmp',output);};
 save();
 for(const c of cases){
  const result={case_id:c.id,slot:c.slot,kind:c.kind,order:c.order,expected:c.expected,evidence:c.evidence,articles:c.context.articles,recent_history:c.context.recent_history};
  for(const [name,conditional] of [['rules',false],['rules_conditional',true]]){
   const start=performance.now();
   const context=conditional?{...c.context,behavior:{...c.context.behavior,preferred_click_probability:1}}:c.context;
   const choice=chooseByTopics(context,'42');result[name]={article_id:choice.article_id,reason:choice.decision.reason,latency_ms:performance.now()-start};
  }
  try{result.llm=await chooseWithLlm(c.context,{apiKey:process.env.OPENROUTER_API_KEY,model});}
  catch(error){result.llm={error:error.name==='TimeoutError'?'MODEL_TIMEOUT':error.message};}
  report.results.push(result);save();
  console.log(JSON.stringify({completed:report.results.length,total:cases.length,case_id:c.id,llm_error:result.llm.error??null}));
  // Fail early on credentials/provider failure rather than charging repeated failures.
  if(result.llm.error){report.stopped_reason=result.llm.error;break;}
 }
 report.completed=report.results.length===cases.length;report.finished_at=new Date().toISOString();save();
 console.log(JSON.stringify({output,completed:report.completed,summary:report.summary}));
 if(!report.completed)process.exitCode=1;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error(error.message);process.exitCode=1;});
