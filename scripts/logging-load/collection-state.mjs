import {createCipheriv,createDecipheriv,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,renameSync,openSync,fsyncSync,closeSync,unlinkSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {hostname} from 'node:os';
import {createServer} from 'node:http';

// Windows sync/indexing software can briefly hold an existing checkpoint open.
// Retry only the atomic replacement; never delete the last committed checkpoint.
export function replaceCheckpoint(temp,target,rename=renameSync,pause=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms)){
 for(let attempt=0;;attempt++){
  try{return rename(temp,target);}catch(error){
   if(!['EPERM','EACCES','EBUSY'].includes(error.code)||attempt===5)throw error;
   pause(50*2**attempt);
  }
 }
}

export function openCollectionState({directory,lockDirectory=directory,key,fingerprint,readers,initialSpreadMs,resumeSpreadMs=60000,requireExisting=false,now=Date.now}){
 if(!Buffer.isBuffer(key)||key.length!==32)throw new Error('STATE_KEY_MUST_BE_32_BYTES');
 mkdirSync(directory,{recursive:true,mode:0o700});
 // Container entrypoint holds a filesystem flock for the entire process tree.
 // Its per-container PID lock must not survive a Pod replacement.
 mkdirSync(lockDirectory,{recursive:true,mode:0o700});
 const lock=join(lockDirectory,'writer.lock');
 if(existsSync(lock)){
  const previous=JSON.parse(readFileSync(lock,'utf8'));
  if(previous.host!==hostname())throw new Error('STATE_LOCK_OTHER_HOST');
  let alive=true;try{process.kill(previous.pid,0);}catch(e){if(e.code==='ESRCH')alive=false;else throw e;}
  if(alive)throw new Error('STATE_ALREADY_RUNNING');
  // Never race another restarting process while reclaiming a stale file lock.
  throw new Error('STALE_STATE_LOCK_REQUIRES_OPERATOR_RECOVERY');
 }
 writeFileSync(lock,JSON.stringify({pid:process.pid,host:hostname()}),{flag:'wx',mode:0o600});
 let closed=false;
 const close=()=>{if(!closed){closed=true;unlinkSync(lock);}};
 const encrypt=(value)=>{
  const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce);
  const ciphertext=Buffer.concat([cipher.update(JSON.stringify(value)),cipher.final()]);
  return JSON.stringify({version:1,nonce:nonce.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')});
 };
 const read=(name)=>{
  const value=JSON.parse(readFileSync(join(directory,name),'utf8'));
  if(value.version!==1)throw new Error('STATE_VERSION_UNSUPPORTED');
  const cipher=createDecipheriv('aes-256-gcm',key,Buffer.from(value.nonce,'base64'));
  cipher.setAuthTag(Buffer.from(value.tag,'base64'));
  return JSON.parse(Buffer.concat([cipher.update(Buffer.from(value.ciphertext,'base64')),cipher.final()]).toString());
 };
 const write=(name,value)=>{
  const target=join(directory,name),temp=target+'.'+randomUUID()+'.tmp';
  const fd=openSync(temp,'wx',0o600);
  try{writeFileSync(fd,encrypt(value));fsyncSync(fd);}finally{closeSync(fd);}
  replaceCheckpoint(temp,target);
  if(process.platform==='linux'){
   const dirFd=openSync(directory,'r');
   try{fsyncSync(dirFd);}finally{closeSync(dirFd);}
  }
 };
 try{
  const resumed=existsSync(join(directory,'meta.enc'));
  if(requireExisting&&!resumed)throw new Error('EXISTING_COLLECTION_STATE_REQUIRED');
  const meta=resumed?read('meta.enc'):{version:1,run_id:randomUUID(),fingerprint,readers,created_at:now()};
  if(meta.fingerprint!==fingerprint||meta.readers!==readers)throw new Error('STATE_CONFIGURATION_MISMATCH');
  if(!resumed)write('meta.enc',meta);
  const cache=new Map(),started=now();
  const get=slot=>{
   if(!Number.isInteger(slot)||slot<0||slot>=readers)throw new Error('INVALID_READER_SLOT');
   if(!cache.has(slot)){
    const file=`reader-${slot}.enc`,present=existsSync(join(directory,file));
    const value=present?read(file):{revision:0,reader_id:null,cookies:{},seen:{},liked:[],clicks:0,likes:0,visits:0,next_at:started+slot*initialSpreadMs/readers,queue:null,cursor:0,pending:null,baseline_done:false};
    if(present)value.next_at=Math.max(value.next_at,started+slot*resumeSpreadMs/readers);
    cache.set(slot,value);
   }
   return structuredClone(cache.get(slot));
  };
  const save=(slot,value)=>{
   const old=get(slot);
   if(value.revision!==old.revision)throw new Error('STATE_REVISION_CONFLICT');
   if(old.reader_id&&value.reader_id!==old.reader_id)throw new Error('READER_ID_CHANGED');
   if(old.persona_reader_key&&value.persona_reader_key!==old.persona_reader_key)throw new Error('PERSONA_READER_CHANGED');
   if(old.sleep_profile&&['version','timezone','bedtime_minute','duration_minutes'].some(k=>value.sleep_profile?.[k]!==old.sleep_profile[k]))throw new Error('SLEEP_PROFILE_CHANGED');
   if(!Number.isSafeInteger(value.exposures??0)||(value.exposures??0)<(old.exposures??0))throw new Error('INVALID_EXPOSURE_COUNT');
   if(!Number.isFinite(value.next_at)||!Number.isSafeInteger(value.visits)||value.visits<old.visits||!value.cookies||typeof value.cookies!=='object'||!Array.isArray(value.liked)||!value.seen||!Number.isSafeInteger(value.clicks)||value.clicks<old.clicks||!Number.isSafeInteger(value.likes)||value.likes<old.likes||!Number.isSafeInteger(value.cursor)||value.cursor<0||(value.queue!==null&&!Array.isArray(value.queue)))throw new Error('INVALID_STATE');
   const next={...value,revision:old.revision+1};
   write(`reader-${slot}.enc`,next);cache.set(slot,structuredClone(next));return next.revision;
  };
  // Server migration must never silently replace a missing reader with a new identity.
  // Validate every decrypted checkpoint before the caller writes or sends anything.
  if(requireExisting){
   const identities=new Set();
   for(let slot=0;slot<readers;slot++){
    if(!existsSync(join(directory,`reader-${slot}.enc`)))throw new Error('EXISTING_READER_STATE_REQUIRED');
    const saved=get(slot);
    if(typeof saved.reader_id!=='string'||!saved.reader_id||!saved.cookies||Object.keys(saved.cookies).length===0)throw new Error('EXISTING_READER_IDENTITY_REQUIRED');
    if(identities.has(saved.reader_id))throw new Error('DUPLICATE_READER_IDENTITY');
    identities.add(saved.reader_id);
   }
  }
  const summary=()=>({run_id:meta.run_id,configured_readers:readers,resumed,readers:Array.from({length:readers},(_,slot)=>{
   const r=get(slot);return {reader_slot:slot,reader_id:r.reader_id,...(r.persona_reader_key?{persona_reader_key:r.persona_reader_key}:{}),visits:r.visits,clicks:r.clicks,likes:r.likes,exposures:r.exposures??0,next_at:r.next_at,pending:r.pending?.kind??null,inflight:r.queue!==null,deferred:r.deferred_visit??null};
  })});
  const auxiliaryName=name=>{if(!/^[a-z0-9-]{1,60}$/.test(name))throw new Error('INVALID_AUXILIARY_NAME');return `aux-${name}.enc`;};
  const readAux=name=>{const file=auxiliaryName(name);return existsSync(join(directory,file))?read(file):null;};
  const writeAux=(name,value)=>write(auxiliaryName(name),value);
  return {meta,resumed,get,save,summary,close,readAux,writeAux};
 }catch(e){close();throw e;}
}

export function collectionStateServer(state,token,decide){
 return createServer(async(req,res)=>{
  const reply=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  const auth=req.headers.authorization,expected='Bearer '+token;
  if(typeof auth!=='string'||Buffer.byteLength(auth)!==Buffer.byteLength(expected)||!timingSafeEqual(Buffer.from(auth),Buffer.from(expected))||req.headers.origin)return reply(403,{error:'FORBIDDEN'});
  try{
   if(req.method==='GET'&&req.url==='/meta')return reply(200,state.meta);
   const decisionMatch=/^\/decision\/(\d+)$/.exec(req.url||'');
   const match=decisionMatch??/^\/reader\/(\d+)$/.exec(req.url||'');
   if(!match)return reply(404,{error:'NOT_FOUND'});
   const slot=Number(match[1]);
   if(req.method==='GET'&&!decisionMatch)return reply(200,state.get(slot));
   if(req.method!=='POST')return reply(405,{error:'METHOD_NOT_ALLOWED'});
   let size=0;const chunks=[];
   for await(const chunk of req){size+=chunk.length;if(size>2*1024*1024)return reply(413,{error:'STATE_TOO_LARGE'});chunks.push(chunk);}
   const payload=JSON.parse(Buffer.concat(chunks).toString());
   if(decisionMatch)return decide?reply(200,await decide(slot,payload)):reply(404,{error:'DECISION_DISABLED'});
   const revision=state.save(slot,payload);return reply(200,{revision});
  }catch(error){
   // Do not print filesystem paths, state contents or cookies.
   console.error(JSON.stringify({kind:'state_operation_failed',code:error.code||(/^[A-Z_]{1,80}$/.test(error.message)?error.message:'STATE_VALIDATION_FAILED')}));
   return reply(409,{error:'STATE_OPERATION_FAILED'});
  }
 });
}
