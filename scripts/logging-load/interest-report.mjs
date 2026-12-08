// Summarize local evidence only. No cookie export or automatic recommendation pass verdict.
export async function interestReport(rows){
 const readers=new Map(),slots=new Map(),intents=new Map(),acks=new Set(),runs=new Set();
 let config=null,identityConflicts=0,malformed=0;
 for await(const row of rows){
  if(row.kind==='malformed_audit'){malformed++;continue;}
  if(row.run_id)runs.add(row.run_id);
  if(row.kind==='run_config'){config=row;continue;}
  if(!row.reader_id)continue;
  if(!readers.has(row.reader_id))readers.set(row.reader_id,{reader_id:row.reader_id,reader_slot:row.reader_slot,persona:row.persona??null,reader_key:row.reader_key,visits_started:0,visits_completed:0,clicks:0,likes:0,like_api_changes:0,articles:new Set(),baseline:null,latest_recommendation:null,recommendation_queries:0});
  const reader=readers.get(row.reader_id);
  if(row.kind==='reader_binding'){
   reader.visits_started++;reader.persona=row.persona??reader.persona;
   if(row.reader_slot!==undefined){
    if(slots.has(row.reader_slot)&&slots.get(row.reader_slot)!==row.reader_id)identityConflicts++;
    if(reader.reader_slot!==row.reader_slot)identityConflicts++;
    slots.set(row.reader_slot,row.reader_id);
   }
  }
  if(row.kind==='visit_completed')reader.visits_completed++;
  if(row.kind==='event_intent')intents.set(row.event.event_id,row);
  if(row.kind==='event_ack')acks.add(row.event_id);
  if(row.kind==='like_result'&&row.changed)reader.like_api_changes++;
  if(row.kind==='recommendation_snapshot'){
   reader.recommendation_queries++;
   if(['baseline','before_activity','first_observation'].includes(row.phase))reader.baseline=row;
   else reader.latest_recommendation=row;
  }
 }
 let unacknowledged=0;
 for(const [id,row] of intents){
  if(!acks.has(id)){unacknowledged++;continue;}
  const reader=readers.get(row.reader_id);
  if(row.event.event_type==='article_open'){reader.clicks++;reader.articles.add(row.article_id);}
  if(row.event.event_type==='like')reader.likes++;
 }
 const result=[...readers.values()].map(({articles,...r})=>{
  const before=r.baseline?.interest_match_ratio,after=r.latest_recommendation?.interest_match_ratio;
  return {...r,unique_clicked_articles:articles.size,repeat_clicks:r.clicks-articles.size,
   interest_match_delta:typeof before==='number'&&typeof after==='number'?after-before:null,
   topic_match_delta:typeof r.baseline?.topic_match_ratio==='number'&&typeof r.latest_recommendation?.topic_match_ratio==='number'?r.latest_recommendation.topic_match_ratio-r.baseline.topic_match_ratio:null};
 });
 return {run_ids:[...runs],config,actual_readers:result.length,identity_conflicts:identityConflicts,malformed_audit_lines:malformed,
  all_configured_readers_observed:config?result.length===config.readers:null,
  unacknowledged_events:unacknowledged,ack_without_intent:[...acks].filter(id=>!intents.has(id)).length,
  totals:{visits_started:result.reduce((s,r)=>s+r.visits_started,0),visits_completed:result.reduce((s,r)=>s+r.visits_completed,0),
   clicks:result.reduce((s,r)=>s+r.clicks,0),likes:result.reduce((s,r)=>s+r.likes,0),
   like_changes_without_event_ack:result.reduce((s,r)=>s+Math.max(0,r.like_api_changes-r.likes),0),
   readers_with_after_activity:result.filter(r=>r.latest_recommendation!==null).length},readers:result,
  inference_verified:false,notes:'Recommendation snapshots and category match deltas are observations only. Check feature freshness and model/fallback evidence separately; no automatic quality verdict. Cookies are not persisted.'};
}
