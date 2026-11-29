import { prisma } from '@/lib/db';
import { batchContacts,journeyContact,callScorecard,callDetail,type Contact } from './call-report';
import type { WorldEvent } from './simulation';

export async function contactsForDay(scope:string,day:string){
 const [batch,journeys]=await Promise.all([
  prisma.workforceDay.findUnique({where:{scope_day:{scope,day}},select:{events:true}}),
  prisma.workforceJourney.findMany({where:{scope,day},include:{serviceCase:true,enrollment:true,claims:{include:{entries:true},orderBy:{attempt:'asc'}}}})
 ]);
 const rows=[...(batch?batchContacts(day,JSON.parse(batch.events) as WorldEvent[]):[]),...journeys.map(journeyContact).filter((c):c is Contact=>c!==null)].sort((a,b)=>a.id.localeCompare(b.id));
 const sessions=await prisma.workforceServiceSession.findMany({where:{scope,day}});
 for(const c of rows){
  const session=sessions.find(s=>s.contactId===c.id);if(!session)continue;
  const messages=JSON.parse(session.transcript) as {role:string;text:string;execution:string}[];
  c.service={status:session.status,modelReplies:messages.filter(m=>m.role==='agent'&&m.execution==='model').length,itemId:session.itemId,outcome:session.outcome,startedAt:session.createdAt.toISOString()};
  c.transcript=messages.map(m=>`${m.role==='agent'?'AI service agent (model)':'Synthetic member (scripted)'}: ${m.text}`);
  c.evidence.push(`Service interaction ${session.id}: ${session.status}; ${c.service.modelReplies} model replies. Business outcome: ${session.outcome}. ${session.error??''}`);
  const receipts=JSON.parse(session.receipts) as {tool:string;accessVerified?:boolean;verificationErrors?:string[];outcome?:{responseStatus:string;totalAllowedCents:number;patientPayCents:number;planPaidCents:number;pharmacyPaidCents:number};ledger?:{account:string;amountCents:number}[]}[];
  const retry=receipts.find(r=>r.tool==='synthetic_retry_result');
  if(retry){
   const verified=retry.accessVerified===true&&retry.verificationErrors?.length===0&&retry.outcome?.responseStatus==='P'&&retry.outcome.totalAllowedCents===2500&&retry.outcome.patientPayCents===500&&retry.outcome.planPaidCents===2000&&retry.outcome.pharmacyPaidCents===2000&&retry.ledger?.length===2&&retry.ledger.some(e=>e.account==='sponsor_receivable'&&e.amountCents===2000)&&retry.ledger.some(e=>e.account==='pharmacy_payable'&&e.amountCents===-2000);
   c.outcome=verified?'verified resolved':'unverified';c.evidence.push(`Separate scheduled service retry: ${JSON.stringify(retry)}`);
  }
  c.action+=` Service workflow: ${session.outcome}.`;c.link=`https://glass-pbm-demo.fly.dev/workforce?item=${session.itemId}`;
 }
 return rows;
}
export async function callReportCommand(scope:string,command:string){
 const detail=command.match(/^call\s+(\S+)$/i);
 if(detail){
  const id=detail[1];
  const j=await prisma.workforceJourney.findFirst({where:{scope,itemId:id},include:{serviceCase:true,enrollment:true,claims:{include:{entries:true},orderBy:{attempt:'asc'}}}});
  const day=id.match(/^(\d{4}-\d{2}-\d{2}):\d+$/)?.[1];
  const row=j?(await contactsForDay(scope,j.day)).find(c=>c.id===id):day?(await contactsForDay(scope,day)).find(c=>c.id===id):null;
  return row?callDetail(row):'Contact not found in this Glass synthetic workspace. Send workforce calls to choose a recorded contact.';
 }
 const match=command.match(/^calls(?:\s+(\d{4}-\d{2}-\d{2}))?(?:\s+page\s+([1-9]\d{0,5}))?$/i);
 if(!match)return 'Use workforce calls, workforce calls YYYY-MM-DD, workforce calls YYYY-MM-DD page 1, or workforce call <contact-id>.';
 let day=match[1];
 let otherDay:string|undefined;
 if(day&&(Number.isNaN(Date.parse(day))||new Date(day).toISOString().slice(0,10)!==day))return 'Use a valid date: YYYY-MM-DD.';
 if(!day){
  const [batch,journey]=await Promise.all([prisma.workforceDay.findFirst({where:{scope},orderBy:{day:'desc'},select:{day:true}}),prisma.workforceJourney.findFirst({where:{scope,serviceCase:{isNot:null}},orderBy:{day:'desc'},select:{day:true}})]);
  day=batch?.day??journey?.day??'';
  if(journey?.day&&journey.day!==day)otherDay=journey.day;
 }
 if(!day)return 'No synthetic contacts have been recorded yet. No resolution rate is available.';
 const rows=await contactsForDay(scope,day);
 if(!match[2])return callScorecard(day,rows)+'\nChoose an earlier simulation date to see its scorecard; this report covers only the displayed date.'+(otherDay?`\nNewer persistent contacts: workforce calls ${otherDay}`:'');
 const page=Number(match[2]),pages=Math.max(1,Math.ceil(rows.length/12));
 if(page>pages)return `There are ${pages} pages for ${day}. Send workforce calls ${day} page 1.`;
 return [`Synthetic contacts · ${day} · page ${page}/${pages} · ${rows.length} total`,...rows.slice((page-1)*12,page*12).map(c=>`${c.reason} — ${c.outcome}\n${c.owner}\nworkforce call ${c.id}`),page<pages?`Next: workforce calls ${day} page ${page+1}`:'End of contact list.'].join('\n\n');
}

/** Newest synthetic dates first, then the recorded contact time (never lexicographic event IDs). */
export async function latestContacts(scope:string,limit:number,selectedDay?:string):Promise<Contact[]>{
 const rows:Contact[]=[];let before:string|undefined;
 while(rows.length<limit){
  let day=selectedDay;
  if(!day){
   const where={scope,...(before?{day:{lt:before}}:{})};
   const [batch,journey]=await Promise.all([
    prisma.workforceDay.findFirst({where,orderBy:{day:'desc'},select:{day:true}}),
    prisma.workforceJourney.findFirst({where:{...where,serviceCase:{isNot:null}},orderBy:{day:'desc'},select:{day:true}})
   ]);
   day=[batch?.day,journey?.day].filter((d):d is string=>!!d).sort().at(-1);
  }
  if(!day)break;
  const contacts=await contactsForDay(scope,day);
  contacts.sort((a,b)=>(b.occurredAt??'').localeCompare(a.occurredAt??'')||b.id.localeCompare(a.id,undefined,{numeric:true}));
  rows.push(...contacts);before=day;
  if(selectedDay)break;
 }
 return rows.slice(0,limit);
}
