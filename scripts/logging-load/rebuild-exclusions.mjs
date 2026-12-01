import {readFileSync,writeFileSync} from 'node:fs';
import {exclusions} from './exclusions.mjs';
const path=process.argv[2];
if(!path?.endsWith('-audit.jsonl'))throw new Error('AUDIT_PATH_REQUIRED');
const prefix=path.slice(0,-'-audit.jsonl'.length);
let manifest={};try{manifest=JSON.parse(readFileSync(prefix+'-manifest.json','utf8'));}catch{}
const result=exclusions(readFileSync(path,'utf8'),{...manifest,source_audit:path,recovered:true,completed:false});
writeFileSync(prefix+'-exclusions-recovered.json',JSON.stringify(result,null,2)+'\n',{flag:'wx'});
