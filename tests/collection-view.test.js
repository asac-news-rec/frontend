import {test} from 'node:test';
import assert from 'node:assert/strict';
import {viewedArticles} from '../scripts/logging-load/collection-view.mjs';
import {interestClicks} from '../scripts/logging-load/interest.mjs';

test('synthetic viewport limits exposure and click selection to viewed articles',()=>{
 const items=Array.from({length:20},(_,i)=>({article_id:String(i),category:'스포츠'}));
 const viewed=viewedArticles(items,2);
 assert.deepEqual(viewed.map(i=>i.article_id),['2','3','4','5','6']);
 const choice=interestClicks({origin_persona_id:'synthetic-sports'},viewed,2,2,{});
 assert.equal(choice.selected.length,2);assert(choice.selected.every(i=>viewed.includes(i)));
 assert.equal(viewed.length-choice.selected.length,3);
 assert.equal(interestClicks({origin_persona_id:'synthetic-sports'},viewed,0,2,{}).selected.length,0);
 assert.deepEqual(viewedArticles(items.slice(0,2),30),items.slice(0,2));
 assert.deepEqual(viewedArticles([],0),[]);
});
