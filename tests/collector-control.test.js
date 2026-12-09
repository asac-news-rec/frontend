import test from 'node:test';
import assert from 'node:assert/strict';
import {authorize} from '../scripts/collector-control/authorize.mjs';
const owner={GITHUB_REPOSITORY:'asac-news-rec/frontend',GITHUB_REPOSITORY_ID:'1437850587',GITHUB_ACTOR:'hosose',GITHUB_ACTOR_ID:'112751572',GITHUB_TRIGGERING_ACTOR:'hosose',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REF:'refs/heads/main',GITHUB_RUN_ATTEMPT:'1'};
test('only owner initial manual invocation from main passes',()=>{
 assert.equal(authorize(owner),true);
 for(const [key,value] of Object.entries({GITHUB_REPOSITORY:'attacker/frontend',GITHUB_REPOSITORY_ID:'1',GITHUB_ACTOR:'teammate',GITHUB_ACTOR_ID:'2',GITHUB_TRIGGERING_ACTOR:'teammate',GITHUB_EVENT_NAME:'push',GITHUB_REF:'refs/heads/feature',GITHUB_RUN_ATTEMPT:'2'}))assert.throws(()=>authorize({...owner,[key]:value}),/OWNER_MAIN_FIRST_RUN/);
 assert.throws(()=>authorize({}),/OWNER_MAIN_FIRST_RUN/);
});
