import type { SimulationRecord } from '@/generated/prisma';
import { atPlus, dateKey, type Claim, type Provenance } from './domain';
import { change, createRecord, dataOf, event, key, task, type Tx } from './store';
import { journal } from './claims';
type Line={claimId:string;planCents:number;feeCents:number;short:boolean};
type Invoice={lines:Line[];amountCents:number;paidCents:number;varianceCents:number;owner:string;contractVersion:number;credit:boolean};
type Rebate={claimId:string;expectedCents:number;receivedCents:number;allocatedCents:number;shortfallCents:number;guaranteeCents:number;reversed:boolean};
export async function processFinance(tx:Tx,row:SimulationRecord,action:string,at:Date){
 const environment=row.environmentId,provenance=row.provenance as Provenance;
 if(action==='invoice'){
  const claim=dataOf<Claim & {invoiceId?:string;creditInvoiceId?:string}>(row);
  if(claim.outcome.responseStatus!=='P'||claim.findings.length)return;
  const credit=claim.reversed;
  if((credit&&claim.creditInvoiceId)||(!credit&&claim.invoiceId))return;
  if(credit&&!claim.invoiceId)return; // Never invoiced: the reversal already netted the obligation to zero.
  const id=key(environment,`invoice:${provenance}:${row.employerId}:${dateKey(at)}:${credit?'credit':'debit'}`);
  const old=await tx.simulationRecord.findUnique({where:{id}});
  const invoiceId=old&&old.status!=='issued'?key(environment,`adjustment:${row.id}:${credit}`):id;
  const existing=invoiceId===id?old:await tx.simulationRecord.findUnique({where:{id:invoiceId}});
  const line:Line={claimId:row.id,planCents:claim.outcome.planPaidCents*(credit?-1:1),feeCents:credit?-50:50,short:claim.scenario==='short_payment'};
  const d:Invoice=existing?dataOf<Invoice>(existing):{lines:[],amountCents:0,paidCents:0,varianceCents:0,owner:'Employer receivables',contractVersion:1,credit};
  if(d.lines.some(l=>l.claimId===row.id))return;
  d.lines.push(line);d.amountCents+=line.planCents+line.feeCents;
  const invoice=existing?await change(tx,existing,'issued',d,at):await createRecord(tx,{id:invoiceId,environmentId:environment,kind:'invoice',employerId:row.employerId!,status:'issued',at,dueAt:atPlus(at,14),provenance,data:d});
  await journal(tx,row,credit?'service-fee-credit':'service-fee',[{account:'employer_receivable',cents:line.feeCents},{account:'administration_fee_revenue',cents:-line.feeCents}],at,'Explicit fictional administration fee: 50 cents per claim; refunded on reversal.');
  await change(tx,row,row.status,{...claim,[credit?'creditInvoiceId':'invoiceId']:invoice.id},at);
  await task(tx,invoice,'collect',invoice.dueAt??atPlus(at,14));
  await task(tx,invoice,'close_period',atPlus(at,30));return;
 }
 if(action==='collect'){
  const d=dataOf<Invoice>(row);if(row.status!=='issued')return;
  const expected=d.lines.reduce((sum,line)=>sum+line.planCents+line.feeCents,0);
  if(expected!==d.amountCents)throw Error('Invoice lines do not reconcile to total.');
  const short=d.credit?0:Math.min(100,d.amountCents,d.lines.some(line=>line.short)?100:0),paid=d.amountCents-short;
  await journal(tx,row,'cash-receipt',[{account:'cash',cents:paid},{account:'employer_receivable',cents:-paid}],at,d.credit?'Simulated employer refund.':'Simulated employer cash receipt.');
  await change(tx,row,short?'short_paid':'settled',{...d,paidCents:paid,varianceCents:short},at,'Synthetic bank adapter');
  const remittance=await createRecord(tx,{id:key(environment,`remittance:${row.id}`),environmentId:environment,kind:'remittance',parentId:row.id,employerId:row.employerId!,status:'prepared',at,dueAt:atPlus(at,1),provenance,data:{lines:d.lines.map(l=>({claimId:l.claimId,amountCents:l.planCents})),amountCents:d.lines.reduce((sum,l)=>sum+l.planCents,0),cashExecuted:false,credit:d.credit}});
  await task(tx,remittance,'remit',atPlus(at,1));
  if(short){
   const commitment=await createRecord(tx,{id:key(environment,`variance:${row.id}`),environmentId:environment,kind:'commitment',parentId:row.id,employerId:row.employerId!,status:'open',at,dueAt:atPlus(at,7),provenance,data:{owner:'Account manager',promise:'Investigate the employer payment difference and record a corrected receipt.',varianceCents:short,dependency:row.id}});
   await task(tx,commitment,'resolve_variance',atPlus(at,35));
  }return;
 }
 if(action==='remit'){
  const d=dataOf<{lines:{claimId:string;amountCents:number}[];amountCents:number;cashExecuted:boolean}>(row);if(d.cashExecuted)return;
  if(d.lines.reduce((sum,l)=>sum+l.amountCents,0)!==d.amountCents)throw Error('Remittance line mismatch.');
  await journal(tx,row,'cash-disbursement',[{account:'pharmacy_payable',cents:d.amountCents},{account:'cash',cents:-d.amountCents}],at,'Simulated pharmacy settlement or reversal recoupment; no real money.');
  await change(tx,row,'settled',{...d,cashExecuted:true,execution:'simulated',reconciliation:'verified'},at,'Synthetic bank adapter');return;
 }
 if(action==='rebate'){
  const claim=dataOf<Claim>(row);if(claim.outcome.responseStatus!=='P'||claim.findings.length)return;
  const id=key(environment,`rebate:${row.id}`),old=await tx.simulationRecord.findUnique({where:{id}});
  if(claim.reversed){
   if(!old)return;
   const d=dataOf<Rebate>(old);if(d.reversed)return;
   await journal(tx,old,'reversal',[{account:'manufacturer_receivable',cents:-d.expectedCents},{account:'employer_rebate_payable',cents:d.expectedCents}],at,'Manufacturer credit and employer rebate chargeback after claim reversal.');
   if(d.receivedCents){await journal(tx,old,'manufacturer-refund',[{account:'manufacturer_receivable',cents:d.receivedCents},{account:'cash',cents:-d.receivedCents}],at,'Simulated manufacturer rebate refund.');}
   if(d.shortfallCents){await journal(tx,old,'guarantee-reversal',[{account:'manufacturer_receivable',cents:d.shortfallCents},{account:'rebate_guarantee_expense',cents:-d.shortfallCents}],at,'Reverse the guarantee for the reversed claim.');}
   if(d.allocatedCents)await journal(tx,old,'employer-recovery',[{account:'cash',cents:d.allocatedCents},{account:'employer_rebate_payable',cents:-d.allocatedCents}],at,'Simulated recovery of employer rebate allocation.');
   await change(tx,old,'reversed',{...d,reversed:true},at);return;
  }
  if(old)return;
  // Fictional manufacturer agreement covers these synthetic claims only.
  const rebate=await createRecord(tx,{id,environmentId:environment,kind:'rebate',parentId:row.id,employerId:row.employerId!,status:'invoiced',at,dueAt:atPlus(at,30),provenance,data:{claimId:row.id,expectedCents:200,receivedCents:0,allocatedCents:0,shortfallCents:0,guaranteeCents:200,reversed:false,manufacturer:'Fictional Manufacturer',contractVersion:1,eligibilityEvidence:{claimId:row.id,paid:true,notReversed:true}} satisfies Rebate & Record<string,unknown>});
  await journal(tx,rebate,'accrual',[{account:'manufacturer_receivable',cents:200},{account:'employer_rebate_payable',cents:-200}],at,'Version 1 fictional rebate agreement, 100% employer allocation.');
  await task(tx,rebate,'rebate_receive',atPlus(at,30));return;
 }
 if(action==='rebate_receive'){
  const d=dataOf<Rebate>(row);if(d.reversed||row.status==='allocated')return;
  const claim=dataOf<Claim>(await tx.simulationRecord.findUniqueOrThrow({where:{id:d.claimId}}));
  const short=claim.scenario==='rebate_shortfall'?100:0,received=d.expectedCents-short;
  await journal(tx,row,'receipt',[{account:'cash',cents:received},{account:'manufacturer_receivable',cents:-received}],at,'Simulated manufacturer receipt.');
  if(short)await journal(tx,row,'guarantee',[{account:'rebate_guarantee_expense',cents:short},{account:'manufacturer_receivable',cents:-short}],at,'PBM funds the fictional rebate guarantee shortfall.');
  await journal(tx,row,'allocation',[{account:'employer_rebate_payable',cents:d.guaranteeCents},{account:'cash',cents:-d.guaranteeCents}],at,'Simulated employer rebate payment including PBM-funded guarantee.');
  await change(tx,row,'allocated',{...d,receivedCents:received,allocatedCents:d.guaranteeCents,shortfallCents:short,varianceStatus:short?'guarantee_funded_review_required':'reconciled'},at);
  if(short)await createRecord(tx,{id:key(environment,`rebate-dispute:${row.id}`),environmentId:environment,kind:'commitment',parentId:row.id,employerId:row.employerId!,status:'open',at,dueAt:atPlus(at,14),provenance,data:{owner:'Manufacturer relations',promise:'Review documented rebate shortfall; guarantee already funded by the administrator.',varianceCents:short}});return;
 }
 if(action==='resolve_variance'){
  const invoice=await tx.simulationRecord.findUniqueOrThrow({where:{id:row.parentId!}}),d=dataOf<Invoice>(invoice);
  if(d.varianceCents){await journal(tx,invoice,'corrected-receipt',[{account:'cash',cents:d.varianceCents},{account:'employer_receivable',cents:-d.varianceCents}],at,'Simulated supplemental receipt resolves variance.');await change(tx,invoice,'settled',{...d,paidCents:d.amountCents,varianceCents:0},at);}
  await change(tx,row,'closed',{...dataOf<Record<string,unknown>>(row),closureEvidence:invoice.id},at);
  await task(tx,invoice,'close_period',at,'business',`restated-${invoice.revision+1}`);return;
 }
 if(action==='close_period'){
  const d=dataOf<Invoice>(row);
  const remittance=await tx.simulationRecord.findUnique({where:{id:key(environment,`remittance:${row.id}`)}});
  const passed=d.amountCents===d.lines.reduce((sum,l)=>sum+l.planCents+l.feeCents,0)&&d.paidCents===d.amountCents&&d.varianceCents===0&&remittance?.status==='settled';
  const previous=await tx.simulationRecord.findFirst({where:{environmentId:environment,kind:'report',parentId:row.id},orderBy:{occurredAt:'desc'}});
  const report=await createRecord(tx,{id:key(environment,`close:${row.id}:${row.revision}`),environmentId:environment,kind:'report',parentId:row.id,employerId:row.employerId!,status:passed?'reconciled':'open_variance',at,provenance,data:{title:'Invoice cohort close',invoiceId:row.id,remittanceId:remittance?.id,sourceClaimIds:d.lines.map(l=>l.claimId),submitted:d.lines.length,employerBilledCents:d.amountCents,cashReceivedCents:d.paidCents,varianceCents:d.varianceCents,verified:passed,version:previous?Number(dataOf<{version:number}>(previous).version)+1:1,previousReportId:previous?.id,restatementReason:previous?'New receipt evidence changed the prior close report.':null,asOf:at.toISOString(),note:'Rebates remain separately tracked through their longer cycle.'}});
  await event(tx,report,'account_answer','Account reporting workflow',at,{answer:passed?'The invoice and remittance reconcile for this source cohort.':'This cohort has unresolved settlement differences.',sourceIds:[row.id,remittance?.id]});return;
 }
 throw Error(`Unsupported finance action ${action}`);
}
