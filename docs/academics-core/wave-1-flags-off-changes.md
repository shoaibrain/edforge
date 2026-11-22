# ACADEMICS_CORE_WAVE_1: behaviour that changes at deploy with every flag off (ACAD-REVIEW-94)

The owner is asked to accept each item explicitly in the hand-off.

- Nothing here is behind an `acad*` flag. No code was changed for this list.
- Each item says what changes, why it is a correction, the risk, and the rollback.
- "Rollback" means redeploying `tenant-template-stack-basic` (and `shared-infra-stack` for routes) from the previous tip, unless stated otherwise. No item needs a data migration to roll back.
- I verified items 1 and 2 in the code. Items 3–7 are taken from the cross-cutting review and spot-checked: the `claimSingleHolder` callers, the reconcile schedule, and `grade-overview.ts`, which is new.

## 1. Result cards: letter, overall percentage and default-policy choice (result-batch Lambda, `tenant-template-stack-basic`)

### What changes

The change is in `server/lib/result-generation/lambda/shared/term-aggregation.ts` and `result-batch/handler.ts`.

- **Letters.** Each subject letter and the overall letter now come from `letterBandFor`. The percentage is rounded once, at 2 decimals, and the letter is the best numeric band whose floor it reaches. Terminal-fail (NG) bands are never matched by a percentage.
  - Before, a band matched only when `min <= raw% <= max`. Anything else fell to the lowest band.
- **Correction (2026-11-22, after the deploy): the policy's `roundingRule` is not applied on cards.** `result-batch/handler.ts` builds the policy it passes to `aggregateTermResults` without `roundingRule`, so every card rounds `nearest`.
  - That is what `main` did before the wave, so no card is worse than before, but a school whose policy says round up or round down still gets `nearest`.
  - The aggregation already supports the rule. Passing `roundingRule: defaultPolicy.roundingRule` is a one-line fix that needs a `tenant-template-stack-basic` deploy.
  - Until then, the overall `percentage` uses `roundPercent(…, 'nearest')`, which is the same as before apart from a 1e-6 float-epsilon guard.
- **Default policy.** The batch now reads the `GRADEPOLICYDEFAULT#<school>` selector.
  - It falls back to the old GSI1 `isDefault AND isActive` query when no selector exists.
  - Before, it took whichever flagged row the index returned first.

### Why it is a correction (ADR-03, ACAD-1.B12)

- Under the old range match, a mark between legacy integer bands got the **lowest** letter. With A 90–100 and B 80–89, a mark of 89.5 got E/F instead of B. A mark above 100 (extra credit) also got the lowest letter.
- An NG range could be matched by percentage.
- A school whose policy says round up or round down had that rule ignored on the card. That is still true after this deploy (see the correction above).
- Two rows flagged default (the race the selector fixes) made the policy choice arbitrary.

### Which issued cards can change, and when (verified)

- **Already-issued cards never change.**
  - The batch writes each card as a `Put` with `attribute_not_exists(tenantId) AND attribute_not_exists(entityKey)`.
  - The key is `RESULT_CARD#<enrollmentId>#<cardId>` with a fresh `uuid()` (`handler.ts`, `buildResultCardItem`).
  - Nothing in the wave rewrites an existing RESULT_CARD row. No backfill or repair touches them.
- **Only cards produced by a batch run after deploy** use the new maths.
  - A batch runs only on `ExamStatusTransitioned` with `toStatus === 'closed'`.
  - `ALLOWED_EXAM_TRANSITIONS` allows `in_progress → closed` and `closed → published`. `published` is terminal, so each exam closes once.
  - In practice, the cards affected are those of exams **closed after the deploy**.
- **Edge cases.**
  - An exam-closed event that is retried, or redriven from a DLQ, after the deploy also runs the new maths. Because the card id is random, such a re-run writes a **second** card for the same enrollment rather than skipping. That is pre-existing behaviour on main, not something this wave introduced.
  - Do not redrive old result-batch DLQ messages without checking for existing cards first.
- **What can differ between cards from before and after the deploy for the same school:**
  - the letter, for marks between integer bands or above 100;
  - not the rounding: every card still rounds `nearest` (see the correction above);
  - the policy used, only if the school had more than one row flagged default.
- POL-A4 keeps the result card as the official result, so the first post-deploy cards should be spot-checked against the school's policy.

### Other paths

- The academics-side copy (`results/term-aggregation.service.ts`) has the same change, but it is not injected anywhere at runtime. It has no live effect.
- The gradebook's letter lookup (`grades.service.ts`) already used "best floor reached" on main. Its only change is that NG bands are excluded and the same float guard applies.

### Risk and rollback

- **Risk: low to medium.** It touches the official artefact, but only for exams closed after deploy, and only for the mark ranges listed above.
- **Rollback:** redeploy `tenant-template-stack-basic` from the previous tip. Cards written in between stay as written. Delete and regenerate them only by an explicit owner decision.
- **Alternative if the owner does not accept this:** gate the call in `deriveLetterForPercentage` and `roundPercent` behind a new flag until POL-A3/A4 are confirmed on a live card. That is not done.

## 2. Exits (withdraw, transfer, no-show) are always one audited transaction

### What changes

- `enrollment.service.ts` (around lines 1032, 1210 and 1521) calls `auditService().commit(...)` unconditionally.
- The ending association, the STUDENT update and one audit row are written in one `TransactWriteItems`.
- These responses are new:
  - **409 ENROLLMENT_CHANGED** when the association changed meanwhile;
  - **409 STUDENT_CHANGED** when the student row changed meanwhile;
  - **404** when the STUDENT row is missing.
- The STUDENT `#version` is bumped on every exit.
- The other audit rows gated by `acadAuditCoverage` (marks, attendance, enroll, policy) are still written only when that flag is on.

### Why it is a correction (ADR-07)

- Before, the association and the student were written separately. A failure between the two writes left a leaver "active" on one row and ended on the other.
- A concurrent edit could also overwrite the exit silently.

### Risk and rollback

- **Risk: low.** A client that retries on 409 recovers. A client that does not shows an error where it used to show success.
- The version bump can make a stale student-edit form receive a VERSION_CONFLICT, but only where `versionCheck` is on.
- **Rollback:** redeploy the previous tip. Audit rows already written stay. They are append-only and harmless.

## 3. Grade overview numbers

### What changes

`grade-overview.ts` is new. It recomputes the overview with ADR-03 maths: full paginated reads, one rounding, and the policy letter bands. The numbers can differ from main's.

### Why it is a correction

Main read a single page: `Limit` 2000 grades and 500 sections, with no pagination (verified on `origin/main`). Its pass rate and at-risk counts were partial on large schools.

### Risk and rollback

- **Risk: low.** It is read-only, and nothing is stored.
- **Rollback:** redeploy.

## 4. New write routes, live at deploy and not behind a flag

### The routes

- sections `close` and `reopen` (a close ends every membership);
- `students/batch` and `…/move`;
- `admissions` and `re-enroll`;
- `import-mappings` PUT;
- `grades/assessments/:id` PATCH and DELETE;
- `grades/unfinalize/bulk`;
- DELETE `section-attendance/:date/:sectionId/:studentId`;
- `grade-level-rules/local-subject` PUT;
- `sibling-dismissals` POST, behind the existing FamilyGroups flag only.

### Why

They are additive capability that the tenant UI stubs are waiting for. Under the brief, additive routes need no flag.

### Risk and rollback

- **Risk: medium for close and reopen.** Ending every membership is a bulk change. It is audited, but **reopening does not restore the memberships**, contrary to an earlier version of this note (corrected 2026-11-22).
  - Reopen only sets the classroom back to open.
  - The students a close ended stay ended, and must be enrolled again, for example through `students/batch`.
  - The close's audit rows list who was ended.
- **Risk: low for the rest.** Each route is guarded (JwtAuthGuard + PermissionGuard, the authz lint passes) and audited.
- **Rollback:**
  - Redeploy `shared-infra-stack` from the previous tip to remove the routes from API-B.
  - Rows already written stay, with their audit rows.
  - Sections closed in between can be reopened through the route before the rollback, but their students must be enrolled again.

## 5. Additive response fields

### The fields

- **Student:** guardian roles, `fatherName`/`motherName`, residency, `transportRouteId`, and `isEmergencyContact` derived from primary.
- **Section:** `status: 'open'`, staff and meetings.
- **Course:** `requirement` and `archived: false`.
- **Generic import:** a superset of `{imported, skipped, errors, duplicates}`.

These are mirrored in shared-types 0.106.0.

### Why

These are contract fields the UI needs. Existing fields are unchanged.

### Risk and rollback

- **Risk: low.** A strict client schema that rejects unknown keys would break, but the tenant UI does not use one.
- **Rollback:** redeploy.

## 6. Identity single-holder lock rows

### What changes

- The identity service writes `claimSingleHolder` lock rows (`SCHOOL#<sid>#HOLDER#…`) for:
  - the current academic year;
  - the default bell schedule;
  - the default calendar.
- These are new identity-table rows, created on the next switch of each default.

### Why

Two concurrent "make current" or "make default" requests could leave two holders. The lock row makes the switch atomic.

### Risk and rollback

- **Risk: low.** Every existing `SCHOOL#` prefix read filters on `entityType`, so the lock rows do not appear in lists.
- **Rollback:** redeploy. The lock rows stay, and the old code ignores them.

## 7. Nightly reconcile Lambda

### What changes

- The new `edforge-academics-basic-reconcile` Lambda runs on an EventBridge Scheduler at `cron(45 1 * * ? *)`, Asia/Kathmandu, from deploy.
- It is read-only:
  - DynamoDB `Query` on the academics table;
  - `GetItem` on identity;
  - `cognito-idp:ListGroups`;
  - `cloudwatch:GetMetricData`.
- It emits metrics. An alarm is created only with `CDK_PARAM_ACAD_RECONCILE_ALARM`.

### Why

It detects drift (section counters, mismatched grades, duplicates) that the 10.B03 repairs fix on request.

### Risk and rollback

- **Risk: low.** It writes no tenant data. Its cost is one nightly scan per tenant.
- **Rollback:** disable the schedule, or redeploy without it.
