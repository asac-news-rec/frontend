import {extractArticleTopics,unitRandom} from './nemotron-personas.mjs';

export const TOPIC_POLICY='topic-overlap-v1';
const keyOf=({category,topic})=>JSON.stringify([category,topic]);

export function chooseByTopics(context,seed='42') {
 const probability=context.behavior?.preferred_click_probability;
 if(typeof context.reader_id!=='string'||!context.reader_id||!Array.isArray(context.interests)||!Number.isFinite(probability)||probability<0||probability>1)throw new Error('INVALID_TOPIC_PROFILE');
 const readerTopics=new Map();
 for(const interest of context.interests){
  if(typeof interest.category!=='string'||!Array.isArray(interest.topics)||!Array.isArray(interest.matches))throw new Error('TOPIC_PROFILE_RECLASSIFY_REQUIRED');
  for(const topic of interest.topics){
   if(typeof topic!=='string'||!topic)throw new Error('INVALID_TOPIC_PROFILE');
   const evidence=interest.matches.filter(m=>m.topic===topic);
   if(!evidence.length||evidence.some(m=>!Number.isFinite(m.weight)||m.weight<=0||m.weight>3))throw new Error('INVALID_TOPIC_EVIDENCE');
   const key=keyOf({category:interest.category,topic});
   readerTopics.set(key,Math.max(readerTopics.get(key)??0,...evidence.map(m=>m.weight)));
  }
 }
 if(!Array.isArray(context.articles)||!context.articles.length||context.articles.some(a=>!a||typeof a.article_id!=='string'||!a.article_id||typeof a.title!=='string'||(a.summary!==undefined&&typeof a.summary!=='string')))throw new Error('INVALID_TOPIC_ARTICLES');
 if(new Set(context.articles.map(a=>a.article_id)).size!==context.articles.length)throw new Error('DUPLICATE_ARTICLE_ID');
 const scores=context.articles.map(article=>{
  const matched=new Map();
  for(const [field,multiplier] of [['title',2],['summary',1]]){
   for(const item of extractArticleTopics(article[field]??'')){
    const key=keyOf(item),readerWeight=readerTopics.get(key);
    if(!readerWeight||matched.has(key))continue; // Title wins; repeated words cannot inflate weight.
    matched.set(key,{...item,field,reader_weight:readerWeight,weight:readerWeight*multiplier});
   }
  }
  const matched_topics=[...matched.values()];
  return {article_id:article.article_id,weight:matched_topics.reduce((sum,m)=>sum+m.weight,0),matched_topics};
 });
 const decision={policy:TOPIC_POLICY,assumption:true,click_probability:probability,candidate_scores:scores};
 const pool=scores.filter(s=>s.weight>0).sort((a,b)=>a.article_id<b.article_id?-1:a.article_id>b.article_id?1:0);
 if(!pool.length)return {article_id:null,decision:{...decision,reason:'no_matching_topic',click_probability:0}};
 if(unitRandom(seed,`${context.reader_id}:topic-click`)>=probability)return {article_id:null,decision:{...decision,reason:'probability_skip'}};
 let draw=unitRandom(seed,`${context.reader_id}:topic-article`)*pool.reduce((sum,a)=>sum+a.weight,0);
 for(const article of pool){
  draw-=article.weight;
  if(draw<0)return {article_id:article.article_id,decision:{...decision,reason:'matched_topic'}};
 }
 throw new Error('TOPIC_SELECTION_FAILED');
}
