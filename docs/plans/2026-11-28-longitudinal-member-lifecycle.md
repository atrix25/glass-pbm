---
title: Persist synthetic household and prescription lifecycles
status: implementation
---

## Goal

Complete workforce item `cmwy5nlb70000skhwp6193ovb`: persist household relationships, enrollment changes, adherence gaps, specialty starts and 30/90-day fills, with causal references across daily claims and service cases. This remains a fictional, deterministic operational simulation, not a model of medication consumption or a clinical recommendation.

## Design and compatibility

Keep the existing version-1 `simulateDay` default and historical service evidence readable. Production daily execution explicitly selects version 2. Extend the existing `WorkforceMember.state` JSON, requiring no schema migration. Member profiles derive from stable member IDs, with dated fictional sponsor coverage and prescription events. Preserve observed historical fills when upgrading old state; no unobserved fill is invented. Household role is descriptive and does not imply shared member accumulators.

Version 2 prioritizes due existing members before adding members. Ordinary fills use actual 30/90-day adjudication requests and designated specialty context. Existing adversarial fixtures remain explicitly versioned 30-day fixtures. Coverage changes can reject an ordinary claim and remain unresolved until the effective date permits a later paid claim. An adherence gap denotes a missing fill, not proof of nonadherence. Paid unreversed claims alone advance refill history. Claims retain previous journey/fill/case pointers; later verified outcomes link back to pending cases without claiming that separately queued conversations ran.

## Implementation units

- U1: pure lifecycle profile, due-date and context helpers; deterministic JSON upgrade.
- U2: version-2 integration into daily simulation and persisted execution; source evidence compatibility for existing service conversations.
- U3: pure lifecycle regression tests and disposable-Postgres persistence/idempotency checks, added to CI.

## Verification contract

Preserve existing version-1 replay tests. Verify exact 30/90 boundaries, leap day/year rollover, household identity, delayed coverage and reinstatement, specialty start, deliberate gaps, reversal behavior and old JSON upgrade. Confirm input state remains immutable, replay is identical, prior event pointers resolve, and repeated daily transactions do not duplicate events or member advances. Run typecheck, focused tests, independent accounting fixtures, build and CI. Test DB must be disposable and local; no model provider calls.

## Risks and limits

Service facts historically reconstruct a fixed 30-day early-refill fixture: preserve that fixture for both versions and label it explicitly. Ordinary lifecycle claims carry their actual request snapshots. Rollout changes future days only; recorded days are immutable. No clinical approval, cash movement or external notification is introduced. Separate coding-agent review is required before the parent workflow merges/deploys.

## Planning confidence

Implementation points and persistence contract verified against `simulation.ts`, `store.ts`, `service-facts.ts`, and `WorkforceMember`. No unresolved product choices. Full planning-skill document review is not claimed; final implementation review and CI are separate evidence gates.
