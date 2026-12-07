import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {convertPersonas,chooseByRules,fetchRows} from '../scripts/nemotron-personas.mjs';
import {runExperiment} from '../scripts/run-synthetic-experiment.mjs';

const rows=Array.from({length:30},(_,i)=>({uuid:`fixture-${i}`,persona:i%2?'축구와 야구를 즐긴다.':'소프트웨어 개발자이며 인공지능에 관심이 있다.',age:20+i,province:'서울'}));
const articles=[{article_id:'tech',position:1,title:'인공지능 소식',category:'IT·과학'},{article_id:'sport',position:2,title:'축구 소식',category:'스포츠'}];

test('seeded sampling preserves source identity, provenance and synthetic separation',()=>{
 const a=convertPersonas(rows,{count:20,seed:'same'}),b=convertPersonas([...rows].reverse(),{count:20,seed:'same'});
 assert.deepEqual(a.personas,b.personas);
 assert.notDeepEqual(a.personas,convertPersonas(rows,{count:20,seed:'other'}).personas);
 assert.equal(new Set(a.personas.map(p=>p.reader_id)).size,20);
 for(const p of a.personas){assert.equal(p.is_synthetic,true);assert.match(p.reader_id,/^synthetic-nemotron-/);assert.equal(p.provenance.license,'CC-BY-4.0');assert.ok(p.origin_persona_id);assert.equal(p.behavior.assumption,true);}
 const changed=convertPersonas(rows.map(r=>({...r,age:99,province:'부산'})),{count:20,seed:'same'});
 assert.deepEqual(a.personas.map(p=>p.interests),changed.personas.map(p=>p.interests));
});

test('duplicate rows do not create additional readers and malformed/short input fails',()=>{
 assert.equal(convertPersonas([...rows,rows[0]],{count:20}).summary.duplicates,1);
 assert.throws(()=>convertPersonas([rows[0],rows[0]],{count:2}),/INSUFFICIENT/);
 assert.throws(()=>convertPersonas([{uuid:'x'}],{count:1}),/INVALID_SOURCE/);
 assert.throws(()=>convertPersonas([{...rows[0],hobbies_and_interests:[]}],{count:1}),/INVALID_SOURCE_FIELD/);
 assert.throws(()=>convertPersonas(rows,{count:NaN}),/INVALID_ROWS_OR_COUNT/);
 const unknown=convertPersonas([{uuid:'unknown',persona:'차분한 사람'}],{count:1});
 assert.equal(unknown.summary.without_interests,1);
});

test('bounded download paginates and rejects HTTP failures and truncated data',async()=>{
 const offsets=[];
 const result=await fetchRows({limit:105,offset:40,fetchImpl:async url=>{
  offsets.push(Number(url.searchParams.get('offset')));
  return {ok:true,json:async()=>({rows:Array.from({length:Number(url.searchParams.get('length'))},()=>({row:rows[0],truncated_cells:[]}))})};
 }});
 assert.deepEqual(offsets,[40,140]);assert.equal(result.length,105);
 await assert.rejects(fetchRows({fetchImpl:async()=>({ok:false,status:429})}),/HTTP_429/);
 await assert.rejects(fetchRows({fetchImpl:async()=>({ok:true,json:async()=>({rows:[{row:rows[0],truncated_cells:['persona']}]})})}),/TRUNCATED/);
 await assert.rejects(fetchRows({limit:10001}),/INVALID_FETCH_RANGE/);
});

test('local selection preserves no-click, selects interests and links events without a server',async()=>{
 const personas=convertPersonas(rows,{count:30}).personas;
 const contexts=personas.map(p=>({...p,articles}));
 const choices=contexts.map(c=>chooseByRules(c,'42'));
 assert.deepEqual(choices,contexts.map(c=>chooseByRules(c,'42')));
 assert.ok(choices.some(c=>c.article_id===null));assert.ok(choices.some(c=>c.article_id==='tech'));assert.ok(choices.some(c=>c.article_id==='sport'));
 const report=await runExperiment({contexts,model:null,mode:'rule-selection-only',choose:c=>chooseByRules(c,'42')});
 assert.equal(report.logging_server_used,false);assert.equal(report.is_synthetic,true);
 for(const r of report.results){assert.ok(r.provenance);if(r.selected_article_id){assert.equal(r.synthetic_events[0].impression_id,r.served_records.find(a=>a.article_id===r.selected_article_id).impression_id);assert.ok(r.interests.some(i=>i.category===articles.find(a=>a.article_id===r.selected_article_id).category));}}
 await assert.rejects(runExperiment({contexts:[contexts[0],contexts[0]],choose:()=>({article_id:null})}),/DUPLICATE_READER/);
 assert.throws(()=>chooseByRules({...contexts[0],articles:[{article_id:'a'}]}),/CATEGORY_REQUIRED/);
});

test('CLI accepts JSONL, runs offline without credentials and refuses overwrites',()=>{
 const dir=mkdtempSync(join(tmpdir(),'nemotron-test-'));
 try{
  const input=join(dir,'input.jsonl'),output=join(dir,'personas.json'),candidates=join(dir,'articles.json'),report=join(dir,'report.json');
  writeFileSync(input,rows.map(r=>JSON.stringify(r)).join('\n'));writeFileSync(candidates,JSON.stringify(articles));
  const args=['scripts/nemotron-personas.mjs','--input',input,'--output',output,'--count','20'];
  let result=spawnSync(process.execPath,args,{encoding:'utf8'});assert.equal(result.status,0,result.stderr);
  const before=readFileSync(output,'utf8');result=spawnSync(process.execPath,args,{encoding:'utf8'});assert.notEqual(result.status,0);assert.equal(readFileSync(output,'utf8'),before);
  result=spawnSync(process.execPath,['scripts/run-synthetic-experiment.mjs','--selection','rules','--personas',output,'--articles',candidates,'--output',report],{encoding:'utf8',env:{...process.env,OPENROUTER_API_KEY:''}});
  assert.equal(result.status,0,result.stderr);const data=JSON.parse(readFileSync(report,'utf8'));assert.equal(data.completed,true);assert.equal(data.results.length,20);assert.equal(data.mode,'rule-selection-only');assert.equal(data.candidate_data,'user-supplied');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
