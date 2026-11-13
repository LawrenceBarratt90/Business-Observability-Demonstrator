import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { EventOutbox } from './event-store.mjs';
const f=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'ob-')),'e.sqlite');
const mk=i=>({specversion:'1.0',id:'e'+i,source:'s',type:'t',data:{x:'y'.repeat(100)}});
let o=new EventOutbox(f,{maxPending:5,maxPendingBytes:1e6});
for(let i=0;i<5;i++) o.put(mk(i));
assert.throws(()=>o.put(mk(99)),/capacity/);               // count cap enforced
assert.equal(o.put(mk(0)).duplicate,true);                  // dedupe unchanged
const c=o.claim(); o.delivered(c.id);                       // delivery frees a slot
o.put(mk(100));                                             // accepted again
const c2=o.claim(); o.retry(c2.id,8);                       // permanent failure still counts
assert.equal(o.openCount,5);
o.close(); o=new EventOutbox(f,{maxPending:5,maxPendingBytes:1e6});
assert.equal(o.openCount,5);                                // counters rebuilt on restart
const b=new EventOutbox(path.join(path.dirname(f),'b.sqlite'),{maxPending:100,maxPendingBytes:450});
b.put(mk(1)); b.put(mk(2)); assert.throws(()=>b.put(mk(3)),/capacity/); // byte cap enforced
console.log('event-store tests passed');
{
  const r=new EventOutbox(path.join(fs.mkdtempSync(path.join(os.tmpdir(),'ob-')),'r.sqlite'));
  r.put(mk(1)); const c=r.claim(); r.retry(c.id,8);
  assert.equal(r.recentFailures(),1);                                   // fresh failure is reported
  assert.equal(r.recentFailures(15*60*1000, Date.now()+3600*1000),0);   // an hour later it no longer is
  console.log('recent-failure health tests passed');
}
