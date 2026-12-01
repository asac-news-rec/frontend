import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readTestContext} from '../.local/server/test-context.js';
import {exclusions} from '../scripts/logging-load/exclusions.mjs';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
test('test marking requires its own token and bounded complete context',()=>{
 const token='test-only-credential-32-characters';
 assert.equal(readTestContext({headers:{}},token),undefined);
 const headers={'x-news-test-run-id':'run-1','x-news-test-purpose':'load_test','x-news-test-token':token};
 assert.deepEqual(readTestContext({headers},token),{test_run_id:'run-1',test_purpose:'load_test'});
 assert.throws(()=>readTestContext({headers},undefined));
 assert.throws(()=>readTestContext({headers:{...headers,'x-news-test-token':'wrong'}},token));
 assert.throws(()=>readTestContext({headers:{...headers,'x-news-test-purpose':'organic'}},token));
 assert.throws(()=>readTestContext({headers:{...headers,'x-news-test-run-id':'x\n'}},token));
});
test('runner writes exclusions even when k6 cannot launch and refuses overwrite',()=>{
 const dir=mkdtempSync(resolve('data/k6-runner-')),prefix=resolve(dir,'missing');
 const env={...process.env,K6_BIN:resolve(dir,'does-not-exist'),TEST_RUN_ID:'fixture',TEST_PURPOSE:'load_test',LOGGING_TEST_TOKEN:'test-only-credential-32-characters',TEST_OUTPUT_PREFIX:prefix};
 const run=()=>spawnSync(process.execPath,['scripts/logging-load/run.mjs'],{env,encoding:'utf8',timeout:10000});
 assert.equal(run().status,1);
 const first=readFileSync(prefix+'-exclusions.json','utf8');
 const data=JSON.parse(first);assert.equal(data.signal,'SPAWN_ERROR');assert.equal(data.completed,false);assert.deepEqual(data.reader_ids,[]);
 assert.equal(run().status,1);assert.equal(readFileSync(prefix+'-exclusions.json','utf8'),first);
});
test('exclusions retain unacknowledged events, zero-click readers and partial audit',()=>{
 const rows=[{kind:'reader_binding',reader_id:'no-click'},
 {kind:'feed',reader_id:'reader',items:[{impression_id:'shown'}]},
 {kind:'event_intent',reader_id:'reader',event:{event_id:'unacked',impression_id:'shown'}},
 {kind:'event_intent',reader_id:'reader',event:{event_id:'unacked',impression_id:'shown'}}];
 const out=exclusions(rows.map(JSON.stringify).join('\n')+'\n{"partial');
 assert.deepEqual(out.reader_ids,['no-click','reader']);assert.deepEqual(out.event_ids,['unacked']);
 assert.deepEqual(out.impression_ids,['shown']);assert.equal(out.malformed_audit_lines,1);
 assert.equal(out.exclusion_applied,false);
});
