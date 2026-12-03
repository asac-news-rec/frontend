// A synthetic contiguous viewport, not a measurement of a real browser.
export function viewedArticles(items,visit,count=5){
 if(!Number.isSafeInteger(visit)||visit<0||!Number.isSafeInteger(count)||count<1)throw new Error('INVALID_VIEW');
 const size=Math.min(count,items.length);
 const start=visit%Math.max(1,items.length-size+1);
 return items.slice(start,start+size);
}
