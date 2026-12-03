import {test} from 'node:test';
import assert from 'node:assert/strict';
import {simulatorToken} from '../scripts/logging-load/simulator-auth.mjs';

test('remote collection fails closed without a dedicated simulator credential',()=>{
 assert.throws(()=>simulatorToken({},'https://news.example'),/REQUIRES_SIMULATOR_TOKEN/);
 assert.throws(()=>simulatorToken({COLLECT_SIMULATOR_TOKEN:'short'},'https://news.example'),/INVALID_SIMULATOR_TOKEN/);
 assert.equal(simulatorToken({},'http://127.0.0.1:4173'),'');
 const token='fixture-simulator-token-1234567890';
 assert.equal(simulatorToken({COLLECT_SIMULATOR_TOKEN:token},'https://news.example'),token);
});
