export function nextVisitAt(now,minSeconds,maxSeconds,random,nightMultiplier=3){
 const hour=new Date(now+9*3600000).getUTCHours();
 const multiplier=hour<7?nightMultiplier:1;
 return now+(minSeconds+random*(maxSeconds-minSeconds))*multiplier*1000;
}

// A stable per-reader assumption, persisted in the encrypted checkpoint.
export function readerSleepProfile(identity){
 let hash=2166136261;for(const c of identity)hash=Math.imul(hash^c.charCodeAt(0),16777619)>>>0;
 return {version:1,timezone:'Asia/Seoul',bedtime_minute:1380+hash%181,duration_minutes:360+(hash>>>8)%181};
}
export function nextAwakeAt(now,profile){
 if(!profile)return now;
 if(profile.version!==1||!Number.isInteger(profile.bedtime_minute)||profile.bedtime_minute<1380||profile.bedtime_minute>1560||!Number.isInteger(profile.duration_minutes)||profile.duration_minutes<360||profile.duration_minutes>540)throw new Error('INVALID_SLEEP_PROFILE');
 const day=86400000,local=now+9*3600000;
 let bed=Math.floor(local/day)*day+(profile.bedtime_minute%1440)*60000;
 if(bed>local)bed-=day;
 const wake=bed+profile.duration_minutes*60000;
 return local<wake?wake-9*3600000:now;
}
