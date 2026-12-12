import type { SimulationRecord } from '@/generated/prisma';
import { atPlus, dateKey, type Claim, type Journal, type Provenance, type Scenario } from './domain';
import { change, createRecord, dataOf, event, key, task, type Tx } from './store';
import { journal } from './claims';
type Line={claimId:string;planCents:number;feeCents:number;short:boolean};
type ReceiptScenario='late'|'missing'|'duplicate';
const receiptScenarios:Partial<Record<Scenario,ReceiptScenario>> = {
 late_employer_receipt:'late',
 missing_employer_receipt:'missing',
 duplicate_employer_receipt:'duplicate',
};
type Invoice={lines:Line[];amountCents:number;paidCents:number;varianceCents:number;owner:string;contractVersion:number;credit:boolean;receiptScenario?:ReceiptScenario};
type Remittance={lines:{claimId:string;amountCents:number}[];amountCents:number;cashExecuted:boolean};
type Rebate={claimId:string;expectedCents:number;receivedCents:number;allocatedCents:number;shortfallCents:number;guaranteeCents:number;reversed:boolean};

function closeReports(invoice: SimulationRecord) {
 return {environmentId:invoice.environmentId,kind:'report',parentId:invoice.id};
}

function employerReceiptShortfall(invoice:Invoice) {
 return !invoice.credit&&invoice.lines.some(line=>line.short)?Math.min(100,invoice.amountCents):0;
}

async function employerReceiptEvidence(tx:Tx, invoice:SimulationRecord, data:Invoice, at:Date) {
 const shortfall=employerReceiptShortfall(data);
 const expected=new Map<string,number>();
 const receiptId=(suffix:string)=>key(invoice.environmentId,`journal:${invoice.id}:${suffix}`);
 if(invoice.status==='settled'||invoice.status==='short_paid'){
  expected.set(receiptId('cash-receipt'),data.amountCents-shortfall);
 }
 if(invoice.status==='settled'&&shortfall>0)expected.set(receiptId('corrected-receipt'),shortfall);

 const postings=await tx.simulationRecord.findMany({
  where:{environmentId:invoice.environmentId,kind:'journal',parentId:invoice.id},orderBy:{id:'asc'},
 });
 const findings:string[]=[],sourceIds:string[]=[];
 let cashCents=0;
 for(const posting of postings){
  const amount=expected.get(posting.id);
  if(amount===undefined){
   findings.push('Unexpected employer receipt journal for the invoice.');
   continue;
  }
  expected.delete(posting.id);
  if(posting.occurredAt>at){
   findings.push('Employer receipt journal is dated after the close.');
   continue;
  }
  let data:Journal|null;
  try {
   data=dataOf<Journal>(posting);
  } catch {
   data=null;
  }
  const entries=data?.entries;
  const cash=Array.isArray(entries)?entries.find(entry=>entry?.account==='cash'):undefined;
  if(data?.sourceId!==invoice.id||posting.employerId!==invoice.employerId||posting.provenance!==invoice.provenance||
     posting.status!=='balanced'||!Array.isArray(entries)||entries.length!==2||
     cash?.cents!==amount||
     !entries.some(entry=>entry?.account==='employer_receivable'&&entry.cents===-amount)){
   findings.push(`Employer receipt journal does not substantiate the expected ${amount} cents.`);
   continue;
  }
  cashCents+=cash.cents;
  sourceIds.push(posting.id);
 }
 if(expected.size) findings.push('Expected employer receipt journal is missing.');
 if(findings.length===0&&cashCents!==data.paidCents){
  findings.push('Employer receipt journal total does not match the invoice recorded payment.');
 }
 return {findings,sourceIds,cashReceivedCents:findings.length===0?cashCents:null};
}

async function pharmacySettlementFindings(tx:Tx, invoice:Invoice, remittance:SimulationRecord|null) {
 if(remittance?.status!=='settled')return ['Pharmacy remittance has not settled.'];

 const data=dataOf<Remittance>(remittance);
 const paidLines=new Map((data.lines??[]).map(line=>[line.claimId,line.amountCents]));
 const expectedCents=invoice.lines.reduce((sum,line)=>sum+line.planCents,0);
 const findings:string[]=[];
 if(data.lines?.length!==invoice.lines.length||paidLines.size!==invoice.lines.length||data.amountCents!==expectedCents||
    new Set(invoice.lines.map(line=>line.claimId)).size!==invoice.lines.length||
    invoice.lines.some(line=>paidLines.get(line.claimId)!==line.planCents)){
  findings.push('Pharmacy remittance does not match the invoice claim lines.');
 }
 if(data.cashExecuted!==true)findings.push('Pharmacy cash execution is unconfirmed.');

 const posting=await tx.simulationRecord.findFirst({where:{
  id:key(remittance.environmentId,`journal:${remittance.id}:cash-disbursement`),
  environmentId:remittance.environmentId,kind:'journal',parentId:remittance.id,
 }});
 const journalData=posting?dataOf<Journal>(posting):null;
 const entries=journalData?.entries;
 if(journalData?.sourceId!==remittance.id||!Array.isArray(entries)||entries.length!==2||
    !entries.some(entry=>entry?.account==='pharmacy_payable'&&entry.cents===expectedCents)||
    !entries.some(entry=>entry?.account==='cash'&&entry.cents===-expectedCents)){
  findings.push(`Pharmacy disbursement journal does not substantiate the expected ${expectedCents} cents.`);
 }
 return findings;
}

export async function processFinance(tx:Tx,row:SimulationRecord,action:string,at:Date){
 const environment=row.environmentId,provenance=row.provenance as Provenance;
 if(action==='invoice'){
  const claim=dataOf<Claim & {invoiceId?:string;creditInvoiceId?:string}>(row);
  if(claim.outcome.responseStatus!=='P'||claim.findings.length)return;
  const credit=claim.reversed;
  if((credit&&claim.creditInvoiceId)||(!credit&&claim.invoiceId))return;
  if(credit&&!claim.invoiceId)return; // Never invoiced: the reversal already netted the obligation to zero.
  const receipt=credit?undefined:receiptScenarios[claim.scenario];
  const cohort=receipt?`debit:${receipt}`:credit?'credit':'debit';
  const id=key(environment,`invoice:${provenance}:${row.employerId}:${dateKey(at)}:${cohort}`);
  const old=await tx.simulationRecord.findUnique({where:{id}});
  const invoiceId=old&&old.status!=='issued'?key(environment,`adjustment:${row.id}:${credit}`):id;
  const existing=invoiceId===id?old:await tx.simulationRecord.findUnique({where:{id:invoiceId}});
  const line:Line={claimId:row.id,planCents:claim.outcome.planPaidCents*(credit?-1:1),feeCents:credit?-50:50,short:claim.scenario==='short_payment'};
  const d:Invoice=existing?dataOf<Invoice>(existing):{lines:[],amountCents:0,paidCents:0,varianceCents:0,owner:'Employer receivables',contractVersion:1,credit,...(receipt?{receiptScenario:receipt}:{})};
  if(d.lines.some(l=>l.claimId===row.id))return;
  d.lines.push(line);d.amountCents+=line.planCents+line.feeCents;
  const invoice=existing?await change(tx,existing,'issued',d,at):await createRecord(tx,{id:invoiceId,environmentId:environment,kind:'invoice',employerId:row.employerId!,status:'issued',at,dueAt:atPlus(at,14),provenance,data:d});
  await journal(tx,row,credit?'service-fee-credit':'service-fee',[{account:'employer_receivable',cents:line.feeCents},{account:'administration_fee_revenue',cents:-line.feeCents}],at,'Explicit fictional administration fee: 50 cents per claim; refunded on reversal.');
  await change(tx,row,row.status,{...claim,[credit?'creditInvoiceId':'invoiceId']:invoice.id},at);
  await task(tx,invoice,'collect',invoice.dueAt??atPlus(at,14));
  await task(tx,invoice,'close_period',atPlus(at,30));return;
 }
 if(action==='collect'){
  const d=dataOf<Invoice>(row);
  const lateArrival=row.dueAt&&d.receiptScenario==='late'?atPlus(row.dueAt,21):null;
  const isLateReceipt=row.status==='payment_overdue'&&lateArrival!==null&&at>=lateArrival;
  if(row.status!=='issued'&&!isLateReceipt)return;
  const expected=d.lines.reduce((sum,line)=>sum+line.planCents+line.feeCents,0);
  if(expected!==d.amountCents)throw Error('Invoice lines do not reconcile to total.');
  const varianceId=key(environment,`variance:${row.id}`);
  if(row.status==='issued'){
   const lines=d.lines.map(line=>({claimId:line.claimId,amountCents:line.planCents}));
   const remittanceDue=atPlus(at,1);
   const remittance=await createRecord(tx,{
    id:key(environment,`remittance:${row.id}`),environmentId:environment,kind:'remittance',
    parentId:row.id,employerId:row.employerId!,status:'prepared',at,dueAt:remittanceDue,provenance,
    data:{lines,amountCents:lines.reduce((sum,line)=>sum+line.amountCents,0),cashExecuted:false,credit:d.credit},
   });
   await task(tx,remittance,'remit',remittanceDue);
   if(d.receiptScenario==='late'||d.receiptScenario==='missing'){
    const overdue=await change(tx,row,'payment_overdue',{...d,varianceCents:d.amountCents},at,'Synthetic bank adapter');
    await createRecord(tx,{
     id:varianceId,environmentId:environment,kind:'commitment',parentId:row.id,
     employerId:row.employerId!,status:'open',at,dueAt:atPlus(at,7),provenance,
     data:{owner:'Employer receivables',promise:'Trace the overdue employer receipt.',varianceCents:d.amountCents,dependency:row.id},
    });
    if(lateArrival)await task(tx,overdue,'collect',lateArrival,'business','late-bank-arrival');
    return;
   }
  }

  const short=employerReceiptShortfall(d),paid=d.amountCents-short;
  const receipt=await journal(tx,row,'cash-receipt',[{account:'cash',cents:paid},{account:'employer_receivable',cents:-paid}],at,d.credit?'Simulated employer refund.':'Simulated employer cash receipt.');
  const invoice=await change(tx,row,short?'short_paid':'settled',{...d,paidCents:paid,varianceCents:short},at,'Synthetic bank adapter');
  if(isLateReceipt){
   const variance=await tx.simulationRecord.findUniqueOrThrow({where:{id:varianceId}});
   await change(tx,variance,'closed',{...dataOf<Record<string,unknown>>(variance),closureEvidence:receipt.id},at);
   if(await tx.simulationRecord.count({where:closeReports(invoice)})){
    await task(tx,invoice,'close_period',at,'business',`restated-${invoice.revision}`);
   }
  }
  if(d.receiptScenario==='duplicate')await task(tx,invoice,'collect',atPlus(at,1),'business','duplicate-bank-arrival');
  if(short){
   const commitment=await createRecord(tx,{id:varianceId,environmentId:environment,kind:'commitment',parentId:row.id,employerId:row.employerId!,status:'open',at,dueAt:atPlus(at,7),provenance,data:{owner:'Account manager',promise:'Investigate the employer payment difference and record a corrected receipt.',varianceCents:short,dependency:row.id}});
   await task(tx,commitment,'resolve_variance',atPlus(at,35));
  }return;
 }
 if(action==='remit'){
  const d=dataOf<Remittance>(row);if(d.cashExecuted)return;
  if(d.lines.reduce((sum,l)=>sum+l.amountCents,0)!==d.amountCents)throw Error('Remittance line mismatch.');
  await journal(tx,row,'cash-disbursement',[{account:'pharmacy_payable',cents:d.amountCents},{account:'cash',cents:-d.amountCents}],at,'Simulated pharmacy settlement or reversal recoupment; no real money.');
  const settled=await change(tx,row,'settled',{...d,cashExecuted:true,execution:'simulated',reconciliation:'verified'},at,'Synthetic bank adapter');
  const invoice=await tx.simulationRecord.findFirstOrThrow({where:{id:row.parentId!,environmentId:environment,kind:'invoice'}});
  if(await tx.simulationRecord.count({where:closeReports(invoice)})){
   await task(tx,invoice,'close_period',at,'business',`remittance-${settled.revision}`);
  }
  return;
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
  const remittance=await tx.simulationRecord.findFirst({where:{
   id:key(environment,`remittance:${row.id}`),environmentId:environment,kind:'remittance',parentId:row.id,
  }});
  // Scheduler tasks can converge on the same evidence after a delayed batch catches up.
  const id=key(environment,`close:${row.id}:${row.revision}:${remittance?.revision??'missing'}`);
  if(await tx.simulationRecord.findUnique({where:{id},select:{id:true}}))return;

  const employerReceipts=await employerReceiptEvidence(tx,row,d,at);
  const findings=[...await pharmacySettlementFindings(tx,d,remittance),...employerReceipts.findings];
  if(d.amountCents!==d.lines.reduce((sum,line)=>sum+line.planCents+line.feeCents,0)){
   findings.push('Invoice line totals do not match the billed amount.');
  }
  if(row.status!=='settled'||d.paidCents!==d.amountCents||d.varianceCents!==0){
   findings.push('Employer receipts do not settle the billed amount.');
  }
  const passed=findings.length===0;
  // Version order remains explicit when multiple closes share the same business time.
  const reports=await tx.simulationRecord.findMany({where:closeReports(row),select:{id:true,data:true}});
  const previous=reports.map(report=>({id:report.id,version:dataOf<{version:number}>(report).version}))
   .reduce<{id:string;version:number}|null>((latest,report)=>!latest||report.version>latest.version?report:latest,null);
  const report=await createRecord(tx,{id,environmentId:environment,kind:'report',parentId:row.id,employerId:row.employerId!,status:passed?'reconciled':'open_variance',at,provenance,data:{
   title:'Invoice cohort close',invoiceId:row.id,remittanceId:remittance?.id,sourceClaimIds:d.lines.map(line=>line.claimId),submitted:d.lines.length,
   employerBilledCents:d.amountCents,invoiceRecordedPaidCents:d.paidCents,cashReceivedCents:employerReceipts.cashReceivedCents,
   employerReceiptJournalIds:employerReceipts.sourceIds,varianceCents:d.varianceCents,verified:passed,settlementFindings:findings,
   version:(previous?.version??0)+1,previousReportId:previous?.id,restatementReason:previous?'New settlement evidence changed the prior close report.':null,
   asOf:at.toISOString(),note:'Rebates remain separately tracked through their longer cycle.',
  }});
  await event(tx,report,'account_answer','Account reporting workflow',at,{answer:passed?'The invoice and remittance reconcile for this source cohort.':'This cohort has unresolved settlement differences.',sourceIds:[row.id,...(remittance?[remittance.id]:[]),...employerReceipts.sourceIds]});return;
 }
 throw Error(`Unsupported finance action ${action}`);
}
