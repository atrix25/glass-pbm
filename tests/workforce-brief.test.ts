import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  day: vi.fn(),
  item: vi.fn(),
  complaint: vi.fn(),
  update: vi.fn(),
  judge: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  prisma: {
    workforceDay: { findUniqueOrThrow: mocks.day },
    workforceItem: { findUniqueOrThrow: mocks.item, findUnique: mocks.complaint },
  },
}));
vi.mock('@/lib/workforce/store', () => ({ workforceScope: () => 'test-scope', updateWorkforceItem: mocks.update }));
vi.mock('@/lib/agents/brain', () => ({ judge: mocks.judge }));

import { answerDailyAccountQuestion } from '@/lib/workforce/brief';

const day = '2026-11-25';
const summary = { calls: 12, resolvedCalls: 4, openCases: 8, planPaidCents: 16000 };
const events = [
  { id: `${day}:1`, at: `${day}T00:00:01.000Z`, journey: `${day}:member-1`, kind: 'claim_adjudicated', actor: 'Glass engine', detail: 'Rejected (75).', data: { status: 'R', rejectCodes: ['75'], memberId: 'synthetic-member-0001' } },
  { id: `${day}:2`, at: `${day}T00:00:02.000Z`, journey: day, kind: 'client_complaint', actor: 'Synthetic employer benefits manager', detail: 'An employee reports a rejected prescription. Please investigate.', data: { scenario: 'prior_auth', sourceJourney: `${day}:member-1`, complaintVersion: 1 } },
];

describe('daily account question and client complaint workflow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.day.mockResolvedValue({ summary: JSON.stringify(summary), events: JSON.stringify(events) });
    mocks.item.mockResolvedValue({ id: 'account-item', revision: 0, status: 'queued', description: 'Answer the daily synthetic access question.' });
    mocks.complaint.mockResolvedValue({ id: 'complaint-item', revision: 3, status: 'queued' });
    mocks.update.mockImplementation(async (input: { id: string; revision: number; status: string }) => ({ ...input, revision: input.revision + 1 }));
    mocks.judge.mockResolvedValue({
      value: { answer: 'The synthetic daily question is answered from the ledger.', complaintResponse: 'We are investigating the linked synthetic rejection; the full cohort is not yet confirmed.', ...summary },
      brain: 'model', model: 'test-model', usage: { inputTokens: 10, outputTokens: 20 }, elapsedMs: 25,
      fallbackReason: null, reservationId: 'reservation-1', budgetBlocked: false,
    });
  });

  it('drafts both responses from the source claim and leaves them awaiting review', async () => {
    const result = await answerDailyAccountQuestion(day);

    expect(result).toMatchObject({ itemId: 'account-item', numericGatePassed: true, brain: 'model' });
    expect(mocks.judge).toHaveBeenCalledOnce();
    const prompt = mocks.judge.mock.calls[0][0].prompt as string;
    expect(prompt).toContain(events[1].detail);
    expect(prompt).toContain(events[0].id);
    expect(prompt).toContain('Representative source journey');
    expect(prompt).not.toContain('synthetic-member-0001');

    const updates = mocks.update.mock.calls.map(([input]) => input as { id: string; status: string; evidence?: { label: string; detail: string }[] });
    expect(updates.filter(x => x.status === 'review').map(x => x.id)).toEqual(['account-item', 'complaint-item']);
    const complaintEvidence = updates.filter(x => x.id === 'complaint-item').at(-1)?.evidence ?? [];
    expect(complaintEvidence.find(x => x.label === 'Client response draft')?.detail).toContain('Not sent externally');
    expect(complaintEvidence.find(x => x.label === 'Source complaint and linked journey')?.detail).toContain(events[0].id);
  });

  it('fails both drafts closed when the model changes a ledger total', async () => {
    mocks.judge.mockResolvedValueOnce({
      value: { answer: 'Unreconciled draft.', complaintResponse: 'Do not send.', ...summary, calls: summary.calls + 1 },
      brain: 'model', model: 'test-model', usage: {}, elapsedMs: 25, fallbackReason: null, reservationId: 'reservation-2', budgetBlocked: false,
    });

    const result = await answerDailyAccountQuestion(day);
    expect(result.numericGatePassed).toBe(false);
    expect(mocks.update.mock.calls.map(([input]) => (input as { status: string }).status).filter(status => status === 'failed')).toHaveLength(2);
  });
});
