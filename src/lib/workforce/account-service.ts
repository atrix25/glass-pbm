import type { Prisma, WorkforceServiceSession } from '@/generated/prisma';
import { z } from 'zod';
import { reconcileAccountDay } from './account-evidence';
import { followupQuestion, type ServiceSource } from './service-facts';

const reply = z.object({
  role: z.literal('agent'), execution: z.literal('model'),
  text: z.string().trim().min(1), at: z.iso.datetime(),
});
const member = z.object({ role: z.literal('member'), execution: z.literal('scripted'), text: z.string() });
const transcript = z.tuple([member, reply, member, reply]);
const receipt = z.discriminatedUnion('tool', [
  z.object({ tool: z.literal('read_claim_and_policy'), turn: z.number(), contactId: z.string() }),
  z.object({ tool: z.literal('prepare_internal_handoff'), turn: z.number(), taskId: z.string().min(1) }),
  z.object({ tool: z.literal('verify_recorded_access'), turn: z.number() }),
  z.object({ tool: z.literal('schedule_synthetic_retry'), turn: z.literal(1), jobId: z.string() }),
]);
const run = z.object({ turn: z.number(), phase: z.string(), brain: z.string() });

export const serviceReportSchema = z.object({
  asOf: z.iso.datetime(),
  contacts: z.number().int().nonnegative(),
  answered: z.array(z.object({
    contactId: z.string(), sessionId: z.string(), completedAt: z.iso.datetime(),
  })),
});

type Batch = Parameters<typeof reconcileAccountDay>[0];
type Contact = Extract<ReturnType<typeof reconcileAccountDay>, { ok: true }>['events'][number];

function completion(session: WorkforceServiceSession, contact: Contact, version: number, asOf: Date) {
  const facts = JSON.parse(session.facts) as ServiceSource;
  const messages = transcript.parse(JSON.parse(session.transcript));
  const receipts = z.tuple([receipt, receipt]).parse(JSON.parse(session.receipts).slice(0, 2));
  const runs = z.array(run).parse(JSON.parse(session.runs));
  const completedAt = messages[3].at;
  if (session.turn !== 2 || session.id !== `${session.scope}:service:${contact.id}` ||
      facts.contactId !== contact.id || facts.day !== session.day || facts.sourceVersion !== version ||
      facts.scenario !== contact.data.scenario || session.scenario !== facts.scenario ||
      facts.memberText !== contact.detail || messages[0].text !== contact.detail || messages[2].text !== followupQuestion(facts) ||
      messages[1].at > completedAt || completedAt > asOf.toISOString() ||
      !receipts.every((r, turn) => r.turn === turn &&
        (r.tool !== 'read_claim_and_policy' || r.contactId === contact.id) &&
        (r.tool !== 'schedule_synthetic_retry' || r.jobId === `workforce-service-followup:${session.id}`) &&
        runs.filter(r => r.phase === 'reply' && r.brain === 'model' && r.turn === turn).length === 1)) {
    throw Error('Incomplete or mismatched service evidence.');
  }
  return { contactId: contact.id, sessionId: session.id, completedAt };
}

// The batch is immutable. Later service turns are a separate, as-of measure.
export async function accountServiceReport(tx: Prisma.TransactionClient, batch: Batch, asOf: Date) {
  const source = reconcileAccountDay(batch);
  if (!source.ok) return null;
  const events = new Map(source.events.map(event => [event.id, event]));
  const contacts = source.events.filter(e => e.kind === 'member_call').map(e => e.id);
  const sessions = await tx.workforceServiceSession.findMany({
    where: { scope: batch.scope, day: batch.day, status: 'answered', contactId: { in: contacts } },
    orderBy: { contactId: 'asc' },
  });
  try {
    const answered = sessions.map(session => {
      const contact = events.get(session.contactId)!;
      const claim = events.get(String(contact.data.claimEventId));
      if (claim?.kind !== 'claim_adjudicated' || claim.journey !== contact.journey || claim.data.checksPassed !== true) {
        throw Error('The service contact has no verified source claim.');
      }
      return completion(session, contact, source.receipt.source.scenarioVersion, asOf);
    });
    return { asOf: asOf.toISOString(), contacts: contacts.length, answered };
  } catch {
    // Keep an invalid service record from certifying a count or blocking the original claim report.
    return null;
  }
}
