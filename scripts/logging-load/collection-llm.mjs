import {createHash} from 'node:crypto';
import {chooseWithLlm,readerRequest,DEFAULT_READER_MODEL,READER_LIMITS} from '../llm-reader-selection.mjs';
import {visitRandom} from './nemotron-input.mjs';
import {nextAwakeAt} from './collection-schedule.mjs';

const dayOf=now=>new Date(now+9*3600000).toISOString().slice(0,10);
const nextDay=now=>Math.floor((now+9*3600000)/86400000)*86400000+86400000-9*3600000;
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
export function createCollectionLlm({state,groups,apiKey,model=DEFAULT_READER_MODEL,dailyBudget=2,maxConcurrent=4,choose=chooseWithLlm,now=Date.now}){
 if(!apiKey?.trim()||!model.startsWith('deepseek/')||!Number.isFinite(dailyBudget)||dailyBudget<=0||dailyBudget>100)throw new Error('INVALID_LLM_CONFIGURATION');
 const ledger=state.readAux('llm-ledger')??{days:{},slots:{}};
 let active=0;const inflight=new Map();
 const persist=()=>state.writeAux('llm-ledger',ledger);
 let closing=false;
 const decide=async(slot,payload)=>{
  if(closing)return {status:'deferred',until:now()+60000,reason:'shutdown'};
  const saved=state.get(slot),reader=groups[slot]?.reader;
  if(!reader||!Number.isSafeInteger(payload.visit)||payload.visit!==saved.visits||!Array.isArray(saved.decision_view)||JSON.stringify(canonical(payload.articles))!==JSON.stringify(canonical(saved.decision_view)))throw new Error('LLM_PLAN_MISMATCH');
  const wake=nextAwakeAt(now(),saved.sleep_profile);
  if(wake>now())return {status:'deferred',until:wake,reason:'sleep',refresh_view:ledger.slots[slot]?.visit!==payload.visit};
  const articles=payload.articles.map(a=>({article_id:a.article_id,title:a.title,summary:a.summary??''}));
  if(articles.length>5||articles.some(a=>a.title.length>1000||a.summary.length>6000)||reader.persona.length>16000)throw new Error('LLM_INPUT_TOO_LARGE');
  const context={persona:reader.persona,articles,recent_history:saved.recent_history??[]};
  const hash=createHash('sha256').update(JSON.stringify(canonical({visit:payload.visit,context,model}))).digest('hex');
  const prior=ledger.slots[slot];
  if(prior?.visit===payload.visit){
   if(prior.hash!==hash)throw new Error('LLM_DECISION_CHANGED');
   if(inflight.has(slot))return inflight.get(slot);
   // An interrupted paid request may have reached the provider. Never pay twice.
   return prior.result??{status:'unavailable',article_id:null,reason:'interrupted_request',policy:'nemotron-llm-v1'};
  }
  if(ledger.halted)return {status:'unavailable',article_id:null,reason:'cost_bound_exceeded',policy:'nemotron-llm-v1'};
  if(active>=maxConcurrent)return {status:'deferred',until:now()+15000,reason:'concurrency_limit',refresh_view:true};
  const key=dayOf(now()),account=ledger.days[key]??{reserved:0,spent:0,calls:0};
  const reserve=(Buffer.byteLength(JSON.stringify(readerRequest(context,model)))+2048)*READER_LIMITS.prompt/1e6+READER_LIMITS.maxTokens*READER_LIMITS.completion/1e6;
  if(account.spent+account.reserved+reserve>dailyBudget)return {status:'deferred',until:nextDay(now()),reason:'daily_budget',refresh_view:true};
  // The probability gate remains outside the model and costs nothing.
  if(visitRandom(`visit:${payload.visit}`,`${reader.reader_id}:topic-click`)>=reader.behavior.preferred_click_probability){
   const result={status:'ok',article_id:null,reason:'probability_skip',policy:'nemotron-llm-v1'};
   ledger.slots[slot]={visit:payload.visit,hash,result};persist();return result;
  }
  account.reserved+=reserve;account.calls++;ledger.days[key]=account;
  ledger.slots[slot]={visit:payload.visit,hash,day:key,reserve};persist();active++;
  const task=(async()=>{
   let result;
   try{
    const choice=await choose(context,{apiKey,model});
    const cost=choice.usage?.cost_usd;
    // Unknown/failed charges retain the full reservation, including after restart.
    if(Number.isFinite(cost)&&cost>=0){account.reserved-=reserve;account.spent+=cost;if(cost>reserve)ledger.halted=true;}
    result=cost>reserve?{...choice,status:'unavailable',article_id:null,reason:'cost_bound_exceeded',policy:'nemotron-llm-v1'}:{...choice,status:'ok',policy:'nemotron-llm-v1'};
   }catch{result={status:'unavailable',article_id:null,reason:'provider_failure',policy:'nemotron-llm-v1'};}
   ledger.slots[slot].result=result;persist();return result;
  })();
  inflight.set(slot,task);
  try{return await task;}finally{active--;inflight.delete(slot);}
 };
 decide.drain=async()=>{closing=true;await Promise.allSettled([...inflight.values()]);};
 return decide;
}
