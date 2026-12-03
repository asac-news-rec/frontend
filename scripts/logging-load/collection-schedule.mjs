export function nextVisitAt(now,minSeconds,maxSeconds,random,nightMultiplier=3){
 const hour=new Date(now+9*3600000).getUTCHours();
 const multiplier=hour<7?nightMultiplier:1;
 return now+(minSeconds+random*(maxSeconds-minSeconds))*multiplier*1000;
}
