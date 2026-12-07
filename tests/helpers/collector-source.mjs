import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
// Intentionally narrow fixture adapter: fail closed when production module syntax changes.
export function collectorSource(){
 const input=readFileSync(new URL('../../scripts/logging-load/collect.k6.js',import.meta.url),'utf8');
 assert.equal((input.match(/^import /gm)||[]).length,11,'update fixture imports when collector dependencies change');
 assert.equal((input.match(/^export /gm)||[]).length,4,'update fixture exports when collector API changes');
 const source=input.replace(/^import [^\r\n]+;\r?\n/gm,'')
  .replace('export default function','function iteration').replace(/^export /gm,'');
 assert.doesNotMatch(source,/^\s*(import|export)\b/m,'unsupported module syntax in collector fixture');
 assert.match(source,/function deliver\(slot,context,item\)/);
 return source;
}
