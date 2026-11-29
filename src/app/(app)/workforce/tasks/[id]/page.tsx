/* eslint-disable @next/next/no-html-link-for-pages -- Native navigation keeps the read-only task pages usable without client hydration. */
import { notFound } from 'next/navigation';
import { prisma } from '@/lib/db';
import { workforceScope } from '@/lib/workforce/scope';
import { agentTaskDetail } from '@/lib/workforce/dashboard';
import { workforcePageAccess } from '@/lib/workforce/page-access';
import { recordedStage,stageLabels } from '@/lib/workforce/stages';
import {WorkforceReviewActions} from '@/components/workforce-review-actions';
export const dynamic='force-dynamic';
export default async function WorkforceTaskPage({params}:{params:Promise<{id:string}>}){
  try{await workforcePageAccess();}catch{return <p role="alert">Sign in with staff access to view this task.</p>}
  const {id}=await params;
  const [item,detail]=await Promise.all([prisma.workforceItem.findFirst({where:{id,scope:workforceScope()},select:{title:true,owner:true,status:true,stage:true,nextStep:true,question:true,pullRequestUrl:true}}),agentTaskDetail(id)]);
  if(!item||!detail)notFound();
  return <div className="mx-auto max-w-4xl space-y-6 pb-10">
    <a href="/workforce/tasks?status=review" className="text-sm font-medium text-blue-700">← Review task list</a>
    <header><p className="mt-3 text-sm text-slate-500">{item.owner} · {item.status.replaceAll('_',' ')} · {stageLabels[recordedStage(item.stage)]}</p><h1 className="mt-2 text-3xl font-semibold">{item.title}</h1><p className="mt-4 whitespace-pre-wrap text-sm leading-6 text-slate-600">{detail.description}</p></header>
    <section className="rounded-xl border border-blue-100 bg-blue-50 p-5"><h2 className="font-semibold">Next step</h2><p className="mt-2 text-sm">{item.nextStep??'Review the evidence and remaining scope before deciding how to proceed.'}</p>{item.question&&<p className="mt-3 text-sm text-amber-900">Question: {item.question}</p>}<a href={`/workforce?item=${encodeURIComponent(id)}`} className="mt-3 inline-block text-sm font-medium text-blue-700">Manage task or answer its question →</a></section>
    {item.pullRequestUrl&&<a href={item.pullRequestUrl} className="block break-all text-sm text-blue-700">Pull request: {item.pullRequestUrl}</a>}
    <WorkforceReviewActions id={id} revision={detail.revision} status={item.status} evidence={detail.evidence} serviceOutcome={detail.service?.outcome}/>
    {detail.service&&<section><h2 className="text-lg font-semibold">Recorded service conversation</h2><p className="mt-1 text-xs text-slate-500">{detail.service.status} · {detail.service.outcome.replaceAll('_',' ')}</p><div className="mt-3 space-y-3">{detail.service.transcript.map((m,index)=><div key={index} className={`rounded-xl p-4 ${m.role==='agent'?'bg-blue-50':'bg-white border'}`}><p className="text-xs font-medium text-slate-500">{m.role} · {m.execution}</p><p className="mt-2 text-sm leading-6">{m.text}</p></div>)}</div></section>}
    <section><h2 className="text-lg font-semibold">Evidence</h2>{detail.evidence.map((e,index)=><details key={index} className="mt-3 rounded-xl border bg-white p-4" open><summary className="cursor-pointer font-medium">{e.label}</summary><pre className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs leading-5">{e.detail}</pre></details>)}{!detail.evidence.length&&<p className="mt-2 text-sm text-slate-500">No evidence attached.</p>}</section>
    <section><h2 className="text-lg font-semibold">Activity</h2>{detail.events.map(e=><div key={e.id} className="mt-3 border-l-2 border-slate-200 pl-4"><p className="text-xs text-slate-500">{e.at} · {e.actor}</p><p className="mt-1 whitespace-pre-wrap text-sm leading-6">{e.message}</p></div>)}</section>
  </div>;
}
