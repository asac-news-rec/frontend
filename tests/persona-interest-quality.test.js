import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {inferInterests} from '../scripts/nemotron-personas.mjs';

// Hand-authored regression cases, not a representative or held-out accuracy benchmark.
const cases=JSON.parse(readFileSync(new URL('./fixtures/persona-interest-cases.json',import.meta.url),'utf8'));
test('interest regression corpus measures both false positives and missed labels',t=>{
 let tp=0,fp=0,fn=0,exact=0;
 for(const item of cases){
  const result=inferInterests({hobbies_and_interests:item.text});
  const actual=result.map(i=>i.category).sort(),expected=[...item.categories].sort();
  tp+=actual.filter(c=>expected.includes(c)).length;
  fp+=actual.filter(c=>!expected.includes(c)).length;
  fn+=expected.filter(c=>!actual.includes(c)).length;
  if(JSON.stringify(actual)===JSON.stringify(expected))exact++;
  assert.deepEqual(actual,expected,item.text);
  if(item.topics)assert.deepEqual(result.flatMap(i=>i.topics).sort(),[...item.topics].sort(),item.text);
  if(item.score!==undefined)assert.equal(result[0].score,item.score,item.text);
 }
 t.diagnostic(JSON.stringify({cases:cases.length,exact,tp,fp,fn,precision:tp/(tp+fp),recall:tp/(tp+fn)}));
});
