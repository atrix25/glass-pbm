<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## Glass simulation

- Use the authenticated Fly queue for engineering ownership and renew leases with an in-progress update.
- Verify access against the persisted claim, fill, accumulator and ledger before reporting it. Check transcript claims separately using both uncertainty and false-resolution fixtures. See [simulation lessons](docs/solutions/versioned-longitudinal-simulation.md).
- Complete outbound access callbacks only when the reply affirmatively confirms the outcome and cites current verified access. Recheck access before persisting the confirmation.
- Before certifying settlement, match signed ledger postings to the source obligation. Restate prior close reports when delayed settlement evidence arrives.
- Validate stored settlement evidence before certifying it. Missing or malformed proof leaves an open variance and unconfirmed cash.
- If Fly SSH fails, use authenticated Machine Exec on the live worker. Check the live item revision before retrying an ambiguous write. See [engineering runner lessons](docs/solutions/engineering-runner-evidence.md).
- For settlement-only scenarios, reuse the existing claim expectation explicitly and cover the new lifecycle in integration tests. See [simulation lessons](docs/solutions/versioned-longitudinal-simulation.md).
- Replay overlapping synthetic claim blocks with the saved context. Check the first reject and persisted case progression separately. See [simulation lessons](docs/solutions/versioned-longitudinal-simulation.md).
- For repeat fills, drain business tasks past the first retry. Check every reject, PA and retry against the prior fill window. See [simulation lessons](docs/solutions/versioned-longitudinal-simulation.md).

- At synthetic invoice close, verify exactly one canonical disbursement posting per settled remittance, including same-parent duplicates. See [simulation lessons](docs/solutions/versioned-longitudinal-simulation.md).
- Match synthetic account ledger postings and reversals to the source claim obligations before certifying totals.
- Gate follow-up clinical work on the observed claim rejection and persisted enrollment. A PA approval cannot resolve a coverage rejection. See [simulation lessons](docs/solutions/versioned-longitudinal-simulation.md).
- Before confirming access, validate the journal against independent adjudication evidence, source claim, posted status and verification time, and match the fill drug, supply and date. See [simulation lessons](docs/solutions/versioned-longitudinal-simulation.md).
- Requeue account and complaint drafts independently, retain their due dates and source evidence, and bind closure to the exact current reviewed draft. See [simulation lessons](docs/solutions/versioned-longitudinal-simulation.md).
- Bind delayed synthetic client disagreements to their original complaint review revision. Skip stale challenges after another revision begins. See [simulation lessons](docs/solutions/versioned-longitudinal-simulation.md).
- Trace each appeal through its original PA within the same environment, member and case. Verify both decisions in the service facts separately from access. See [simulation lessons](docs/solutions/versioned-longitudinal-simulation.md).
- Check host sleep history when wall-clock runner subprocesses time out. Use an awake host for full verification and reconcile remote writes after an interruption. See [engineering runner lessons](docs/solutions/engineering-runner-evidence.md).
- Check retry timing against the authorizing turn and scheduling time on the simulation clock. Trace consent to the specific receipt and task after the conversation ends. See [simulation lessons](docs/solutions/versioned-longitudinal-simulation.md).
