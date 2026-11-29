import { callReportCommand } from './calls';
import { workforceReader } from './notifications';
import { taskConversation, type SlackTaskContext } from './conversations';
import { modelBudget } from '@/lib/model-budget/store';
import { workforceSnapshot, workforceScope } from './store';

export async function workforceSlackCommand(text: string, userId: string, context?: SlackTaskContext): Promise<string | null> {
  const cleaned = text.replace(/<@[A-Z0-9]+>/g, ' ').trim();
  if (/^workforce\s*:?\s+calls?(?:\s|$)/i.test(cleaned)) {
    if (!workforceReader(userId)) return 'Your Slack account is not enabled for Glass contact reports.';
    return callReportCommand(workforceScope(), cleaned.replace(/^workforce\s*:?\s*/i,''));
  }
  const taskReply=await taskConversation(workforceScope(),cleaned,userId,context);
  if(taskReply!==null)return taskReply;
  if (!/^workforce(?:\s|:|$)/i.test(cleaned)) return null;
  const admins = new Set((process.env.SLACK_WORKFORCE_USER_IDS ?? '').split(',').map(s=>s.trim()).filter(Boolean));
  const readers = new Set((process.env.SLACK_PBM_ALLOWED_USER_IDS ?? '').split(',').map(s=>s.trim()).filter(Boolean));
  if (!admins.has(userId) && !readers.has(userId)) return 'Your Slack account is not enabled for the Glass workforce queue.';
  const command = cleaned.replace(/^workforce\s*:?\s*/i,'').trim();
  if (command.toLowerCase() === 'budget') {
    const b = await modelBudget.snapshot();
    const usd = (n:number) => `$${(n/1_000_000).toFixed(2)}`;
    return [`Glass model allowance · ${b.day} · New York`, `Shared limit: ${usd(b.limitMicros)} / day`, `Accounted: ${usd(b.accountedMicros)} · Reserved: ${usd(b.reservedMicros)} · Available: ${usd(b.remainingMicros)}`, b.pauseReason, ...b.agents.map(a=>`${a.agentId}: ${usd(a.accountedMicros)} accounted, ${usd(a.reservedMicros)} reserved${a.uncertainCalls ? ` (${a.uncertainCalls} uncertain calls)` : ''}`), 'Conservative token accounting, not an invoice. Covers Glass app model calls; hosting, ChatGPT/Codex subscriptions and external calls are separate.'].filter(Boolean).join('\n');
  }
  const data = await workforceSnapshot();
  const items = data.items.filter(x=>command.toLowerCase()==='questions' ? x.status==='needs_input' : x.status!=='done').slice(0,12);
  return [`Glass workforce · ${data.control?.enabled ? 'daily simulation enabled' : 'simulation paused'}`, ...items.map(x=>`• [${x.status}] ${x.title}\nOwner: ${x.owner} · ID: ${x.id}${x.question ? `\nQuestion: ${x.question}` : ''}`), items.length ? '' : 'No matching work items.', 'Open https://glass-pbm-demo.fly.dev/workforce for evidence and the complete queue.', 'Commands: `workforce calls`, `workforce calls YYYY-MM-DD page 1`, `workforce call <contact-id>`, `workforce watch`, `workforce unwatch`, `workforce agents`, `workforce task <id>`, `workforce ask <id> | question`, `workforce journey`, `workforce request <title> | description`, `workforce budget`, `workforce`, `workforce questions`, `workforce answer <item-id> <revision> | <your answer>`.'].filter(Boolean).join('\n\n').slice(0,8000);
}
