import { agentDashboard } from '@/lib/workforce/dashboard';
import { workState, stageLabels } from '@/lib/workforce/stages';
import { workforcePageAccess } from '@/lib/workforce/page-access';
export const dynamic='force-dynamic';
const labels:Record<string,string>={review:'Awaiting review',working:'Working now',questions:'Needs your answer',overdue:'Activity overdue',all:'All tasks'};
export default async function WorkforceTasksPage({searchParams}:{searchParams:Promise<{status?:string}>}){
  try{await workforcePageAccess();}catch{return <p role="alert">Sign in with staff access to view workforce tasks.</p>}
  const params=await searchParams,status=params.status&&Object.hasOwn(labels,params.status)?params.status:'all';
  const data=await agentDashboard(),now=Date.parse(data.observedAt);
  const items=data.items.filter(i=>status==='all'||(status==='review'?i.status==='review':status==='questions'?i.status==='needs_input':status==='working'?['Running','Working'].includes(workState(i,now)):workState(i,now)==='Activity overdue'));
  return <div className="space-y-6 pb-10">
    <a href="/workforce/agents" className="text-sm font-medium text-blue-700">← Agent dashboard</a>
    <header><p className="mt-4 text-xs font-semibold uppercase tracking-widest text-blue-700">Glass workforce</p><h1 className="mt-2 text-3xl font-semibold">{labels[status]}</h1><p className="mt-2 text-sm text-slate-600">{items.length} tasks · Open a task to inspect evidence, then accept completed work or return it with clear instructions. Some review items are partial deliveries or operational cases, not finished features.</p></header>
    <nav aria-label="Task status" className="flex flex-wrap gap-2">{Object.entries(labels).map(([key,label])=><a key={key} href={`/workforce/tasks?status=${key}`} aria-current={status===key?'page':undefined} className={`rounded-lg border px-3 py-2 text-sm ${status===key?'border-blue-500 bg-blue-50 text-blue-800':'border-slate-200 bg-white'}`}>{label}</a>)}</nav>
    {data.truncated&&<p role="alert">Showing matches within the latest {data.items.length} of {data.total} tasks.</p>}
    {!items.length&&<p className="rounded-xl border bg-white p-6 text-slate-500">No tasks currently match this status.</p>}
    <div className="grid gap-3 md:grid-cols-2">{items.map(i=><a key={i.id} data-task-id={i.id} href={`/workforce/tasks/${encodeURIComponent(i.id)}`} className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm hover:border-blue-500 focus-visible:outline-blue-600"><div className="flex justify-between gap-3 text-xs text-slate-500"><span>{i.owner}</span><span>{stageLabels[i.stage]}</span></div><h2 className="mt-2 font-semibold">{i.title}</h2><p className="mt-3 text-sm text-slate-600">{i.nextStep??'Open the recorded evidence to assess the work and remaining scope.'}</p>{i.question&&<p className="mt-2 text-sm text-amber-800">{i.question}</p>}<span className="mt-4 inline-block text-sm font-medium text-blue-700">Open task →</span></a>)}</div>
    <p className="text-xs text-slate-500">Snapshot: {data.observedAt} · Reload to fetch the latest status. Review includes partial deliveries and unresolved operational work.</p>
  </div>;
}
