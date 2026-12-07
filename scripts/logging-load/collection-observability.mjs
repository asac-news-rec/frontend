// Fixed names prevent reader/article IDs, URLs and credentials becoming metric tags.
export const remoteRoutes=['behavior/status','category','user/anonymous','behavior/session','news/feed','news/recommended','behavior/events','news/like'];
export function createCollectionObserver({Counter,Trend,Rate},now=()=>Date.now()){
 const attempts=new Counter('event_delivery_attempts'),retries=new Counter('event_delivery_retries'),unconfirmed=new Counter('events_unconfirmed');
 const requests=new Counter('remote_requests'),failures=new Rate('remote_http_failed');
 const elapsed=new Trend('remote_elapsed_ms',true);
 const routes=Object.fromEntries(remoteRoutes.map(route=>{
  const name=route.replaceAll('/','_');
  return [route,{elapsed:new Trend(`remote_${name}_elapsed_ms`,true),failed:new Rate(`remote_${name}_http_failed`)}];
 }));
 return {
  initialize(){attempts.add(0);retries.add(0);unconfirmed.add(0);requests.add(0);},
  eventAttempt(index){attempts.add(1);if(index>0)retries.add(1);},
  eventUnconfirmed(){unconfirmed.add(1);},
  request(route,send){
   const metric=routes[route];if(!metric)throw new Error('UNKNOWN_COLLECTION_ROUTE');
   const started=now();let response;
   try{response=send();return response;}
   finally{
    const ms=Math.max(0,now()-started),failed=!(response?.status>=200&&response.status<400);
    requests.add(1);elapsed.add(ms);failures.add(failed);
    metric.elapsed.add(ms);metric.failed.add(failed);
   }
  }
 };
}
