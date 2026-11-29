# First live engineering run: model-budget verification

The engineering runner claimed workforce item
`cmwy73s250000skjlvynfnpj1` from the live queue on November 28, 2026
(America/New_York). Run ID: `cfe9ffba-4058-430a-89d5-f49d6677aef1`.
The task was to verify the first successful metered account-operations call
after November 27 midnight. This report describes a point-in-time observation,
not a continuously refreshed dashboard or provider invoice.

## Production evidence

A read-only, repeatable-read Postgres transaction captured budget controls,
daily allowance rows, reservation metadata, account-brief execution receipts and
recent account-brief job states. No credentials, prompts or member conversations
were exported. No provider calls, budget releases or job retries were performed.
Raw evidence and the independent audit JSON are retained in this run's directory
under the repository's Git common directory.

The November 26 synthetic account brief
`cmwyiiqfc0009skh9asd4gzq4` executed just after midnight on November 27:

- Reservation: `cmwyiisrp004zskh9vqyyygbr`.
- Agent: `account-operations`; recorded model: `gpt-6.2-sol`.
- Created: November 27, 2026 at 00:00:05.029 New York.
- Settled: November 27, 2026 at 00:00:08.733 New York.
- Provider-reported tokens: 320 input and 135 output.
- Conservative allowance accounting: 2,950 microdollars ($0.00295),
  matching 320 × 5 + 135 × 10. The brief recorded 295 millicents.
- Reserved maximum: 91,985 microdollars; status: settled.

The independent audit reconciled all 1,735 settled reservations to the three
stored daily totals, including cross-midnight accounting. No cost, reservation,
usage, or daily-ledger mismatch was found. Recorded daily totals were $0.037475
for November 26, $6.184600 for November 27, and $0.778360 for November 28.

November 28 per-agent accounted amounts at capture were $0.360530 for the
simulation caller, $0.416615 for simulation service, and $0.001215 for Gemma
signals. These sum to the recorded day total.

The snapshot also contained 144 uncertain reservations retaining $13.774080
across days and 67 previously reconciled rejected reservations. This audit did
not establish the provider invoice outcome for those holds and did not release
them. The later daily account brief used a deterministic fallback with its
reservation retained; that is not a second successful provider completion.
All three inspected account-brief jobs were marked succeeded, which alone does
not establish model success or narrative quality.

## Engineering lesson

The first live run exposed a verification-path defect: the full lint command
included the untracked generated Prisma client and unrelated baseline errors.
The runner now lints tracked source and blocks errors in changed files, fatal
parse errors, or errors after lint/dependency/TypeScript configuration changes.
It retains unchanged-source findings as explicit baseline debt, not clean lint.
Tests cover changed-file rejection, configuration changes, fatal errors,
accounting corruption, missing daily rows and cross-midnight settlement.

Use `scripts/compound/budget-audit.mjs` to reproduce the accounting comparison
from a captured snapshot. The script uses the named November 2026 conservative
policy; it neither verifies current market pricing nor reconciles invoices.
The queue task and its parent feature remain subject to human review. A draft PR
for this tooling and report is not a merge, deployment, or release of budget.
