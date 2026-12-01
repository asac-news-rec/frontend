import {test} from 'node:test';
import assert from 'node:assert/strict';
import {interestClicks,interestCategories} from '../scripts/logging-load/interest.mjs';
import {interestLoadScenarios,recommendationSnapshot} from '../scripts/logging-load/interest-load.mjs';
import {interestReport} from '../scripts/logging-load/interest-report.mjs';
const reader={origin_persona_id:'synthetic-tech'};
const items=[{article_id:'sport',category:'스포츠'},...['a','b','c'].map(article_id=>({article_id,category:'테크·과학'}))];
test('interest selection rejects unrelated and missing categories, never substitutes rank',()=>{
 assert.deepEqual(interestClicks(reader,items,2,0).selected.map(x=>x.article_id),['a','b']);
 const empty=interestClicks(reader,[items[0],{article_id:'unknown'}],2,0);
 assert.equal(empty.eligible,0);assert.equal(empty.shortfall,2);
 assert.throws(()=>interestCategories({origin_persona_id:'unknown'}),/UNKNOWN_INTEREST/);
});
test('reader report separates acknowledged clicks/likes and retains incomplete recommendation evidence',async()=>{
 const context={run_id:'run',reader_id:'r',reader_slot:0,persona:'synthetic-tech'};
 const report=await interestReport([
  {kind:'run_config',run_id:'run',readers:1},
  {...context,kind:'reader_binding'},
  {...context,kind:'event_intent',article_id:'a',event:{event_id:'click',event_type:'article_open'}},
  {...context,kind:'event_ack',event_id:'click'},
  {...context,kind:'event_intent',article_id:'a',event:{event_id:'like',event_type:'like'}},
  {...context,kind:'like_result',changed:true},
  {...context,kind:'recommendation_snapshot',phase:'baseline',interest_match_ratio:0.2},
  {...context,kind:'recommendation_snapshot',phase:'after_activity',interest_match_ratio:0.8},
  {...context,kind:'visit_completed'}]);
 assert.equal(report.actual_readers,1);assert.equal(report.all_configured_readers_observed,true);
 assert.equal(report.totals.clicks,1);assert.equal(report.totals.likes,0);assert.equal(report.unacknowledged_events,1);
 assert.equal(report.readers[0].like_api_changes,1);assert.equal(report.inference_verified,false);
 assert.equal(report.totals.like_changes_without_event_ack,1);assert.equal(report.totals.readers_with_after_activity,1);
 assert(Math.abs(report.readers[0].interest_match_delta-0.6)<1e-9);
});
test('100 fixed readers stagger at 20 starts/s and cannot grow dynamically',()=>{
 const scenarios=interestLoadScenarios({readers:100,groups:5,rate:20,duration:120});
 assert.equal(Object.keys(scenarios).length,100);
 assert.deepEqual(scenarios.reader_0,{executor:'constant-arrival-rate',rate:20,timeUnit:'100s',startTime:'0ns',duration:'120000000000ns',preAllocatedVUs:1,maxVUs:1,gracefulStop:'30s'});
 assert.equal(scenarios.reader_99.startTime,'4950000000ns');
 assert.equal(scenarios.reader_99.duration,'115050000000ns');
 assert.throws(()=>interestLoadScenarios({readers:100,groups:5,rate:20,duration:4}),/DURATION_TOO_SHORT/);
 assert.throws(()=>interestLoadScenarios({readers:99,groups:5,rate:20,duration:120}),/BALANCED/);
 assert.throws(()=>interestLoadScenarios({readers:100,groups:5,rate:20,duration:120,maxVus:101}),/FIXED/);
});
test('recommendation metrics use rank, retain unknowns and do not infer model quality',()=>{
 const result=recommendationSnapshot([
  {article_id:'sport',position:3,category:'스포츠',model_version:'model'},
  {article_id:'new',position:2,category:'테크·과학',model_version:'model'},
  {article_id:'old',position:1,category:'테크·과학',model_version:'model'}],['테크·과학'],{old:1},2);
 assert.equal(result.interest_match_ratio,1);assert.equal(result.previously_clicked,1);
 assert.equal(result.new_interest_articles,1);assert.equal(result.model_metadata_present,true);
 assert.deepEqual(result.items.map(i=>i.article_id),['old','new']);
 const unknown=recommendationSnapshot([{article_id:'x',position:1}],['테크·과학'],{},10);
 assert.equal(unknown.interest_match_ratio,null);assert.equal(unknown.model_metadata_present,false);
 assert.equal(recommendationSnapshot([],['테크·과학'],{},10).interest_match_ratio,null);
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
