'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { CheckCircle2, ClipboardList, Search } from 'lucide-react';
import type { FullWorkforcePlanItem } from '@/lib/workforce/full-plan';

type RoadmapTask = { key: string; title: string; capability: string; priority: number; description: string };
const statusLabels: Record<string, string> = { queued: 'Queued', in_progress: 'Working', needs_input: 'Needs input', review: 'Awaiting review', done: 'Approved / complete', failed: 'Failed' };
const button = 'inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50';
const remainingScope = (item: FullWorkforcePlanItem) => item.evidence.some(e => /^remaining scope$|^remaining verification and scope$/i.test(e.label));
const eligible = (item: FullWorkforcePlanItem) => item.status === 'review' && ['feature', 'bug'].includes(item.kind) && item.evidence.length > 0 && !remainingScope(item) && !item.question;

export function WorkforcePlan({ items, roadmap }: { items: FullWorkforcePlanItem[]; roadmap: RoadmapTask[] }) {
  const router = useRouter();
  const [query, setQuery] = useState(''), [status, setStatus] = useState('all');
  const [reviewed, setReviewed] = useState<Record<string, number>>({}), [acknowledged, setAcknowledged] = useState(false);
  const [note, setNote] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''), [success, setSuccess] = useState('');
  const roadmapItems = useMemo(() => roadmap.map(task => ({ task, item: items.find(i => i.dedupeKey.endsWith(`:roadmap:${task.key}`)) ?? null })), [items, roadmap]);
  const visible = useMemo(() => items.filter(item => {
    const matchesStatus = status === 'all' || item.status === status;
    const q = query.trim().toLocaleLowerCase();
    const matchesQuery = !q || [item.title, item.description, item.capability, item.owner, item.kind].some(value => value.toLocaleLowerCase().includes(q));
    return matchesStatus && matchesQuery;
  }), [items, query, status]);
  const selected = Object.entries(reviewed).filter(([id, revision]) => {
    const item = items.find(candidate => candidate.id === id);
    return item && eligible(item) && item.revision === revision;
  }).map(([id, revision]) => ({ id, revision }));
  const counts = Object.fromEntries(Object.keys(statusLabels).map(key => [key, items.filter(item => item.status === key).length]));

  function toggle(item: FullWorkforcePlanItem, checked: boolean) {
    setReviewed(current => {
      const next = { ...current };
      if (checked) next[item.id] = item.revision;
      else delete next[item.id];
      return next;
    });
    setAcknowledged(false); setSuccess('');
  }

  async function bulkApprove() {
    setBusy(true); setError(''); setSuccess('');
    try {
      const response = await fetch('/api/workforce', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'bulk-accept', input: { items: selected, note } }),
      });
      const value = await response.json();
      if (!response.ok) throw Error(value.error ?? 'Bulk approval failed.');
      setSuccess(`${value.count} selected work item${value.count === 1 ? '' : 's'} accepted and closed.`);
      setReviewed({}); setAcknowledged(false); setNote(''); router.refresh();
    } catch (e) { setError(e instanceof Error ? e.message : 'Bulk approval failed. Refresh the plan and retry.'); }
    finally { setBusy(false); }
  }

  return <div className="mx-auto max-w-7xl space-y-8 pb-12">
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div><Link href="/workforce" className="text-sm font-medium text-blue-700">← Workforce dashboard</Link><p className="mt-4 text-xs font-semibold uppercase tracking-widest text-blue-700">Glass workforce</p><h1 className="mt-2 text-3xl font-semibold tracking-tight">Full plan and backlog</h1><p className="mt-2 max-w-3xl text-sm text-slate-600">{roadmap.length} roadmap priorities · {items.length} persisted work items across all statuses. Inspect objectives and evidence, then review eligible engineering items individually or approve a selected batch.</p></div>
      <Link href="/workforce/tasks?status=review" className={button}>Open review queue</Link>
    </div>

    <section className="space-y-4" aria-label="Product roadmap">
      <div className="flex items-center gap-2"><ClipboardList size={19}/><h2 className="text-xl font-semibold">Product plan</h2></div>
      <div className="grid gap-3 lg:grid-cols-2">{roadmapItems.map(({ task, item }, index) => <article key={task.key} className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500"><span>Priority {task.priority} · {task.capability}</span><span>{item ? statusLabels[item.status] ?? item.status : 'Not yet queued'}</span></div>
        <h3 className="mt-2 font-semibold">{index + 1}. {task.title}</h3>
        <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-600">{task.description}</p>
        {item && <Link className="mt-3 inline-block text-sm font-medium text-blue-700" href={`/workforce/tasks/${encodeURIComponent(item.id)}`}>Open linked evidence and task →</Link>}
      </article>)}</div>
    </section>

    <section className="space-y-4" aria-label="Full work backlog">
      <div className="flex flex-wrap items-end justify-between gap-3"><div><h2 className="text-xl font-semibold">Complete work backlog</h2><p className="mt-1 text-sm text-slate-600">All {items.length} records in this deployment, including capability work, requests, cases, and prior decisions.</p></div><label className="relative block w-full sm:w-80"><span className="sr-only">Search backlog</span><Search size={16} className="absolute left-3 top-3 text-slate-400"/><input value={query} onChange={e => setQuery(e.target.value)} className="w-full rounded-lg border border-slate-300 bg-white py-2.5 pl-9 pr-3 text-sm" placeholder="Search titles, owners, capabilities"/></label></div>
      <div className="flex flex-wrap gap-2" aria-label="Backlog status filter"><FilterButton name="all" current={status} count={items.length} onClick={setStatus}/>{Object.keys(statusLabels).map(key => <FilterButton key={key} name={key} current={status} count={counts[key] ?? 0} onClick={setStatus}/>)}</div>

      {selected.length > 0 && <section aria-label="Bulk approval" className="sticky top-2 z-10 space-y-3 rounded-xl border border-emerald-300 bg-emerald-50 p-4 shadow-lg">
        <div className="flex flex-wrap items-center justify-between gap-3"><div><h3 className="font-semibold text-emerald-950">Bulk approval · {selected.length} selected</h3><p className="mt-1 text-xs text-emerald-900">This closes engineering feature/bug work items. Business cases and service outcomes remain separate.</p></div><button className={button} onClick={() => { setReviewed({}); setAcknowledged(false); }}>Clear selection</button></div>
        <label className="block text-sm text-slate-700">Review note (required)<textarea value={note} onChange={e => setNote(e.target.value)} maxLength={2000} rows={2} className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-2.5" placeholder="Briefly record what you reviewed and why these items meet their acceptance criteria."/></label>
        <label className="flex items-start gap-2 text-sm text-slate-700"><input type="checkbox" checked={acknowledged} onChange={e => setAcknowledged(e.target.checked)} className="mt-1"/><span>I reviewed the acceptance criteria and evidence for every selected item. Close only the engineering work; this does not resolve separate member, clinical, or financial cases.</span></label>
        <button className="inline-flex items-center gap-2 rounded-lg bg-emerald-800 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-40" disabled={busy || !acknowledged || note.trim().length < 8 || selected.length > 50} onClick={() => void bulkApprove()}><CheckCircle2 size={16}/>{busy ? 'Applying decisions…' : `Approve and close ${selected.length} item${selected.length === 1 ? '' : 's'}`}</button>
        {selected.length > 50 && <p role="alert" className="text-sm text-red-800">Bulk approval is limited to 50 items per transaction.</p>}
        {error && <p role="alert" className="text-sm text-red-800">{error}</p>}{success && <p role="status" className="text-sm text-emerald-900">{success}</p>}
      </section>}

      {!visible.length && <p className="rounded-xl border bg-white p-6 text-sm text-slate-500">No backlog items match this search and status.</p>}
      <div className="space-y-3">{visible.map(item => {
        const canApprove = eligible(item), isSelected = reviewed[item.id] === item.revision;
        return <article key={item.id} className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-3"><div className="min-w-0"><p className="text-xs text-slate-500">P{item.priority} · {item.kind} · {item.capability} · {item.owner}</p><h3 className="mt-1 font-semibold">{item.title}</h3><p className="mt-2 text-sm text-slate-600">{item.nextStep ?? item.description.slice(0, 360)}</p></div><span className="shrink-0 rounded-full bg-slate-100 px-3 py-1 text-xs font-medium">{statusLabels[item.status] ?? item.status}</span></div>
          {item.status === 'review' && <p className={`mt-2 text-xs ${canApprove ? 'text-emerald-800' : 'text-amber-800'}`}>{canApprove ? 'Eligible engineering item. Inspect the recorded evidence before selecting.' : 'Individual review only: this is not a feature/bug item, or it has unresolved scope, a question, or missing evidence.'}</p>}
          <details className="mt-3 rounded-lg border border-slate-200 p-3"><summary className="cursor-pointer text-sm font-medium">Inspect objective and evidence ({item.evidence.length} records)</summary><p className="mt-3 whitespace-pre-wrap text-sm leading-6 text-slate-600">{item.description}</p>{item.question && <p className="mt-3 rounded bg-amber-50 p-3 text-sm text-amber-900"><strong>Question:</strong> {item.question}</p>}{item.evidence.map((e, index) => <details key={index} className="mt-2 rounded border p-3"><summary className="cursor-pointer text-sm font-medium">{e.label}</summary><pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words text-xs">{e.detail}</pre></details>)}</details>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3"><Link className="text-sm font-medium text-blue-700" href={`/workforce/tasks/${encodeURIComponent(item.id)}`}>Open task detail →</Link>{canApprove && <label className="flex items-center gap-2 text-sm font-medium text-emerald-900"><input type="checkbox" checked={isSelected} disabled={!isSelected && selected.length >= 50} onChange={e => toggle(item, e.target.checked)}/>Reviewed evidence — select for bulk approval</label>}</div>
        </article>;
      })}</div>
      <p className="text-xs text-slate-500">Backlog snapshot is read from one repeatable database view. A task changed after this page loaded will cause the entire bulk approval to be rejected; refresh and review it again.</p>
    </section>
  </div>;
}

function FilterButton({name,current,count,onClick}:{name:string;current:string;count:number;onClick:(name:string)=>void}) {
  const label = name === 'all' ? 'All' : statusLabels[name] ?? name;
  return <button className={`${button} ${current === name ? '!border-blue-600 !bg-blue-50 !text-blue-800' : ''}`} aria-pressed={current===name} onClick={() => onClick(name)}>{label} ({count})</button>;
}
