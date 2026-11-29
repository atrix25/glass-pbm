import {it,expect,vi} from 'vitest';
const db=vi.hoisted(()=>({jobs:[{id:'older-service',type:'workforce-service',status:'pending',attempts:0,maxAttempts:3},{id:'new-slack',type:'slack_message',status:'pending',attempts:0,maxAttempts:3}]}));
vi.mock('@/lib/db',()=>{
 const job={
  fields:{maxAttempts:'maxAttempts'},findMany:async()=>[],
  findFirst:async({where}:{where:{type:string|{not:string}}})=>db.jobs.find(j=>j.status==='pending'&&(typeof where.type==='string'?j.type===where.type:j.type!==where.type.not))??null,
  updateMany:async({where}:{where:{id:string}})=>{const j=db.jobs.find(j=>j.id===where.id)!;j.status='running';j.attempts++;return {count:1}},
  findUniqueOrThrow:async({where}:{where:{id:string}})=>db.jobs.find(j=>j.id===where.id)
 };const tx={job,jobRun:{create:async()=>({})}};return {prisma:{...tx,$transaction:async(fn:(tx:unknown)=>unknown)=>fn(tx)}};
});
import {claimNextJob} from '@/lib/jobs';
it('serves a queued Slack request before an older background model conversation',async()=>{
 expect((await claimNextJob('test'))?.id).toBe('new-slack');
 expect((await claimNextJob('test'))?.id).toBe('older-service');
});
