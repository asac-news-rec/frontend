import {isNemotron,nemotronClicks} from './nemotron-input.mjs';
// Explicit category rules, not an LLM's interpretation of titles or recommendation quality.
const profiles={
 'synthetic-tech':['테크·과학'],
 'synthetic-sports':['스포츠'],
 'synthetic-culture':['문화'],
 'synthetic-society':['사회'],
 'synthetic-lifestyle':['건강'],
};
export function interestCategories(reader){
 if(isNemotron(reader))return [];
 const categories=profiles[reader.origin_persona_id];
 if(!categories)throw new Error('UNKNOWN_INTEREST_PERSONA');
 return [...categories];
}
export function interestClicks(reader,items,requested,visit,seen={}){
 if(!Number.isSafeInteger(requested)||requested<0||!Number.isSafeInteger(visit)||visit<0)throw new Error('INVALID_INTEREST_VISIT');
 if(isNemotron(reader))return nemotronClicks(reader,items,visit);
 const categories=interestCategories(reader);
 const eligible=items.filter(i=>categories.includes(i.category));
 const unique=[...new Map(eligible.map(i=>[i.article_id,i])).values()];
 const repeatVisit=visit%4===3;
 unique.sort((a,b)=>{
  const ac=seen[a.article_id]||0,bc=seen[b.article_id]||0;
  if(repeatVisit&&Boolean(ac)!==Boolean(bc))return ac?-1:1;
  return ac-bc||a.article_id.localeCompare(b.article_id);
 });
 const selected=unique.slice(0,requested);
 return {selected,eligible:unique.length,requested,shortfall:Math.max(0,requested-selected.length),
  policy:repeatVisit?'revisit-then-diversify':'least-clicked-first'};
}
