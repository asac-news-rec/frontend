import {readFileSync,mkdirSync,writeFileSync,renameSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {decide,makeRecords} from './synthetic-logging-agent.mjs';
import {chooseByRules} from './nemotron-personas.mjs';
import {chooseByTopics} from './topic-selection.mjs';

export async function runExperiment({contexts,model,choose,save=()=>{},mode='model-selection-only',seed=null,candidateData='frontend-fictional-samples'}){
 if(!Array.isArray(contexts)||!contexts.length)throw new Error('EMPTY_CONTEXTS');
 for(const context of contexts)makeRecords(context,{article_id:null});
 if(new Set(contexts.map(c=>c.reader_id)).size!==contexts.length)throw new Error('DUPLICATE_READER_ID');
 const report={run_id:randomUUID(),source:'simulator',is_synthetic:true,mode,seed,browser_used:false,logging_server_used:false,model,started_at:new Date().toISOString(),completed:false,candidate_data:candidateData,results:[]};
 save(report);
 for(const context of contexts){
  const choice=await choose(context);
  const {records,events}=makeRecords(context,choice);
  report.results.push({reader_id:context.reader_id,persona:context.persona,origin_persona_id:context.origin_persona_id,provenance:context.provenance,interests:context.interests,behavior:context.behavior,decision:choice.decision,candidates:context.articles,selected_article_id:choice.article_id,served_records:records,synthetic_events:events});
  save(report);
 }
 report.completed=true;report.finished_at=new Date().toISOString();save(report);
 return report;
}

async function main(){
 const args=process.argv.slice(2);
 const value=(name,fallback)=>{const index=args.indexOf(name);if(index<0)return fallback;if(!args[index+1]||args[index+1].startsWith('--'))throw new Error(`MISSING_${name}`);return args[index+1];};
 const selection=value('--selection','model'),seed=value('--seed','42');
 if(!['model','rules','topics'].includes(selection))throw new Error('INVALID_SELECTION');
 if(selection==='model'&&!process.env.OPENROUTER_API_KEY?.trim())throw new Error('OPENROUTER_API_KEY_REQUIRED');
 const personas=JSON.parse(readFileSync(value('--personas','examples/synthetic-personas.json'),'utf8'));
 const articleFile=value('--articles',null);
 const candidates=articleFile?JSON.parse(readFileSync(articleFile,'utf8')):(await import('../.local/src/data.js')).articles.map((article,index)=>({article_id:article.id,position:index+1,title:article.title,summary:article.summary,category:article.category}));
 if(!Array.isArray(personas)||!personas.length)throw new Error('EMPTY_PERSONAS');
 const contexts=personas.map(persona=>({...persona,articles:candidates}));
 const localChoose=selection==='topics'?chooseByTopics:chooseByRules;
 for(const context of contexts){makeRecords(context,{article_id:null});if(selection!=='model')localChoose(context,seed);}
 if(new Set(contexts.map(c=>c.reader_id)).size!==contexts.length)throw new Error('DUPLICATE_READER_ID');
 const model=selection!=='model'?null:process.env.OPENROUTER_MODEL??'deepseek/deepseek-v4.1-flash-1017';
 const output=resolve(value('--output',`data/synthetic-experiment-${new Date().toISOString().replace(/[:.]/g,'-')}.json`));
 mkdirSync(dirname(output),{recursive:true});
 // Refuse to overwrite a previous result, including user-supplied files.
 writeFileSync(output,'{}\n',{flag:'wx'});
 const save=report=>{const temporary=output+'.tmp';writeFileSync(temporary,JSON.stringify(report,null,2)+'\n');renameSync(temporary,output);};
 const report=await runExperiment({contexts,model,mode:selection==='topics'?'topic-selection-only':selection==='rules'?'rule-selection-only':'model-selection-only',seed:selection!=='model'?seed:null,candidateData:articleFile?'user-supplied':'frontend-fictional-samples',choose:context=>selection!=='model'?localChoose(context,seed):decide(context,process.env.OPENROUTER_API_KEY,model),save:report=>{save(report);if(!report.completed&&report.results.length)console.log(`Completed ${report.results.length}/${contexts.length} persona decisions`);}});
 console.log(JSON.stringify({output,model,readers:report.results.length,click_choices:report.results.filter(r=>r.selected_article_id!==null).length,browser_used:false}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error(error.message);process.exitCode=1;});
