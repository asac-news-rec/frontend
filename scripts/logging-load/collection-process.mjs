import {writeFileSync} from 'node:fs';

// Never inherit arbitrary credentials, proxy settings, NODE_OPTIONS or K6_*.
export function collectionChildEnv(parent){
 const runtime=new Set(['path','systemroot','windir','temp','tmp','tmpdir']);
 const inputs=new Set(['BASE_URL','ALLOW_REMOTE_LOAD','PATTERNS','MAPPING','PERSONAS']);
 return Object.fromEntries(Object.entries(parent).filter(([key,value])=>value!==undefined&&(runtime.has(key.toLowerCase())||inputs.has(key))));
}

export function finishCollectionState({state,server,file,code,signal,write=writeFileSync,report=console.error}){
 let ok=true;
 try{write(file,JSON.stringify({...state.summary(),exit_code:code,signal},null,2),{flag:'wx',mode:0o600});}
 catch{ok=false;report('COLLECTION_STATE_SUMMARY_FAILED');}
 // Both cleanup operations are attempted even when persistence or one close fails.
 try{server.close();}catch{ok=false;report('COLLECTION_STATE_SERVER_CLOSE_FAILED');}
 try{state.close();}catch{ok=false;report('COLLECTION_STATE_LOCK_CLOSE_FAILED');}
 return ok;
}
