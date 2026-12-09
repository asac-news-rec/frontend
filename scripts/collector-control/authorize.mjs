import {pathToFileURL} from 'node:url';
export function authorize(env){
 const required={GITHUB_REPOSITORY:'asac-news-rec/frontend',GITHUB_REPOSITORY_ID:'1437850587',GITHUB_ACTOR:'hosose',GITHUB_ACTOR_ID:'112751572',GITHUB_TRIGGERING_ACTOR:'hosose',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REF:'refs/heads/main',GITHUB_RUN_ATTEMPT:'1'};
 if(Object.entries(required).some(([key,value])=>env[key]!==value))throw new Error('COLLECTOR_OWNER_MAIN_FIRST_RUN_REQUIRED');
 return true;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{authorize(process.env);console.log('Authorized collector operator.');}catch(error){console.error(error.message);process.exitCode=1;}}
