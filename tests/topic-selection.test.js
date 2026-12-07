import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {inferInterests,convertPersonas} from '../scripts/nemotron-personas.mjs';
import {chooseByTopics} from '../scripts/topic-selection.mjs';
import {runTopicDemo} from '../scripts/run-topic-demo.mjs';
const scenario=JSON.parse(readFileSync(new URL('../examples/topic-selection-scenario.json',import.meta.url),'utf8'));
const context=(text,articles=scenario.articles)=>({reader_id:'synthetic-test',interests:inferInterests({hobbies_and_interests:text}),behavior:{preferred_click_probability:1},articles});

test('same-category readers choose different topics and unrelated candidates never substitute',()=>{
 const golf=chooseByTopics(context('골프를 즐긴다.'));
 const football=chooseByTopics(context('축구를 즐긴다.'));
 assert.equal(golf.article_id,'fixture-golf');assert.equal(football.article_id,'fixture-football');
 assert.equal(golf.decision.candidate_scores.find(a=>a.article_id==='fixture-football').weight,0);
 const none=chooseByTopics(context('골프를 즐긴다.',scenario.articles.filter(a=>a.article_id!=='fixture-golf')));
 assert.equal(none.article_id,null);assert.equal(none.decision.reason,'no_matching_topic');
 assert.equal(chooseByTopics(context('차분한 사람이다.')).article_id,null);
 const skip=chooseByTopics({...context('골프를 즐긴다.'),behavior:{preferred_click_probability:0}});
 assert.equal(skip.article_id,null);assert.equal(skip.decision.reason,'probability_skip');
});

test('title and summary evidence is weighted once and recommendation scores/rank do not affect selection',()=>{
 const c=context('AI를 즐긴다.');
 const result=chooseByTopics(c);
 assert.equal(result.decision.candidate_scores.find(a=>a.article_id==='fixture-ai').weight,6);
 assert.equal(result.decision.candidate_scores.find(a=>a.article_id==='fixture-ai-summary').weight,3);
 const changed={...c,articles:[...c.articles].reverse().map((a,i)=>({...a,position:i+1,score:i*1000,model_score:999,category:'wrong-label'}))};
 assert.equal(chooseByTopics(changed).article_id,result.article_id);
 const repeated=chooseByTopics({...c,articles:c.articles.map(a=>a.article_id==='fixture-ai'?{...a,title:'AI AI 인공지능 AI'}:a)});
 assert.equal(repeated.decision.candidate_scores.find(a=>a.article_id==='fixture-ai').weight,6);
});

test('stronger reader evidence changes weighted choices across deterministic trials',()=>{
 const articles=[{article_id:'golf',title:'골프 소식'},{article_id:'photo',title:'사진 소식'}];
 const c={...context('',articles),interests:inferInterests({hobbies_and_interests:'골프를 즐긴다.',professional_persona:'사진 관련 업무를 한다.'})};
 let golf=0,photo=0;
 for(let i=0;i<1000;i++){const r=chooseByTopics(c,String(i));if(r.article_id==='golf')golf++;else photo++;}
 assert.ok(golf>photo*2,`${golf}/${photo}`);assert.ok(photo>0);
});

test('legacy profiles and malformed candidates fail explicitly',()=>{
 const c=context('골프를 즐긴다.');
 assert.throws(()=>chooseByTopics({...c,interests:[{category:'스포츠',evidence:['골프']}]}),/RECLASSIFY_REQUIRED/);
 assert.throws(()=>chooseByTopics({...c,articles:[c.articles[0],c.articles[0]]}),/DUPLICATE_ARTICLE/);
 assert.throws(()=>chooseByTopics({...c,articles:[{article_id:'bad',title:'골프',summary:42}]}),/INVALID_TOPIC_ARTICLES/);
 assert.throws(()=>chooseByTopics({...c,behavior:{preferred_click_probability:NaN}}),/INVALID_TOPIC_PROFILE/);
 const p=convertPersonas([{uuid:'fixture',persona:'골프를 즐긴다.'}],{count:1}).personas[0];
 assert.doesNotThrow(()=>chooseByTopics({...p,articles:scenario.articles}));
});

test('offline 200-trial demo distinguishes readers, preserves no-click and validates every click linkage',async()=>{
 const report=await runTopicDemo(scenario);
 assert.equal(report.readers.length,5);assert.equal(report.logging_server_used,false);
 const [golf,football,ai,photo,gardening]=report.readers;
 assert.deepEqual(Object.keys(golf.selected_articles),['fixture-golf']);
 assert.deepEqual(Object.keys(football.selected_articles),['fixture-football']);
 assert.deepEqual(Object.keys(photo.selected_articles),['fixture-photo']);
 assert.ok(ai.selected_articles['fixture-ai']>ai.selected_articles['fixture-ai-summary']);
 assert.equal(gardening.no_clicks,200);assert.equal(gardening.no_click_reasons.no_matching_topic,200);
 for(const r of [golf,football,ai,photo]){assert.ok(r.clicks>0);assert.ok(r.no_clicks>0);assert.equal(r.clicks+r.no_clicks,200);}
 assert.equal(report.verified_click_links,report.readers.reduce((sum,r)=>sum+r.clicks,0));
 const again=await runTopicDemo(scenario);assert.deepEqual(again.readers,report.readers);
});

test('CLI topic demo runs without credentials and refuses output overwrite',()=>{
 const dir=mkdtempSync(join(tmpdir(),'topic-demo-'));
 try{
  const output=join(dir,'report.json');
  const args=['scripts/run-topic-demo.mjs','--trials','10','--output',output];
  const env={...process.env,OPENROUTER_API_KEY:'',LOGGING_TOKEN:''};
  const first=spawnSync(process.execPath,args,{encoding:'utf8',env});assert.equal(first.status,0,first.stderr);assert.ok(existsSync(output));
  const before=readFileSync(output,'utf8');const second=spawnSync(process.execPath,args,{encoding:'utf8',env});assert.notEqual(second.status,0);assert.equal(readFileSync(output,'utf8'),before);
  const personas=join(dir,'personas.json'),articles=join(dir,'articles.json'),experiment=join(dir,'experiment.json');
  writeFileSync(personas,JSON.stringify(scenario.readers.map(r=>({...r,interests:inferInterests({hobbies_and_interests:r.persona}),behavior:{preferred_click_probability:1}}))));
  writeFileSync(articles,JSON.stringify(scenario.articles));
  const run=spawnSync(process.execPath,['scripts/run-synthetic-experiment.mjs','--selection','topics','--personas',personas,'--articles',articles,'--output',experiment],{encoding:'utf8',env});
  assert.equal(run.status,0,run.stderr);
  const saved=JSON.parse(readFileSync(experiment,'utf8'));
  assert.equal(saved.mode,'topic-selection-only');assert.equal(saved.model,null);assert.equal(saved.logging_server_used,false);
  assert.equal(saved.results[0].decision.policy,'topic-overlap-v1');
  assert.equal(saved.results[0].selected_article_id,'fixture-golf');assert.equal(saved.results[4].selected_article_id,null);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
