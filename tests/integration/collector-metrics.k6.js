// Offline k6 runtime check: no network, credentials, reader state or production data.
import {sleep} from 'k6';
import {Counter,Trend,Rate} from 'k6/metrics';
import {createCollectionObserver} from '../../scripts/logging-load/collection-observability.mjs';
const observer=createCollectionObserver({Counter,Trend,Rate});
export const options={vus:1,iterations:1};
export function setup(){observer.initialize();}
export default function(){
 observer.eventAttempt(0);
 observer.request('behavior/events',()=>{sleep(0.01);return {status:503};});
 observer.eventAttempt(1);
 observer.request('behavior/events',()=>({status:200}));
 observer.request('news/feed',()=>({status:200}));
}
export function handleSummary({metrics:m}){
 if(m.event_delivery_attempts.values.count!==2||m.event_delivery_retries.values.count!==1||m.events_unconfirmed.values.count!==0||m.remote_requests.values.count!==3)throw new Error('COUNTER_MISMATCH');
 if(m.remote_behavior_events_http_failed.values.rate!==0.5||m.remote_news_feed_http_failed.values.rate!==0||m.remote_behavior_events_elapsed_ms.values.max<5)throw new Error('ROUTE_METRIC_MISMATCH');
 return {stdout:'k6 collector metrics: counters, zero samples and per-route timings verified\n'};
}
