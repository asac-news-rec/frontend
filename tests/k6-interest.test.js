import {test} from 'node:test';
import assert from 'node:assert/strict';
import {interestClicks,interestCategories} from '../scripts/logging-load/interest.mjs';
const reader={origin_persona_id:'synthetic-tech'};
const items=[{article_id:'sport',category:'스포츠'},...['a','b','c'].map(article_id=>({article_id,category:'테크·과학'}))];
test('interest selection rejects unrelated and missing categories, never substitutes rank',()=>{
 assert.deepEqual(interestClicks(reader,items,2,0).selected.map(x=>x.article_id),['a','b']);
 const empty=interestClicks(reader,[items[0],{article_id:'unknown'}],2,0);
 assert.equal(empty.eligible,0);assert.equal(empty.shortfall,2);
 assert.throws(()=>interestCategories({origin_persona_id:'unknown'}),/UNKNOWN_INTEREST/);
});
test('acknowledged history diversifies articles and allows a deliberate revisit',()=>{
 const seen={a:1,b:1};
 assert.equal(interestClicks(reader,items,1,1,seen).selected[0].article_id,'c');
 assert.equal(interestClicks(reader,items,1,3,seen).selected[0].article_id,'a');
 assert.equal(interestClicks(reader,items,0,2,seen).selected.length,0);
 const repeat=interestClicks(reader,[items[1],items[1]],3,3,seen);
 assert.equal(repeat.selected.length,1);assert.equal(repeat.shortfall,2);
 assert.deepEqual(seen,{a:1,b:1});
});
