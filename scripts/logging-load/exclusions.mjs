import {createHash} from 'node:crypto';
export function exclusions(raw,manifest={}){
 const rows=[];let malformed=0;
 for(const line of raw.split(/\r?\n/).filter(Boolean)){try{rows.push(JSON.parse(line));}catch{malformed++;}}
 const unique=values=>[...new Set(values.filter(v=>typeof v==='string'&&v))].sort();
 const events=rows.filter(r=>r.kind==='event_intent'&&r.event);
 const feeds=rows.filter(r=>r.kind==='feed'||r.kind==='feed_received');
 const times=unique(rows.flatMap(r=>[r.served_at,r.event?.event_time]));
 return {schema_version:2,...manifest,exclusion_applied:false,audit_sha256:createHash('sha256').update(raw).digest('hex'),
  reader_ids:unique(rows.map(r=>r.reader_id)),event_ids:unique(events.map(r=>r.event.event_id)),
  impression_ids:unique([...feeds.flatMap(r=>(r.items??[]).map(i=>i.impression_id)),...events.map(r=>r.event.impression_id)]),
  run_ids:unique(rows.map(r=>r.run_id)),first_record_utc:times[0]??null,last_record_utc:times.at(-1)??null,
  malformed_audit_lines:malformed,
  limitation:'Audit-observed IDs, including unacknowledged intents. Upstream writes with lost responses may be missing; also filter server test_run_id. Time range is not an execution boundary.'};
}
