import {test} from 'node:test';
import assert from 'node:assert/strict';
import {convertPersonas} from '../scripts/nemotron-personas.mjs';
import {nemotronDataset,topicSnapshot} from '../scripts/logging-load/nemotron-input.mjs';
import {interestClicks,interestCategories} from '../scripts/logging-load/interest.mjs';

const profile=text=>convertPersonas([{uuid:'fixture-'+text,persona:text}],{count:1}).personas[0];
test('100 distinct Nemotron profiles bind one-to-one, including unknown interests',()=>{
 const p=convertPersonas(Array.from({length:100},(_,i)=>({uuid:`fixture-${i}`,persona:i%2?'골프를 즐긴다.':'차분한 사람이다.'})),{count:100}).personas;
 const data=nemotronDataset(p);
 assert.equal(data.groups.length,100);
 assert.equal(new Set(data.groups.map(g=>g.reader.reader_key)).size,100);
 assert.deepEqual(data.groups.map(g=>g.reader.reader_key),p.map(r=>r.reader_id));
 assert.throws(()=>nemotronDataset([p[0],p[0]]),/DUPLICATE/);
 assert.throws(()=>nemotronDataset([{...p[0],is_synthetic:false}]),/INVALID/);
});
test('collector uses topic choice, preserves no-click, and does not invent backend categories',()=>{
 const p=profile('골프를 즐긴다.');p.behavior.preferred_click_probability=1;
 const r=nemotronDataset([p]).groups[0].reader;
 const articles=[{article_id:'football',title:'축구 소식',category:'스포츠'},{article_id:'golf',title:'골프 소식',category:'스포츠'}];
 assert.deepEqual(interestCategories(r),[]);
 assert.equal(interestClicks(r,articles,1,0).selected[0].article_id,'golf');
 assert.equal(interestClicks(r,[articles[0]],1,0).selected.length,0);
 const snapshot=topicSnapshot(r,articles);
 assert.equal(snapshot.topic_match_ratio,0.5);assert.equal(snapshot.interest_match_ratio,null);
 assert.equal(topicSnapshot(r,[{article_id:'missing'}]).topic_match_ratio,null);
 assert.deepEqual(topicSnapshot({origin_persona_id:'synthetic-tech'},articles),{});
});
