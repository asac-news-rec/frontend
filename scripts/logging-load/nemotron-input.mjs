import {chooseTopics} from './persona-topics.mjs';

export const isNemotron=reader=>reader?.collection_policy==='nemotron-topics-v1';
// Portable deterministic visit RNG. Persisted queue/pending events remain authoritative on replay.
export function visitRandom(seed,key){
 let hash=2166136261;
 for(const c of `${seed}\0${key}`)hash=Math.imul(hash^c.codePointAt(0),16777619)>>>0;
 hash^=hash>>>16;hash=Math.imul(hash,0x7feb352d);hash^=hash>>>15;
 return (hash>>>0)/4294967296;
}
export function nemotronDataset(personas){
 if(!Array.isArray(personas)||!personas.length||personas.length>500)throw new Error('NEMOTRON_REQUIRES_1_TO_500_READERS');
 const ids=new Set(),origins=new Set();
 const groups=personas.map(p=>{
  if(p?.is_synthetic!==true||!/^synthetic-nemotron-[a-f0-9]{24}$/.test(p.reader_id)||typeof p.origin_persona_id!=='string'||!p.origin_persona_id||p.provenance?.dataset!=='nvidia/Nemotron-Personas-Korea'||p.provenance.transform_version!==3)throw new Error('INVALID_NEMOTRON_PROFILE');
  if(ids.has(p.reader_id)||origins.has(p.origin_persona_id))throw new Error('DUPLICATE_NEMOTRON_READER');
  ids.add(p.reader_id);origins.add(p.origin_persona_id);
  chooseTopics({...p,articles:[{article_id:'validation',title:''}]},'validate',visitRandom);
  return {reader:{...p,reader_key:p.reader_id,collection_policy:'nemotron-topics-v1'},sessions:[{clicks:[{}]}]};
 });
 return {groups,articles:[]};
}
export function nemotronClicks(reader,items,visit){
 const choice=chooseTopics({...reader,articles:items.map(i=>({...i,summary:i.summary??''}))},`visit:${visit}`,visitRandom);
 return {selected:items.filter(i=>i.article_id===choice.article_id),eligible:choice.decision.candidate_scores.filter(s=>s.weight>0).length,requested:1,shortfall:choice.article_id===null?1:0,policy:'nemotron-topics-v1',decision:choice.decision};
}
export function topicSnapshot(reader,items){
 if(!isNemotron(reader))return {};
 const known=items.filter(i=>typeof i.title==='string'&&(i.summary==null||typeof i.summary==='string'));
 const scores=known.length?chooseTopics({...reader,behavior:{preferred_click_probability:1},articles:known.map(i=>({...i,summary:i.summary??''}))},'snapshot',visitRandom).decision.candidate_scores:[];
 const matched=scores.filter(i=>i.weight>0).length;
 return {interest_match_ratio:null,topic_known:known.length,topic_matches:matched,topic_match_ratio:items.length&&known.length===items.length?matched/items.length:null,topic_scores:scores,selection_policy:'nemotron-topics-v1'};
}
