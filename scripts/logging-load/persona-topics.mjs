// Pure shared topic rules for Node and k6. No filesystem or credentials.
// Local demonstration categories, not the backend category contract.
export const TOPICS = {
 'IT·과학': ['인공지능','AI','ICT','IT','소프트웨어','프로그래밍','데이터 분석','매출 데이터','과학','천문','반도체','개발자','자동화','로봇'],
 '스포츠': ['스포츠','축구','야구','농구','자전거','달리기','러닝','운동','수영','등산','배드민턴','골프','라운딩','헬스','테니스','탁구','요가'],
 '문화': ['예술','사진','전시','독서','책 읽기','영화','음악','그림','공연','미술관','미술','문학','시집','트로트','연극','드라마','넷플릭스','콘솔 게임','보드게임'],
 '사회': ['정책','공공행정','봉사','공동체','교육','환경 보호','복지','시사','법규'],
 '생활': ['요리','음식','건강','여행','정원','육아','식사','맛집','미식','식도락','빵집','디저트','먹방','외식','메이크업','뷰티','식단','살림','집수리','산책','사우나'],
};
export const TEXT_FIELDS = ['persona','professional_persona','hobbies_and_interests','skills_and_expertise'];
// Hobbies are stronger evidence than job descriptions; skills alone are not preferences.
const INTEREST_FIELDS = {hobbies_and_interests:3,persona:2,professional_persona:1};
const TOPIC_GROUPS = [
 ['인공지능','AI'],['미술','미술관','전시','그림'],['독서','책 읽기'],
 ['골프','라운딩'],['달리기','러닝'],['드라마','넷플릭스'],['메이크업','뷰티'],
];
const topicOf = keyword => TOPIC_GROUPS.find(group=>group.includes(keyword))?.[0]??keyword;
// Korean particles are allowed, arbitrary compound words are not (시집간, 사회운동).
const END = '(?=$|[^가-힣A-Za-z]|(?:에는|에서는|에서|으로|이랑|하고|처럼|보다|까지|부터|이나|이며|에|의|은|는|이|가|을|를|와|과|도|만|로|랑|길)(?=$|[^가-힣A-Za-z]))';
const compiledPatterns=new Map();
function keywordPattern(keyword) {
 if(compiledPatterns.has(keyword)){const pattern=compiledPatterns.get(keyword);pattern.lastIndex=0;return pattern;}
 const variants={
  '책 읽기':'책(?:을|도)?\\s*읽(?:기|는|고|으며|는다|습니다|어요)?',
  '산책':'산책(?:로|길|하며|하는|한다)?',
  '헬스':'헬스(?:장)?','골프':'골프(?:장)?','복지':'복지(?:관)?',
  '문학':'문학(?:적(?:인)?)?','예술':'예술(?:적(?:인)?)?',
 };
 const body=variants[keyword]??keyword;
 const pattern=new RegExp(`(?<![가-힣A-Za-z])${body}${END}`,'gi');
 compiledPatterns.set(keyword,pattern);return pattern;
}
export function inferInterests(row) {
 return Object.entries(TOPICS).map(([category,words])=>{
  const matches=[];
  for(const [field,weight] of Object.entries(INTEREST_FIELDS)) {
   const text=row[field]??'';
   for(const sentence of text.split(/(?:하지만|지만|반면에?|그런데|[.!?\n,;])+/).map(s=>s.trim()).filter(Boolean)) {
    for(const keyword of words) {
     for(const match of sentence.matchAll(keywordPattern(keyword))) {
     // Conservative local exclusion only, not general Korean sentiment understanding.
     const tail=sentence.slice(match.index+match[0].length);
     if(/^[^,;]{0,24}?(?:관심(?:이|은|도)?\s*없|좋아하지\s*않|즐기지\s*않|싫어|기피)/.test(tail))continue;
     matches.push({keyword,topic:topicOf(keyword),field,excerpt:sentence,weight});
     }
    }
   }
  }
  const evidence=[...new Set(matches.map(m=>m.keyword))];
  const topics=[...new Set(matches.map(m=>m.topic))];
  const score=topics.reduce((sum,topic)=>sum+Math.max(...matches.filter(m=>m.topic===topic).map(m=>m.weight)),0);
  return {category,evidence,topics,matches,score};
 }).filter(item=>item.evidence.length).sort((a,b)=>b.score-a.score).slice(0,3);
}

// Article text describes a subject, not a reader's liking/disliking of that subject.
export function extractArticleTopics(text) {
 if(typeof text!=='string')throw new Error('INVALID_ARTICLE_TEXT');
 return Object.entries(TOPICS).flatMap(([category,words])=>{
  const topics=new Set(words.filter(word=>keywordPattern(word).test(text)).map(topicOf));
  return [...topics].map(topic=>({category,topic}));
 });
}

export const TOPIC_POLICY='topic-overlap-v1';
const keyOf=({category,topic})=>JSON.stringify([category,topic]);

export function chooseTopics(context,seed,unitRandom) {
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
