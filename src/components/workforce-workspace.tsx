'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, CheckCircle2, CircleHelp, Play, Pause, RefreshCw, Plus } from 'lucide-react';
import type { workforceSnapshot } from '@/lib/workforce/store';
import { statuses } from '@/lib/workforce/domain';
type Snapshot = Awaited<ReturnType<typeof workforceSnapshot>>;
type FeedEvent = { id: string; at: string; journey: string; kind: string; actor: string; detail: string };
const labels: Record<string,string> = { queued: 'Queued', in_progress: 'Working', needs_input: 'Needs you', review: 'Review', done: 'Verified', failed: 'Failed' };
const button = 'inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium hover:bg-slate-50 disabled:opacity-50';
const inputClass = 'w-full rounded-lg border border-slate-300 bg-white p-3 text-sm';

export function WorkforceWorkspace() {
  const [data, setData] = useState<Snapshot | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [observedAt, setObservedAt] = useState(0);
  const [filter, setFilter] = useState('active'), [selected, setSelected] = useState<string | null>(null);
  const [answer, setAnswer] = useState(''), [draft, setDraft] = useState(''), [title, setTitle] = useState(''), [adding, setAdding] = useState(false);
  const [feed, setFeed] = useState<FeedEvent[]>([]), [feedDay, setFeedDay] = useState(''), [feedError, setFeedError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const request = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    const controller = new AbortController();
    request.current = controller;
    try {
      const response = await fetch('/api/workforce', { cache: 'no-store', signal: controller.signal });
      const value = await response.json();
      if (!response.ok) throw Error(value.error ?? 'Could not load the workforce.');
      if (controller.signal.aborted) return;
      setData(value); setObservedAt(Date.now()); setRefreshError('');
      const linked=new URLSearchParams(window.location.search).get("item");
      if(linked)setSelected(current=>current??linked);
    } catch (e) {
      if (!controller.signal.aborted) setRefreshError(e instanceof Error ? e.message : 'Could not load the workforce.');
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, []);
  useEffect(() => {
    const refresh = () => { if (!document.hidden && !request.current) void load(); };
    refresh();
    const interval = setInterval(refresh, 15000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
      request.current?.abort();
      request.current = null;
    };
  }, [load]);
  async function act(action: string, input?: unknown) {
    setBusy(true); setError('');
    try {
      const response = await fetch('/api/workforce', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, input }) });
      const value = await response.json(); if (!response.ok) throw Error(value.error ?? 'Action failed.');
      request.current?.abort();
      await load(); return true;
    } catch (e) { setError(e instanceof Error ? e.message : 'Action failed.'); return false; }
    finally { setBusy(false); }
  }
  async function viewDay(day: string) {
    setFeedError(''); setFeedDay(day); setFeed([]);
    try { const r = await fetch(`/api/workforce?day=${day}`); const v = await r.json(); if (!r.ok) throw Error(v.error); setFeed(v.events); }
    catch (e) { setFeedError(e instanceof Error ? e.message : 'Could not load day.'); }
  }
  const current = data?.items.find(x => x.id === selected);
  const items = data?.items.filter(x => filter === 'active' ? !['done'].includes(x.status) : x.status === filter) ?? [];
  const count = (status: string) => data?.counts.find(x => x.status === status)?._count ?? 0;
  const latest = data?.days[0];
  const stale = data?.control?.heartbeatAt && observedAt - new Date(data.control.heartbeatAt).getTime() > 180000;

  return <div className="space-y-6">
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div><p className="text-xs font-semibold uppercase tracking-widest text-blue-700">Glass workforce</p><h1 className="mt-2 text-3xl font-semibold tracking-tight">Work, evidence, and decisions</h1><p className="mt-2 max-w-2xl text-sm text-slate-600">Follow your agents’ work, answer questions, and inspect the synthetic business they’re learning to operate.</p></div>
      <Link href="/workforce/plan" className={button}>Full plan &amp; backlog</Link>
      <Link href="/workforce/agents" className={button}>Agent dashboard</Link>
      <button className={button} onClick={() => setAdding(!adding)}><Plus size={16}/> Add work</button>
    </div>
    {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</div>}
    {refreshError && <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
      {refreshError} {data && 'Showing the last successful refresh. '}
      <button className="underline" onClick={() => { if (!request.current) void load(); }}>Retry now</button>
    </div>}
    {!data && !refreshError && <p role="status">Loading workforce…</p>}
    {data && <>
      <div className="grid gap-3 sm:grid-cols-4">
        <Metric label="Working now" value={count('in_progress')} icon={<Activity size={18}/>} />
        <Metric label="Questions for you" value={count('needs_input')} icon={<CircleHelp size={18}/>} />
        <Metric label="Ready for review" value={count('review')} icon={<CheckCircle2 size={18}/>} />
        <Metric label="Queued work" value={count('queued')} icon={<RefreshCw size={18}/>} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white p-4">
        <div><p className="font-medium">Synthetic business · {data.control?.enabled ? 'Daily cycle enabled' : 'Paused'}</p><p className="mt-1 text-xs text-slate-500">{data.control?.claimsPerDay ?? 120} claims per completed simulated day · fictional members and contract · no real payments</p><p className={`mt-1 text-xs ${stale ? 'text-amber-700' : 'text-slate-500'}`}>{data.control?.heartbeatAt ? `Worker last seen ${new Date(data.control.heartbeatAt).toLocaleString()}${stale ? ' — heartbeat overdue' : ''}` : 'Waiting for worker heartbeat'}</p></div>
        <div className="flex gap-2"><button disabled={busy} className={button} onClick={() => act('configure', { enabled: !data.control?.enabled })}>{data.control?.enabled ? <Pause size={16}/> : <Play size={16}/>} {data.control?.enabled ? 'Pause simulation' : 'Start simulation'}</button><button disabled={busy || !data.control?.enabled} className={button} onClick={() => act('run')}>Run due day</button></div>
      </div>
      <section aria-label="Slack activity" className="rounded-xl border border-slate-200 bg-white p-4">
        <h2 className="font-medium">Slack activity and task conversations</h2>
        <p className="mt-2 text-sm text-slate-600">Send <code>workforce watch</code> in your Glass DM for updates in one thread per task. Reply in that thread to ask about its evidence or answer an agent’s question. <code>workforce agents</code> shows task owners.</p>
        <p className="mt-2 text-xs text-slate-500">{data.notifications.map(n=>`${n._count} ${n.status}`).join(' · ') || 'No activity notifications yet.'}</p>
        {data.replyProblems.map(p=><p role="alert" key={p.eventId} className="mt-2 text-sm text-amber-800">Slack reply {p.status}: {p.deliveryError}</p>)}
        {data.deliveryProblems.map(p=><p role="alert" key={p.id} className="mt-2 text-sm text-amber-800">Slack delivery {p.status}: {p.error} <button className="underline" onClick={()=>setSelected(p.thread.itemId)}>Open task</button></p>)}
      </section>
      <section aria-label="Persistent access journeys" className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="font-medium">Persistent synthetic access journeys</h2><button className={button} disabled={busy||!data.control?.enabled} onClick={()=>act('journey')}>Run today’s eligibility journey</button></div>
        <p className="mt-2 text-sm text-slate-600">Enrollment rejection → service investigation → stored correction → claim retry → independent verification. Rule-based agents and scripted fictional members; no real pharmacy calls or cash movement. These journeys are additional to the daily scenario totals below.</p>
        {data.journeys.map(j=><details key={j.id} className="mt-3 rounded-lg border p-3 text-sm"><summary className="cursor-pointer">{j.day} · {j.stage} · {j.claims.length} claim attempts · service case {j.serviceCase?.status??'not opened'}</summary><p className="mt-3">Stored enrollment: {j.enrollment?.effectiveDay} · version {j.enrollment?.version} · member accumulator ${((j.enrollment?.oopCents??0)/100).toFixed(2)}</p><p className="mt-2">Synthetic member: {j.memberId}</p>{j.claims.map(c=>{const o=JSON.parse(c.outcome);return <p key={c.id} className="mt-2">Attempt {c.attempt+1}: {o.responseStatus==='P'?'Paid':`Rejected (${o.rejectCodes.join(', ')})`} · member ${(o.patientPayCents/100).toFixed(2)} · plan ${(o.planPaidCents/100).toFixed(2)} · {c.entries.length} ledger entries</p>;})}{j.verification&&<pre className="mt-3 max-h-48 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(JSON.parse(j.verification),null,2)}</pre>}<button className={`${button} mt-3`} onClick={()=>setSelected(j.itemId)}>Open agent handoffs and evidence</button></details>)}
      </section>
      <section aria-label="Model budget" className="rounded-xl border border-slate-200 bg-white p-4">
        <h2 className="font-medium">Shared model allowance · $20/day</h2>
        {data.budget ? <>
        <p className="mt-1 text-sm text-slate-600">{data.budget.day} · New York · ${(data.budget.accountedMicros/1_000_000).toFixed(2)} accounted · ${(data.budget.reservedMicros/1_000_000).toFixed(2)} reserved · ${(data.budget.remainingMicros/1_000_000).toFixed(2)} available</p>
        {data.budget.pauseReason && <p className="mt-2 text-sm text-amber-800">{data.budget.pauseReason}</p>}
        <p className="mt-2 text-xs text-slate-500">Conservative allowance accounting, not an invoice. Uncertain charges stay reserved. Covers Glass app model calls; hosting, subscriptions and external calls are separate.</p>
        {data.budget.agents.length>0 && <details className="mt-3 text-sm"><summary className="cursor-pointer">Usage by agent</summary><ul className="mt-2 space-y-1">{data.budget.agents.map(a=><li key={a.agentId}>{a.agentId}: ${(a.accountedMicros/1_000_000).toFixed(2)} accounted · ${(a.reservedMicros/1_000_000).toFixed(2)} reserved{a.uncertainCalls>0 ? ` · ${a.uncertainCalls} uncertain calls` : ''}</li>)}</ul></details>}
        </> : <p role="status" className="mt-2 text-sm text-amber-800">Allowance temporarily unavailable. The next refresh will retry.</p>}
      </section>
      {!data.control && <button disabled={busy} className={button} onClick={() => act('initialize')}>Initialize roadmap and queue</button>}
      {data.jobs?.filter(j=>j.status==='pending' && j.error && new Date(j.availableAt).getTime()>observedAt).map(job=><p key={job.id} className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm">{job.type}: {job.error} Next attempt: {new Date(job.availableAt).toLocaleString()}.</p>)}
      {data.jobs?.filter(j=>j.status==='failed').map(job=><div key={job.id} role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm"><p className="font-semibold">{job.type} failed after {job.attempts} attempts</p><p className="mt-1 break-words">{job.error}</p><button disabled={busy} className={`${button} mt-2`} onClick={()=>act('retry',{id:job.id})}>Retry job</button></div>)}
      {adding && <form className="space-y-3 rounded-xl border bg-white p-4" onSubmit={async e => { e.preventDefault(); if (await act('create', { dedupeKey: `user:${crypto.randomUUID()}`, kind: 'feature', capability: 'Requested work', title, description: draft, owner: 'Engineering agent' })) { setAdding(false); setDraft(''); setTitle(''); } }}><label className="block text-sm">Title<input required maxLength={200} value={title} onChange={e=>setTitle(e.target.value)} className={inputClass}/></label><label className="block text-sm">Desired behavior and how you will know it works<textarea required maxLength={12000} value={draft} onChange={e=>setDraft(e.target.value)} className={inputClass} rows={3}/></label><button disabled={busy} className={button}>Add to queue</button></form>}
      <div className="flex flex-wrap gap-2" aria-label="Filter work queue">{['active', ...statuses].map(s=><button key={s} className={`${button} ${filter===s ? '!border-blue-600 !bg-blue-50 !text-blue-800' : ''}`} onClick={()=>setFilter(s)}>{labels[s] ?? 'All active'}{s !== 'active' ? ` (${count(s)})` : ''}</button>)}</div>
      <div className="grid items-start gap-5 lg:grid-cols-2">
        <div className="max-h-[720px] overflow-auto rounded-xl border border-slate-200 bg-white">
          {items.length === 0 && <p className="p-6 text-sm text-slate-500">No work in this view.</p>}
          {items.map(item=><button key={item.id} className={`block w-full border-b border-slate-100 p-4 text-left last:border-b-0 hover:bg-slate-50 ${selected===item.id ? 'bg-blue-50' : ''}`} onClick={()=>{setSelected(item.id);setAnswer('');}}><div className="flex items-center justify-between gap-2 text-xs"><span className="font-medium text-slate-500">P{item.priority} · {item.kind} · {item.capability}</span><span className={item.status==='needs_input' ? 'font-semibold text-amber-700' : 'text-blue-700'}>{labels[item.status]}</span></div><h2 className="mt-2 font-medium">{item.title}</h2><p className="mt-1 text-xs text-slate-500">{item.owner}{item.status==='in_progress' && item.leaseUntil && new Date(item.leaseUntil).getTime()<observedAt ? ' · lease expired; awaiting recovery' : ''}</p>{item.question && <p className="mt-2 text-sm text-amber-800">{item.question}</p>}</button>)}
          <p className="border-t p-3 text-xs text-slate-400">Showing up to 500 items; totals include the full queue. Refreshes every 15 seconds.</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-5">
          {current ? <>
            <p className="text-xs text-slate-500">{current.id}</p><h2 className="mt-2 text-lg font-semibold">{current.title}</h2><p className="mt-3 whitespace-pre-wrap text-sm leading-6 text-slate-600">{current.description}</p>
            {current.question && <div className="mt-4 rounded-lg bg-amber-50 p-4"><p className="font-medium text-amber-900">{current.question}</p><textarea aria-label="Your answer" className={`${inputClass} mt-3`} rows={3} value={answer} maxLength={4000} onChange={e=>setAnswer(e.target.value)}/><button disabled={busy || !answer.trim()} className={`${button} mt-2`} onClick={()=>act('update', { id: current.id, revision: current.revision, status: 'queued', message: 'User answered; ready to resume.', answer })}>Answer and resume</button></div>}
            {current.answer && <p className="mt-4 rounded-lg bg-blue-50 p-3 text-sm">Your latest answer: {current.answer}</p>}
            <h3 className="mt-5 text-sm font-semibold">Evidence</h3>{current.evidence.length ? current.evidence.map((e,i)=><details key={i} className="mt-2 rounded-lg border p-3 text-sm"><summary className="cursor-pointer font-medium">{e.label}</summary><pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{e.detail}</pre></details>) : <p className="mt-2 text-sm text-slate-500">No verification evidence yet.</p>}
            {current.status==='review' && <button disabled={busy} className={`${button} mt-4`} onClick={()=>act('update', { id: current.id, revision: current.revision, status: 'queued', message: 'User requested another investigation or revision.' })}>Return for more work</button>}
            <h3 className="mt-5 text-sm font-semibold">Activity</h3>{current.events.map(e=><div key={e.id} className="mt-3 border-l-2 border-slate-200 pl-3"><p className="text-xs text-slate-500">{e.actor} · {new Date(e.createdAt).toLocaleString()}</p><p className="mt-1 whitespace-pre-wrap text-sm">{e.message}</p></div>)}
          </> : <p className="text-sm text-slate-500">Select an item to see its objective, agent, evidence, and questions.</p>}
        </div>
      </div>
      <section className="rounded-xl border border-slate-200 bg-white p-5"><h2 className="text-lg font-semibold">Synthetic operating days</h2><p className="mt-1 text-sm text-slate-500">Real engine execution with scripted counterparties. Voice calls, external payments, and production integrations are not represented as completed.</p>
        {latest && <p className="mt-3 text-sm">Latest day: {latest.day} · {latest.summary.submitted} initial claims + {latest.summary.retries} retries · {latest.summary.calls} calls · {latest.summary.openCases} unresolved cases · {latest.summary.checks} checks · {latest.summary.failures} mismatches</p>}
        <div className="mt-3 flex flex-wrap gap-2">{data.days.map(d=><button className={button} key={d.id} onClick={()=>viewDay(d.day)}>{d.day} · inspect events</button>)}</div>
        {feedError && <p role="alert" className="mt-3 text-red-700">{feedError}</p>}
        {feedDay && <div className="mt-4 max-h-96 overflow-auto"><p className="mb-2 text-xs text-slate-500">{feedDay} · {feed.length} events · synthetic timestamps</p>{feed.map(e=><div key={e.id} className="border-t py-3"><p className="text-xs text-slate-500">{e.at.slice(11,19)} · {e.actor} · {e.journey}</p><p className="mt-1 text-sm"><strong>{e.kind.replaceAll('_',' ')}</strong> — {e.detail}</p></div>)}</div>}
      </section>
      <section className="rounded-xl border border-slate-200 bg-white p-5"><h2 className="text-lg font-semibold">PBM capability coverage</h2><p className="mt-1 text-sm text-slate-500">{data.coverage.domains.length} domains · {data.coverage.domains.reduce((n,d)=>n+d.capabilities.length,0)} capabilities · each has a coverage work item. Listing a capability does not mean it is implemented.</p><p className="mt-1 text-xs text-slate-400">{data.coverage.note}</p><div className="mt-4 grid gap-3 sm:grid-cols-2">{data.coverage.domains.map(d=><details key={d.code} className="rounded-lg border p-3"><summary className="cursor-pointer text-sm font-medium">{d.name} <span className="text-slate-400">({d.capabilities.length})</span></summary><ul className="mt-2 space-y-2 text-xs text-slate-600">{d.capabilities.map(c=><li key={c.id}>{c.id} · {c.name}</li>)}</ul></details>)}</div></section>
    </>}
  </div>;
}
function Metric({label,value,icon}:{label:string;value:number;icon:React.ReactNode}) { return <div className="rounded-xl border border-slate-200 bg-white p-4"><div className="flex items-center justify-between text-sm text-slate-500">{label}{icon}</div><p className="mt-2 text-3xl font-semibold">{value}</p></div>; }
