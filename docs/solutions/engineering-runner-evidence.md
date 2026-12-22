# Engineering runner lessons

Recorded November 28, 2026 while connecting the workforce queue to the local
Codex development workflow.

- **A stage update is not a lease renewal.** `recordWorkProgress` records stage,
  next step and PR URL, but does not extend `leaseUntil`. Use the existing
  in-progress item update to renew the two-hour engineering lease. Source:
  `src/lib/workforce/progress.ts` and `src/lib/workforce/mutations.ts`.
- **Remote progress needs the same payload transport as updates.** The remote
  workforce adapter previously forwarded JSON for create/update only. Progress
  also requires the base64 payload; the runner test checks that user text never
  enters remote shell syntax. Source: `scripts/workforce-remote.mjs` and
  `scripts/compound/runner.test.mjs`.
- **Working code is not automatically a checkout-ready baseline.** This session's
  live preflight reached the workforce queue, but the published default base
  lacked queue, evaluation and runner files present locally. Worktrees must be
  based on a reviewed published branch containing the dependencies. Do not use a
  hard reset to reconcile this difference. Evidence: Git common directory,
  `compound/preflight.json` (regenerated on each report).
- **Evaluation artifacts must not alter the source under verification.** Both
  evaluation runners accept an output path; engineering-run artifacts go outside
  tracked source. Publication binds checks and the review receipt to the exact
  source fingerprint and commit.
- **Keep billing boundaries explicit.** The runner makes no model requests; Codex
  was confirmed signed in with ChatGPT. That does not extend Glass's application
  API allowance or meter external API calls. Source: local login status and
  `docs/workforce-operating-model.md`.

Validation for this implementation: eight runner tests use temporary Git
repositories and fixture adapters; 54 focused regression tests passed with seven
skipped; the deterministic service evaluation passed 10/10 and contract
evaluation passed 32/32. These are local regression results, not a live PR or
deployment receipt.

## Fly queue transport recovery

When Fly SSH tunnel setup fails, retry the workforce CLI through authenticated Fly Machine Exec on the started worker. This keeps list, claim and in-progress updates on the same live queue. After any ambiguous write, verify the live item's owner, status and revision before renewing or retrying. A failed transport alone cannot establish whether the write took effect.

In engineering run `0df6bda7-5b90-4928-8d74-0cf55634ca41`, `queue-attempt1-reconciled.json` records the live revision after the SSH failure, and `fly-machine-adapter/fly` shows the same workforce CLI invoked through Machine Exec. The December 11 preflight again failed over SSH and passed through that adapter (`compound/learning-2026-12-11/preflight-ssh.json` and `preflight-machine-exec.json` in the Git common directory).

## Host sleep invalidates wall-clock verification

On December 22, the published integration baseline (`491326080def`) completed its accelerated 24-hour fixture in 16.344 seconds on fresh loopback Postgres. The preserved account change (`c1a23cc`) passed all 20 persisted brief tests. During runner verification, however, macOS recorded maintenance sleep from 08:08:22 to 08:12:01 New York time while the laptop was on battery with the lid closed. The `service-tests` queue update committed on Fly at 08:12:13 even though its local subprocess timed out; a read-only lookup confirmed revision 105 and the run's exact event before local reconciliation. A second runner attempt lost its lint subprocess to a wall-clock timeout. Keep these failures visible and check host sleep history before diagnosing product regressions or repeating full runs. Use an awake development host for time-bounded integration and renewals. The independent fixture result does not replace the runner's required verification.

Evidence: `compound/runs/09cb1a70-6678-4d4f-9c79-916c46d28447/` in the Git common directory (`baseline-accelerated.log`, `account-persisted-tests.log`, `host-sleep-evidence.txt`, `verification-result.log`, `live-reconcile.json`, `2-lint-regression.log`).
