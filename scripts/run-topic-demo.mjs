import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {inferInterests} from './nemotron-personas.mjs';
import {chooseByTopics,TOPIC_POLICY} from './topic-selection.mjs';
import {runExperiment} from './run-synthetic-experiment.mjs';

export async function runTopicDemo(scenario,{trials=200,seed='42'}={}) {
 if(scenario?.source!=='hand-authored-fictional-fixture'||!Array.isArray(scenario.readers)||!scenario.readers.length)throw new Error('INVALID_DEMO_SCENARIO');
 if(!Number.isSafeInteger(trials)||trials<1||trials>10000)throw new Error('INVALID_TRIALS');
 const contexts=scenario.readers.map(reader=>({...reader,is_synthetic:true,interests:inferInterests({hobbies_and_interests:reader.persona}),behavior:{policy:TOPIC_POLICY,assumption:true,preferred_click_probability:0.7},articles:scenario.articles}));
 const counts=contexts.map(c=>({reader_id:c.reader_id,persona:c.persona,interests:c.interests,trials,clicks:0,no_clicks:0,selected_articles:{},no_click_reasons:{}}));
 let example_run=null,verified_click_links=0;
 for(let trial=0;trial<trials;trial++){
  const trialSeed=`${seed}:${trial}`;
  const run=await runExperiment({contexts,model:null,mode:'topic-selection-only',seed:trialSeed,candidateData:scenario.source,choose:c=>chooseByTopics(c,trialSeed)});
  if(trial===0)example_run=run;
  for(const [index,result] of run.results.entries()){
   const stats=counts[index];
   if(result.selected_article_id===null){
    stats.no_clicks++;
    const reason=result.decision.reason;
    stats.no_click_reasons[reason]=(stats.no_click_reasons[reason]??0)+1;
    if(result.synthetic_events.length)throw new Error('UNEXPECTED_NO_CLICK_EVENT');
   }else{
    const record=result.served_records.find(r=>r.article_id===result.selected_article_id);
    if(result.synthetic_events.length!==1||record?.reader_id!==result.reader_id||result.synthetic_events[0].impression_id!==record.impression_id)throw new Error('INVALID_CLICK_LINK');
    verified_click_links++;
    stats.clicks++;
    stats.selected_articles[result.selected_article_id]=(stats.selected_articles[result.selected_article_id]??0)+1;
   }
  }
 }
 return {source:'simulator',is_synthetic:true,fixture_source:scenario.source,policy:TOPIC_POLICY,assumption:true,seed,trials,browser_used:false,logging_server_used:false,verified_click_links,readers:counts,example_run};
}

async function main(){
 const {values}=parseArgs({options:{output:{type:'string'},trials:{type:'string',default:'200'},seed:{type:'string',default:'42'}}});
 const scenario=JSON.parse(readFileSync(new URL('../examples/topic-selection-scenario.json',import.meta.url),'utf8'));
 const report=await runTopicDemo(scenario,{trials:Number(values.trials),seed:values.seed});
 const output=resolve(values.output??`data/topic-demo-${new Date().toISOString().replace(/[:.]/g,'-')}.json`);
 mkdirSync(dirname(output),{recursive:true});
 writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
 console.log(JSON.stringify({output,trials:report.trials,verified_click_links:report.verified_click_links,readers:report.readers.map(({reader_id,clicks,no_clicks,selected_articles})=>({reader_id,clicks,no_clicks,selected_articles}))}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error(error.message);process.exitCode=1;});
