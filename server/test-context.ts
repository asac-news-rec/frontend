import {timingSafeEqual} from 'node:crypto';
import type {IncomingMessage} from 'node:http';
export interface TestContext {test_run_id:string;test_purpose:'load_test'|'recommendation_validation'}
export function readTestContext(req:IncomingMessage,token?:string):TestContext|undefined{
 const run=req.headers['x-news-test-run-id'],purpose=req.headers['x-news-test-purpose'],provided=req.headers['x-news-test-token'];
 if(run===undefined&&purpose===undefined&&provided===undefined)return;
 if(!token||typeof provided!=='string'||Buffer.byteLength(provided)!==Buffer.byteLength(token)||!timingSafeEqual(Buffer.from(provided),Buffer.from(token)))throw new Error('TEST_AUTH_REQUIRED');
 if(typeof run!=='string'||!/^[-a-zA-Z0-9_]{1,80}$/.test(run)||typeof purpose!=='string'||!['load_test','recommendation_validation'].includes(purpose))throw new Error('INVALID_TEST_CONTEXT');
 return {test_run_id:run,test_purpose:purpose as TestContext['test_purpose']};
}
