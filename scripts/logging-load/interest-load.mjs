// One permanent VU per logical reader. Stagger starts across a full reader cycle.
export function interestLoadScenarios({readers,groups,rate,duration,maxVus=readers}){
 if(![readers,groups,rate,duration,maxVus].every(n=>Number.isSafeInteger(n)&&n>0)||readers%groups!==0||maxVus!==readers)throw new Error('INTEREST_REQUIRES_BALANCED_FIXED_READERS');
 if(duration*rate<readers)throw new Error('DURATION_TOO_SHORT_FOR_ALL_READERS');
 return Object.fromEntries(Array.from({length:readers},(_,slot)=>{
  const offset=Math.round(slot*1e9/rate);
  return [`reader_${slot}`,{executor:'constant-arrival-rate',rate,timeUnit:`${readers}s`,
   startTime:`${offset}ns`,duration:`${duration*1e9-offset}ns`,preAllocatedVUs:1,maxVUs:1,gracefulStop:'30s'}];
 }));
}
export function recommendationSnapshot(items,categories,seen,topK){
 const selected=[...items].sort((a,b)=>a.position-b.position).slice(0,topK);
 const known=selected.filter(i=>typeof i.category==='string'&&i.category.length>0);
 const matched=selected.filter(i=>categories.includes(i.category));
 return {top_k:topK,returned:selected.length,category_known:known.length,interest_matches:matched.length,
  interest_match_ratio:selected.length&&known.length===selected.length?matched.length/selected.length:null,
  previously_clicked:selected.filter(i=>(seen[i.article_id]||0)>0).length,
  new_interest_articles:matched.filter(i=>!(seen[i.article_id]>0)).length,
  model_metadata_present:selected.length>0&&selected.every(i=>typeof i.model_version==='string'&&i.model_version.length>0),
  items:selected.map(i=>({article_id:i.article_id,impression_id:i.impression_id,position:i.position,title:i.title,
   category:i.category,score:i.score,model_version:i.model_version,features_as_of:i.features_as_of}))};
}
