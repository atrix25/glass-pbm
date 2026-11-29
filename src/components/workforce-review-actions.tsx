'use client';

import {useState} from 'react';
import {useRouter} from 'next/navigation';
import {CheckCircle2, RotateCcw} from 'lucide-react';

type Evidence={label:string;detail:string};
const button='inline-flex items-center justify-center gap-2 rounded-lg border px-4 py-2.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50';
export function WorkforceReviewActions({id,revision,status,evidence,serviceOutcome}:{id:string;revision:number;status:string;evidence:Evidence[];serviceOutcome?:string|null}){
 const router=useRouter(),[busy,setBusy]=useState(false),[error,setError]=useState(''),[note,setNote]=useState(''),[reason,setReason]=useState(''),[confirm,setConfirm]=useState(false);
 const remaining=evidence.filter(e=>/^remaining scope$|^remaining verification and scope$/i.test(e.label));
 const completionBlocked=remaining.length>0;
 async function submit(action:'accept'|'return'){
  setBusy(true);setError('');
  try{
   const accepted=action==='accept';
   const reviewEvidence=accepted?[{label:'Human review decision',detail:`Accepted by the authenticated reviewer on ${new Date().toISOString()}. ${note.trim()||'Evidence reviewed.'}${serviceOutcome?` Service conversation outcome at review: ${serviceOutcome}.`:' '}`}]:[];
   const response=await fetch('/api/workforce',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'update',input:{id,revision,status:accepted?'done':'queued',message:accepted?`Reviewer accepted the completed task evidence. ${note.trim()||''}${serviceOutcome?' Member-service business outcome remains separate and is not implied as resolved.':''}`:`Reviewer returned this task for more work: ${reason.trim()}`,evidence:reviewEvidence}})});
   const value=await response.json();if(!response.ok)throw Error(value.error??'Could not update the review.');router.refresh();
  }catch(e){setError(e instanceof Error?e.message:'Could not update the review.');}finally{setBusy(false);}
 }
 if(status!=='review')return null;
 return <section aria-label="Review decision" className="rounded-xl border border-amber-200 bg-amber-50/50 p-5">
  <h2 className="text-lg font-semibold">Your review decision</h2>
  <p className="mt-2 text-sm leading-6 text-slate-700">Read the acceptance criteria and evidence above. Accept closes this work item as reviewed. For member service, that records review of the conversation; it does not mean the claim or prescription issue is resolved.</p>
  {serviceOutcome&&<p className="mt-3 rounded-lg border border-amber-200 bg-white p-3 text-sm"><strong>Recorded service outcome:</strong> {serviceOutcome.replaceAll('_',' ')}. Verify the business outcome separately.</p>}
  {completionBlocked&&<div className="mt-3 space-y-2 rounded-lg border border-amber-300 bg-white p-3 text-sm"><strong>Remaining scope is recorded for this item.</strong>{remaining.map((e,i)=><p key={i} className="whitespace-pre-wrap text-slate-600">{e.detail}</p>)}<p className="font-medium text-amber-900">The item cannot be closed as complete while this evidence remains. Return it for more work or create a narrower review item.</p></div>}
  {error&&<p role="alert" className="mt-3 text-sm text-red-800">{error}</p>}
  <div className="mt-4 grid gap-4 lg:grid-cols-2">
   <div className="space-y-3 rounded-lg border bg-white p-4"><h3 className="font-medium">Accept completed work</h3><label className="block text-sm text-slate-600">Review note (optional)<textarea maxLength={4000} value={note} onChange={e=>setNote(e.target.value)} className="mt-1 w-full rounded-lg border p-2.5" rows={2}/></label>{!completionBlocked&&<label className="flex items-start gap-2 text-xs leading-5 text-slate-600"><input type="checkbox" checked={confirm} onChange={e=>setConfirm(e.target.checked)} className="mt-1"/><span>I reviewed the acceptance criteria and attached evidence. I understand this closes the work item, not any separate unresolved business case.</span></label>}<button disabled={busy||completionBlocked||!confirm} onClick={()=>void submit('accept')} className={`${button} border-emerald-300 bg-emerald-50 text-emerald-900`}><CheckCircle2 size={16}/>{busy?'Saving…':'Accept and close work item'}</button></div>
   <div className="space-y-3 rounded-lg border bg-white p-4"><h3 className="font-medium">Return for more work</h3><label className="block text-sm text-slate-600">Tell the owner what is missing or what to change<textarea required maxLength={4000} value={reason} onChange={e=>setReason(e.target.value)} className="mt-1 w-full rounded-lg border p-2.5" rows={3} placeholder="For example: add the missing scenarios and attach their independent verification results."/></label><button disabled={busy||reason.trim().length<8} onClick={()=>void submit('return')} className={`${button} border-blue-300 bg-blue-50 text-blue-900`}><RotateCcw size={16}/>{busy?'Saving…':'Return with instructions'}</button></div>
  </div>
 </section>;
}
