import {readFileSync} from 'node:fs';

export function simulatorToken(env,base){
 const token=env.COLLECT_SIMULATOR_TOKEN??(env.COLLECT_SIMULATOR_TOKEN_FILE?readFileSync(env.COLLECT_SIMULATOR_TOKEN_FILE,'utf8').trim():'');
 if(token&&!/^[A-Za-z0-9_-]{32,128}$/.test(token))throw new Error('INVALID_SIMULATOR_TOKEN');
 if(!token&&!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(base))throw new Error('REMOTE_COLLECTION_REQUIRES_SIMULATOR_TOKEN');
 return token;
}
