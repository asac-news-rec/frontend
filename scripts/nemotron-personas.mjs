import {createHash} from 'node:crypto';
import {readFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

export const DATASET = 'nvidia/Nemotron-Personas-Korea';
const DATASET_URL = `https://huggingface.co/datasets/${DATASET}`;
// Local demonstration categories, not the backend category contract.
const TOPICS = {
 'IT·과학': ['인공지능','AI','ICT','IT','소프트웨어','프로그래밍','데이터 분석','매출 데이터','과학','천문','반도체','개발자','자동화','로봇'],
 '스포츠': ['스포츠','축구','야구','농구','자전거','달리기','러닝','운동','수영','등산','배드민턴','골프','라운딩','헬스','테니스','탁구','요가'],
 '문화': ['예술','사진','전시','독서','책 읽기','영화','음악','그림','공연','미술관','미술','문학','시집','트로트','연극','드라마','넷플릭스','콘솔 게임','보드게임'],
 '사회': ['정책','공공행정','봉사','공동체','교육','환경 보호','복지','시사','법규'],
 '생활': ['요리','음식','건강','여행','정원','육아','식사','맛집','미식','식도락','빵집','디저트','먹방','외식','메이크업','뷰티','식단','살림','집수리','산책','사우나'],
};
const TEXT_FIELDS = ['persona','professional_persona','hobbies_and_interests','skills_and_expertise'];
// Hobbies are stronger evidence than job descriptions; skills alone are not preferences.
const INTEREST_FIELDS = {hobbies_and_interests:3,persona:2,professional_persona:1};
const TOPIC_GROUPS = [
 ['인공지능','AI'],['미술','미술관','전시','그림'],['독서','책 읽기'],
 ['골프','라운딩'],['달리기','러닝'],['드라마','넷플릭스'],['메이크업','뷰티'],
];
const topicOf = keyword => TOPIC_GROUPS.find(group=>group.includes(keyword))?.[0]??keyword;
// Korean particles are allowed, arbitrary compound words are not (시집간, 사회운동).
const END = '(?=$|[^가-힣A-Za-z]|(?:에는|에서는|에서|으로|이랑|하고|처럼|보다|까지|부터|이나|이며|에|의|은|는|이|가|을|를|와|과|도|만|로|랑|길)(?=$|[^가-힣A-Za-z]))';
function keywordPattern(keyword) {
 const variants={
  '책 읽기':'책(?:을|도)?\\s*읽(?:기|는|고|으며|는다|습니다|어요)?',
  '산책':'산책(?:로|길|하며|하는|한다)?',
  '헬스':'헬스(?:장)?','골프':'골프(?:장)?','복지':'복지(?:관)?',
  '문학':'문학(?:적(?:인)?)?','예술':'예술(?:적(?:인)?)?',
 };
 const body=variants[keyword]??keyword;
 return new RegExp(`(?<![가-힣A-Za-z])${body}${END}`,'gi');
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

export function reclassifyPersona(persona) {
 if(persona?.is_synthetic!==true || typeof persona.origin_persona_id!=='string' || persona.reader_id!==`synthetic-nemotron-${hash(persona.origin_persona_id).slice(0,24)}` || typeof persona.persona!=='string')throw new Error('INVALID_GENERATED_PERSONA');
 const fields=persona.source_fields??Object.fromEntries([...persona.persona.matchAll(/(?:^|\n)(persona|professional_persona|hobbies_and_interests|skills_and_expertise): ([\s\S]*?)(?=\n(?:persona|professional_persona|hobbies_and_interests|skills_and_expertise): |$)/g)].map(m=>[m[1],m[2]]));
 if(typeof fields.persona!=='string'||!fields.persona.trim()||TEXT_FIELDS.some(f=>fields[f]!==undefined&&typeof fields[f]!=='string'))throw new Error('INVALID_SOURCE_FIELDS');
 return {...persona,source_fields:fields,interests:inferInterests(fields),provenance:{...persona.provenance,transform_version:3}};
}
const hash = value => createHash('sha256').update(value).digest('hex');
export function unitRandom(seed, key) { return parseInt(hash(`${seed}\0${key}`).slice(0,13),16) / 0x10000000000000; }

export function convertPersonas(rows, {count=20, seed='42', source={}}={}) {
 if (!Array.isArray(rows) || !Number.isSafeInteger(count) || count<1 || count>10000) throw new Error('INVALID_ROWS_OR_COUNT');
 const unique = new Map();
 let duplicates=0;
 for (const [index,row] of rows.entries()) {
  if (!row || typeof row.uuid!=='string' || !row.uuid.trim() || typeof row.persona!=='string' || !row.persona.trim()) throw new Error(`INVALID_SOURCE_ROW_${index}: uuid and persona required`);
  for (const field of TEXT_FIELDS) if (row[field]!==undefined && row[field]!==null && typeof row[field]!=='string') throw new Error(`INVALID_SOURCE_FIELD_${index}_${field}`);
  const uuid=row.uuid.trim();
  if (unique.has(uuid)) { duplicates++; continue; }
  unique.set(uuid,row);
 }
 if (unique.size<count) throw new Error(`INSUFFICIENT_PERSONAS: requested ${count}, unique ${unique.size}`);
 const selected=[...unique.entries()].sort(([a],[b])=>hash(`${seed}\0${a}`).localeCompare(hash(`${seed}\0${b}`))).slice(0,count);
 const personas=selected.map(([uuid,row])=>{
  const interests=inferInterests(row);
  return {
   reader_id:`synthetic-nemotron-${hash(uuid).slice(0,24)}`,
   persona:TEXT_FIELDS.filter(field=>row[field]?.trim()).map(field=>`${field}: ${row[field].trim()}`).join('\n'),
   source_fields:Object.fromEntries(TEXT_FIELDS.filter(field=>typeof row[field]==='string').map(field=>[field,row[field]])),
   is_synthetic:true,
   origin_persona_id:uuid,
   provenance:{dataset:DATASET,url:DATASET_URL,license:'CC-BY-4.0',...source,row_sha256:hash(JSON.stringify(row)),transform_version:3},
   profile:{age:row.age??null,occupation:row.occupation??null,province:row.province??null},
   interests,
   behavior:{policy:'keyword-category-v1',assumption:true,preferred_click_probability:0.7,other_click_probability:0.05},
  };
 });
 return {personas,summary:{input_rows:rows.length,unique_rows:unique.size,duplicates,selected:personas.length,seed:String(seed),without_interests:personas.filter(p=>!p.interests.length).length,category_counts:Object.fromEntries(Object.keys(TOPICS).map(category=>[category,personas.filter(p=>p.interests.some(i=>i.category===category)).length]))}};
}

export function chooseByRules(context, seed='42') {
 const behavior=context.behavior;
 if (!Array.isArray(context.interests) || behavior?.policy!=='keyword-category-v1' || ![behavior.preferred_click_probability,behavior.other_click_probability].every(p=>Number.isFinite(p)&&p>=0&&p<=1)) throw new Error('INVALID_RULE_PROFILE');
 if (!Array.isArray(context.articles) || !context.articles.length || context.articles.some(a=>typeof a.category!=='string')) throw new Error('RULE_ARTICLE_CATEGORY_REQUIRED');
 const preferred=context.articles.filter(a=>context.interests.some(i=>i.category===a.category));
 const probability=preferred.length?behavior.preferred_click_probability:behavior.other_click_probability;
 if (unitRandom(seed,`${context.reader_id}:click`)>=probability) return {article_id:null};
 const pool=preferred.length?preferred:context.articles;
 const index=Math.floor(unitRandom(seed,`${context.reader_id}:article`)*pool.length);
 return {article_id:pool[index].article_id};
}

export async function fetchRows({limit=200,offset=0,fetchImpl=fetch}={}) {
 if (!Number.isSafeInteger(limit)||limit<1||limit>10000||!Number.isSafeInteger(offset)||offset<0) throw new Error('INVALID_FETCH_RANGE');
 const rows=[];
 while (rows.length<limit) {
  const length=Math.min(100,limit-rows.length);
  const url=new URL('https://datasets-server.huggingface.co/rows');
  url.search=new URLSearchParams({dataset:DATASET,config:'default',split:'train',offset:String(offset+rows.length),length:String(length)}).toString();
  const response=await fetchImpl(url,{signal:AbortSignal.timeout(30000)});
  if (!response.ok) throw new Error(`NEMOTRON_HTTP_${response.status}`);
  const body=await response.json();
  if (!Array.isArray(body.rows) || body.rows.length>length || body.rows.some(item=>!item.row || item.truncated_cells?.length)) throw new Error('INVALID_OR_TRUNCATED_DATASET_ROWS');
  if (!body.rows.length) break;
  rows.push(...body.rows.map(item=>item.row));
 }
 return rows;
}

async function main() {
 const {values}=parseArgs({options:{input:{type:'string'},output:{type:'string'},count:{type:'string',default:'20'},seed:{type:'string',default:'42'},'pool-size':{type:'string',default:'200'},offset:{type:'string',default:'0'},reclassify:{type:'boolean'},help:{type:'boolean'}}});
 if (values.help) { console.log('node scripts/nemotron-personas.mjs [--input local.json|local.jsonl] --output data/personas.json [--count 20 --seed 42 --pool-size 200 --offset 0] [--reclassify --input generated.json]'); return; }
 const count=Number(values.count),limit=Number(values['pool-size']),offset=Number(values.offset);
 if (!values.output) throw new Error('OUTPUT_REQUIRED');
 if(values.reclassify&&!values.input)throw new Error('RECLASSIFY_INPUT_REQUIRED');
 if (!Number.isSafeInteger(count)||count<1||count>10000) throw new Error('INVALID_COUNT');
 let rows;
 if (values.input) {
  const raw=readFileSync(values.input,'utf8').replace(/^\uFEFF/,'').trim();
  rows=values.input.endsWith('.jsonl')?raw.split(/\r?\n/).filter(line=>line.trim()).map(line=>JSON.parse(line)):JSON.parse(raw);
 } else {
  if (count>limit) throw new Error('COUNT_EXCEEDS_POOL_SIZE');
  rows=await fetchRows({limit,offset});
 }
 const source={input_kind:values.input?'local-export':'huggingface-rows',input_sha256:hash(JSON.stringify(rows)),...(!values.input?{offset,pool_size:limit}:{})};
 if(values.reclassify&&(!Array.isArray(rows)||!rows.length))throw new Error('INVALID_GENERATED_PERSONAS');
 const {personas,summary}=values.reclassify?{personas:rows.map(reclassifyPersona),summary:{reclassified:rows.length}}:convertPersonas(rows,{count,seed:values.seed,source});
 const output=resolve(values.output);
 mkdirSync(dirname(output),{recursive:true});
 writeFileSync(output,JSON.stringify(personas,null,2)+'\n',{flag:'wx'});
 console.log(JSON.stringify({output,...summary}));
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) main().catch(error=>{console.error(error.message);process.exitCode=1;});
