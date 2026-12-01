import {createReadStream,writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {interestReport} from './interest-report.mjs';
const input=process.argv[2],output=process.argv[3]||input?.replace(/-audit\.jsonl$/,'-readers.json');
if(!input?.endsWith('-audit.jsonl')||!output||output===input)throw new Error('AUDIT_PATH_REQUIRED');
async function* rows(){
 for await(const line of createInterface({input:createReadStream(input),crlfDelay:Infinity})){
  if(!line.trim())continue;
  try{yield JSON.parse(line);}catch{yield {kind:'malformed_audit'};}
 }
}
const report=await interestReport(rows());
writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({output,readers:report.actual_readers,...report.totals,unacknowledged_events:report.unacknowledged_events}));
if(report.identity_conflicts||report.malformed_audit_lines||report.run_ids.length!==1||report.unacknowledged_events||report.ack_without_intent||report.all_configured_readers_observed===false||report.totals.visits_started!==report.totals.visits_completed||report.totals.like_changes_without_event_ack)process.exitCode=1;
