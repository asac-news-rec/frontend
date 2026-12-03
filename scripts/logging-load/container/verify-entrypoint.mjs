// Linux-only fixture: exercises the actual entrypoint with a local k6 stand-in.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';

test('entrypoint blocks a second writer and resumes identity after process-group death',{timeout:15000},async()=>{
 const root=mkdtempSync(join(tmpdir(),'collector-entry-'));
 writeFileSync(join(root,'key'),Buffer.alloc(32,7).toString('base64'),{mode:0o600});
 writeFileSync(join(root,'patterns.json'),JSON.stringify({metadata:{run_id:'fixture'},sessions:[{session_key:'s',reader_key:'r',offered_article_keys:['a'],clicks:[]}]}));
 writeFileSync(join(root,'mapping.json'),JSON.stringify({run_id:'fixture',readers:[{reader_key:'r',origin_persona_id:'synthetic-tech'}],articles:[{article_key:'a'}]}));
 const fake=join(root,'fake-k6');
 writeFileSync(fake,`#!/usr/bin/env node
const fs=require('node:fs');
(async()=>{
 const url=process.env.COLLECT_STATE_URL+'/reader/0';
 const headers={Authorization:'Bearer '+process.env.COLLECT_STATE_TOKEN};
 const r=await (await fetch(url,{headers})).json();
 if(r.reader_id&&r.reader_id!=='fixture-reader')process.exit(2);
 if(r.pending&&r.pending.event.event_id!=='fixture-event')process.exit(3);
 const resumed=!!r.reader_id;
 r.reader_id='fixture-reader';r.cookies={news_reader:'fixture-cookie'};
 r.pending={kind:'event',event:{event_id:'fixture-event'}};
 const result=await fetch(url,{method:'POST',headers,body:JSON.stringify(r)});
 if(!result.ok)process.exit(4);
 const ready=fs.readFileSync(require('node:path').join(require('node:path').dirname(process.env.PATTERNS),'ready-target'),'utf8');
 fs.writeFileSync(ready,JSON.stringify({resumed}));
 setInterval(()=>{},1000);
})();
`,{mode:0o700});
 const env={...process.env,BASE_URL:'http://127.0.0.1:1',PATTERNS:join(root,'patterns.json'),MAPPING:join(root,'mapping.json'),VUS:'1',K6_BIN:fake,COLLECT_STATE_DIR:join(root,'state'),COLLECT_KEY_FILE:join(root,'key'),COLLECT_OUTPUT_DIR:join(root,'reports'),COLLECT_VERIFY_AFTER:'0'};
 const running=new Set();
 const start=ready=>{
  writeFileSync(join(root,'ready-target'),ready);
  const child=spawn('/app/scripts/logging-load/container/entrypoint.sh',[],{env,detached:true,stdio:['ignore','pipe','pipe']});
  child.output='';child.stdout.on('data',b=>child.output+=b);child.stderr.on('data',b=>child.output+=b);
  running.add(child);child.once('close',()=>running.delete(child));return child;
 };
 const waitReady=async(path,child)=>{
  for(let i=0;i<100;i++){
   if(existsSync(path))return JSON.parse(readFileSync(path));
   assert.equal(child.exitCode,null,'fixture exited before ready: '+child.output);
   await new Promise(r=>setTimeout(r,50));
  }
  assert.fail('fixture did not become ready');
 };
 try{
  env.COLLECT_REQUIRE_EXISTING='1';
  const empty=start(join(root,'empty'));
  assert.notEqual((await once(empty,'close'))[0],0);
  assert.match(empty.output,/EXISTING_COLLECTION_STATE_REQUIRED/);
  assert.equal(existsSync(join(root,'state','meta.enc')),false);
  assert.equal(existsSync(join(root,'empty')),false,'k6 must not start without migrated state');
  env.COLLECT_REQUIRE_EXISTING='0';
  const first=start(join(root,'first'));
  assert.equal((await waitReady(join(root,'first'),first)).resumed,false);
  const competitor=start(join(root,'competitor'));
  assert.equal((await once(competitor,'close'))[0],75);
  const stopped=once(first,'close');process.kill(-first.pid,'SIGKILL');await stopped;
  env.COLLECT_REQUIRE_EXISTING='1';
  const second=start(join(root,'second'));
  assert.equal((await waitReady(join(root,'second'),second)).resumed,true);
  const terminated=once(second,'close');process.kill(-second.pid,'SIGTERM');await terminated;
  assert.equal(existsSync(join(root,'state','writer.lock')),false);
 }finally{for(const child of running){try{process.kill(-child.pid,'SIGKILL');}catch{}}}
});
