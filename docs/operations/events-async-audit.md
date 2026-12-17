# Events, buses and async work: audit (#1876)

Read from `main` at 12f102f on 2026-12-17. Audit only: every finding below is a keep, a fix or a delete, ranked by risk.
Principle (#1851): use EventBridge, SQS and Lambda correctly at pilot scale, with no new fixed cost.

## What exists

**One bus.** Every service, lifecycle and analytics event goes through the SBT event bus (`EVENT_BUS_NAME`). There is no second custom bus.

**Producers.**

| Producer | Source | How it publishes |
|---|---|---|
| identity service (35 detail types) | `edforge.identity-service` | `EventServiceBase.publishEvent` (fire-and-forget, schema-validated) and the identity outbox (staff lifecycle, `StaffStatusChanged`) |
| academics service (46 types) | `edforge.academics-service` | `EventServiceBase` and the academics outbox (`GuardianUnlinked`, `PortalAccessChanged`, guardian portal provisioning) |
| finance service (13 types) | `edforge.finance-service` | `EventServiceBase` |
| academics nightly reconcile | active-students source | direct `PutEvents` (student count for the plan clock) |
| identity reporting snapshot | report-aggregator source | direct `PutEvents` |
| plan clock, sign-up, provisioner, deprovisioner, offboarding | `edforge.signup`, `sbt.application.plane`, plan-clock source | direct `PutEvents` |
| Cognito post-auth trigger | `edforge.analytics` | `LoginSuccess` |
| analytics rollup | `edforge.analytics` | `TenantDormant` (deterministic UUID since #1522) |

**Consumers (EventBridge rules).**

| Rule | Pattern | Target | Retry / DLQ |
|---|---|---|---|
| `edforge-domain-events` | all three service sources | analytics aggregator | 2 retries, 5 min, aggregator DLQ |
| `edforge-analytics-native` | `edforge.analytics` | analytics aggregator | 2 retries, 5 min, aggregator DLQ |
| `edforge-workspace-settings-updated-to-api` | identity `WorkspaceSettingsUpdated` | analytics API function | 2 retries |
| `edforge-report-aggregator-snapshot-requested` | reporting snapshot | report aggregator | 2 retries, 60 min |
| `edforge-result-batch-exam-closed-<tier>` | academics `ExamStatusTransitioned`, `toStatus=closed` | result-batch function | 2 retries, 60 min, own DLQ and alarm |
| `edforge-guardian-unlinked-<tier>` | academics `GuardianUnlinked`, `PortalAccessChanged` | identity jobs | 8 retries, 2 h, own DLQ in the jobs-DLQ alarm |
| `edforge-user-email-changed-<tier>` | identity `UserEmailChanged` | academics worker | 8 retries, 2 h, own DLQ in the jobs-DLQ alarm |
| provisioning, deprovisioning, offboarding, data export, sign-up provisioner, seeder | SBT and sign-up events | control-plane functions | 2 retries, 15 min; failures email `edforge-provisioning-alerts` |
| usage meter | active-students count | usage meter | 2 retries, own DLQ |

**Queues.** Finance, academics and messaging job queues (SQS, 3 receives then DLQ, `enabled: true` mappings, 30-minute age signal in the jobs-DLQ alarm). Schedules run on EventBridge Scheduler (finance timers, nightly reconciles, rollup) or 5-minute rules (outbox sweeps, sign-up sweep).

## Findings, ranked by risk

| # | Risk | Finding | Decision |
|---|---|---|---|
| 1 | Medium | `EventServiceBase.publishEvent` is best effort: a failed `PutEvents` is logged and dropped (`TODO: Implement DLQ`). Events that drive other work already go through an outbox (guardian unlink, portal access, staff status, email change), so no cross-service write is lost today. What can be lost is analytics counts and the `ExamStatusTransitioned` that starts a result batch. | **Fix (small):** route `ExamStatusTransitioned` through the academics outbox, or have the result-batch path tolerate a missed event (operator re-run). Rule for new work: an event that makes another service write must use the outbox. New issue. |
| 2 | Medium | The event DLQ in controlplane (`edforge-event-dlq-<env>`, its final DLQ, a re-publishing processor, an alarm and a dashboard) is not the dead-letter target of any rule: no rule names it and no code writes to it. It costs one alarm slot and runs X-Ray tracing (the platform audit chose no X-Ray). | **Delete** in a Tier 2 controlplane PR after one check that the queue has had no messages for 14 days; frees an alarm. Until then it stays enabled (#2217 states `enabled: true`). New issue. |
| 3 | Low | The analytics aggregator receives every domain event (~94 types) through `edforge-domain-events`, maps about 60, and drops the rest (counts are approximate: taken from string literals in the events services and `event-metric-map.ts`) with a warning log line each. 35 emitted types have no mapping (exam score, class period, location, calendar, academic session events and others). | **Fix (cheap):** narrow the rule's `detailType` list to the mapped types, which removes invocations and warning lines. Generated from `event-metric-map.ts` with a spec so the two cannot drift. New issue. |
| 4 | Low | The aggregator publishes `AnalyticsEventsProcessed` and `AnalyticsAggregateWritten` with a `DetailType` dimension: one custom metric per type per metric name. At ~60 mapped types that is up to ~120 custom metrics. | **Verify** the count with the runner inspect (cost); if it shows, drop the dimension (plan rule: no high-cardinality dimensions). |
| 5 | Low | Every successful publish logs an info line with the tenant id. | **Keep for now:** it is the only publish trace; the platform audit (#2189) owns log volume. |
| 6 | Low | `StaffStatusChanged` and a few others have no consumer yet; `LoginFailure`, `Logout`, `Session*` are mapped but nothing emits them. | **Keep:** cheap, and the map documents intent. Remove dead mappings with finding 3. |
| 7 | Info | Retries and DLQs on the rules that cause writes are correct (8 retries, 2 h, DLQ inside the jobs-DLQ alarm); job queues use 3 receives and partial batch failure. | **Keep.** |
| 8 | Info | No synchronous call was found that should be async, or the reverse: cross-service reads go over API-B with the caller's token, and slow work (bulk PDFs, exports, messaging) already runs on queues. | **Keep.** |
| 9 | Info | Idempotency: the aggregator dedupes on a UUID `eventId`; outbox items carry their own id and attempts; job rows use conditional writes. | **Keep.** |

## Done when

Findings 1 to 4 each have an issue (or a merged change); 5 to 9 need nothing.
