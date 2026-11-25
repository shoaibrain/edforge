# Wave 1 alignment close-out: program plan

**Owner:** the EdForge owner.
**Prepared:** 2026-11-25, from four read-only audits of production code and both issue trackers.
**Evidence for every row:** [LEDGER.md](LEDGER.md).

## 1. Where we are (verified)

| Area | State | How it was verified |
|---|---|---|
| Backend production | Backend `main` is at `9a16e0f7`, the Wave 1 merge (#1523), and production runs it. Nothing has merged or deployed since 2026-11-22. | Runtime diff against the deployed commit `e7422eb2` is one test file; no deploy logs after 2026-11-22 |
| Frontend production | Frontend `main` `018cae32` (#646) is live on edforge.app. | Latest production Vercel build, created 4 s after the merge. Exact SHA not readable from the CLI. |
| Academics Wave 1 flags | Every `acad*` flag is **off**, both globally and per tenant | Per #1279; not re-read from SSM in this audit |
| Platform Core | Live since 2026-11-20 | #926 sign-off |
| Finance readiness | Sprints 0–6, 8, 9 and agreements are live. Sprint 7 (refund approvals) is **parked**. | Merged deploy PRs; files on `main` |
| Frontend alignment | Catch-up P0 and the backend-sync release (#645), five walk-fix rounds and Round 2 (year-end, settings editors, per-school roles) are merged and live. About 72–80% of user-facing operations have a screen, and none uses a wrong method or route. | FE #615 status reviews; audit of `main` |
| Backend asks from the frontend | 42 asks on #1536 (B37 withdrawn), plus #1535 | Each checked against code (LEDGER §3) |
| Tracking | 213 open backend issues: about half are shipped but still open. 61 open frontend issues: 36 are done or superseded. | LEDGER §1 and §2 |
| Deploy evidence | `docs/deploys/INDEX.md` stops at Platform Core (2026-11-20). These deploys have no entry: the finance readiness sprints, agreements, the counter discount, the 2026-11-21 async-jobs and analytics recoveries, and the four Wave 1 deploys of 2026-11-22. | `INDEX.md` on `main` |

## 2. Production risks found by the audit (act on these regardless of phase)

| # | Risk | Where | Owner of the fix | Phase |
|---|---|---|---|---|
| R1 | An access-scoping gap in classroom reads (reported privately) | backend academics | Backend | B, first ticket |
| R2 | A rename returns **500**: academic year, term, department, room capacity, a user's language preference. DynamoDB reserved words `name`, `language` and `capacity` are not aliased. | identity: `academic-years.service.ts:363,890`, `schools.service.ts:1911`, `location.service.ts:163`, `users.service.ts:858` | Backend | B |
| R3 | The parent **Schedule** page shows hard-coded demo content, including a real school's name, to every parent in every tenant. Parents also see their balance in "$" instead of NPR, and the due date a day early. | frontend `ParentSchedulePage.tsx:136,159`, `PortalPickupInfo.tsx:33,37`, `ParentOverviewPage.tsx:223` | Frontend | **Hotfix now**, the one exception to "backend first" |
| R4 | A parent or student can open staff pages by URL. There's no role guard on `/academics/*` or `/people/*`; the server still enforces data scope. | frontend `apps/shell/src/router.tsx:716-725,754-763` | Frontend | Hotfix now |
| R5 | Ending a staff assignment returns **500** (#1527) | identity `dynamodb-client.service.ts:541` | Backend | B |
| R6 | A grade can name a classroom that doesn't exist, and that gets around the closed-classroom and finalized-term locks (#1532) | academics `grades.service.ts:148` | Backend | B (gate for the S3/S4 flags) |
| R7 | Enrollment history returns other schools' rows, and skips the scope check when `schoolId` is omitted (#767) | academics `enrollment.controller.ts:155` | Backend | B |
| R8 | **Pilot money:** two pilot families carry phantom debt (#507). The pilot agreements repair FIN-AG.4 hasn't been run, so the pilot generates no invoices for the covered students (#893). | ops scripts in #900 | Owner (ops) | D |
| R9 | No alarm for jobs stuck in `queued` or for disabled SQS triggers. Last time this went unnoticed for 6 weeks. | #1522 | Backend | After Wave 1, per your sequencing |
| R10 | The sign-in changes #476 and #646 merged without a production walk | frontend | Frontend | E (smoke now) |

## 3. Definition of done for "Wave 1 alignment"

1. Every **Phase B** ticket is merged to `main`, deployed through the ladder, and verified by the frontend team on the test school. Evidence goes on #1536 with the ask number.
2. The Academics flags are on for the test tenant and walked by the frontend. They're then flipped in production one sprint at a time with your go: S1 → S10, S9 parked, and the hold flags respected.
3. Frontend round 3 (Phase E) is merged and walked in production, including the remaining write flows and the role walks.
4. Every open issue in both repos has a disposition. Shipped work is closed with evidence, and the backlog and Wave 2 are labelled.
5. `docs/deploys/INDEX.md` covers every November deploy.
6. Then: a Wave 2 kickoff, and the move to Notion or Linear.

## 4. Phases

### Phase A. Tracking hygiene (no production change; needs your go)

| Step | What | Count |
|---|---|---|
| A1 | Close backend issues verified shipped, each with an evidence comment (PR, commit, file:line on `main`) | 105 done + 2 superseded + 1 duplicate |
| A2 | Close frontend issues verified done or superseded, each with an evidence comment | 25 done + 10 superseded + 1 duplicate |
| A3 | Close the epics whose children are all closed: E2 #559; ACAD-S0–S8 and S10 (#1268–#1276, #1278, after their request issues close); and #556, #560, #562, #563, #565, #566 after A1 | about 15 |
| A4 | Label what stays open: `backlog`, `wave-2`, `parked`, `ops-owner`, `decision` | about 80 |
| A5 | PRs: merge **#1534** (the frontend handoff docs the team used); close **FE #610** and **FE #639** as superseded, with pointers; keep **FE #573** (design reference); keep the **Sprint 7** drafts parked. **#895** has the pilot agreements runbook FIN-AG.4 needs: rebase and merge it before running that repair. **#905** waits on FIN-AG.4. | — |
| A6 | Backfill `docs/deploys/INDEX.md` with sanitised entries for every deploy listed in §1 | about 10 entries |
| A7 | One tracker issue, "Wave 1 alignment close-out", that links this plan and replaces the scattered lists | 1 |

### Phase B. Backend close-out sprint W1C (one sprint branch, one deploy)

**Delivery:**
- Ticket branches go into a `w1c` sprint branch off `origin/main`, then one PR.
- The gates: typecheck, lint, jest, DynamoDB Local integration, `lint:routes` / `openapi:check` / `lint:authz`, then `cdk diff`.
- **One deploy:** `tenant-template-stack-basic` via `scripts/deploy.sh --exclusively`, with your go.
- Smoke on the test tenant, then the frontend validates.
- Expected diff: function code only. No IAM, table or route changes, except where a row says **SIS**.

**W1C-1: correctness and access**

| Ticket | Ask | Change | Size | Notes |
|---|---|---|---|---|
| 1 | R1 | Scope the classroom roster and classwork reads to the caller | S–M | Private ticket. Details aren't posted publicly. |
| 2 | #1527 | Identity transactions use the tenant client (`withTenantGuard`) | S | The ABAC policy already lists the actions; confirm the deployed policy in `cdk diff` |
| 3 | #1532 | `grades/record`: the classroom must exist, belong to the course, and have the student enrolled. Unflagged. | M | The gate for #1476 and the S3/S4 lock flags |
| 4 | R2 / B42 | Alias the reserved words `name` (year, term, department), `language` (preferences) and `capacity` (room) | S | One DynamoDB Local case per field |
| 5 | B34 | A new `calendar:view` permission for every role, used by the five calendar reads. Option (b); not `scheduling:view`, which would also open every classroom. | S–M | Role defaults + registry |
| 6 | #1476 | `grades:create` for Teacher and VicePrincipal | S | Only after ticket 3 |
| 7 | #767 | Enrollment history: `schoolId` required, scope enforced | S | |
| 8 | B39 | Match years by `yearId` in student-school associations | S | |
| 9 | B40 | A role's end date can be cleared with `null` | S | shared-types change |
| 10 | B24 | Enable keeps an account `invited` until its first sign-in, plus a dry-run repair for rows already flipped | S+S | The repair is an ops run with your go |
| 11 | B25 | Staff "today" and scheduled changes use the school's timezone | S–M | Shared `localIsoDate` |
| 12 | B35 | Report `activatedAt` as the password-set date | S | |
| 13 | B38 | Hide inactive grading periods unless `includeInactive=true` (option a) | S | A real delete waits for the backlog |
| 14 | B7 | The error filter falls back to `errorCode` for `code` | S | |
| 15 | B9 | One `csvCell` formula guard for the finance and enrollment exports | S | |

**What B36, the teacher's day, needs:** no code. Turn on the per-tenant `acadSectionStaffWrite` flag in Phase C, and ship #1476 after #1532. Don't give Teacher `scheduling:create`: in identity it also gates years, terms, bell schedules and rooms.

**W1C-2: the numbers the UI still counts in the browser.** This can be a second deploy, or wait until after the flag walk.

| Ticket | Ask | Change | Size | Deploy |
|---|---|---|---|---|
| 1 | B22 | Staff summary `byRole` and `byDepartment` | S | TTB |
| 2 | B23 | `GET /users/summary`, counts per account status (after B24) | S–M | TTB + **SIS** |
| 3 | B12 | Finance `cashToday` (via the payments summary), then `byMonth` in BS, net of refunds | S + M | TTB |
| 4 | B1 | Data check on the 5 duplicate admission fees, then make enrollment-triggered invoices run the one-time and annual fee guards | M | TTB, with your decision first |
| 5 | B41 | Year-end: the top grade suggests Graduate; dry runs for the promotion commit and close-year; attendance "no data" is `null`, and classroom marks count | M–L | TTB, contract change |
| 6 | B26 | List and cancel a scheduled staff change | S–M | TTB + **SIS** |
| 7 | B11 | Families list `?include=members` | S–M | TTB |

**Everything else** (B2–B6, B8, B10, B13–B21, B27–B33, #1528, #1530, #1533, #1522) is in LEDGER §3 as backlog or decision, ready to schedule after Wave 1.

### Phase C. Flags: test tenant first, then production

1. **Test-tenant flags.** With your go, set `<flag>@tenant:<test tenant>` to `on` for S1–S8, plus `acadSectionStaffWrite`. Respect the holds:
   - `acadExitReasonCatalog` stays at `warn` and `acadTestRecords` stays off until analytics-stack deploys.
   - S9 messaging stays off.
   - The lock flags (`acadSectionClosedLock`, `acadTermCourseLock`) wait for W1C #1532.
2. **Frontend gaps to close before each flip:**
   - S1: `UNKNOWN_FIELDS` handling.
   - S2: the grade-band overlap confirm-and-resend.
   - S6: single edit of a shared contact.
   - The `internal` allowlist PRs in `packages/config/src/acad-flags.ts`.
3. **Flag walk:** the frontend walks #667–#671, the flagged screens, on the test school.
4. **Production flips:** S1 → S10, one at a time, each with your go and a short QA. A soak of at least one pilot school day between them. `acadCourseArchive` is the one flip that can't be undone.

### Phase D. Your steps and decisions

**Switches and publishes**
- Publish `@aibrains/shared-types` 0.106.0, then `@aibrains/pdf-renderer` 0.13.0. The frontend then deletes its local `types/wave1.ts`.
- Turn on `inviteOnlyAccounts`. The frontend has no temporary-password field left.
- Deploy `analytics-stack`. That closes #1297 and lifts the two flag holds.

**Pilot finance operations** (#900; run order: internal-dev first, dry run, then apply)
1. Rebase and merge **#895**.
2. The FIN-AG.4 agreements repair.
3. The #507 phantom-debt remediation.
4. The FIN-6.5 and receipt-number backfills.
5. Then wire #905.

**Decisions.** LEDGER §4 lists them all. The ones that unblock W1C:
- B34: option (b) is recommended.
- B38: (a) now.
- B1: does "one-time" mean once per student?
- Exams for teachers.

**At epic closure:** remove the temporary deployer grants.

### Phase E. Back to the frontend (round 3)

- **Now (hotfixes):**
  - R3: parent Schedule demo content, NPR formatting, due date.
  - R4: route guards.
  - Smoke the sign-in changes #476 and #646.
- **After W1C deploys:**
  - The teacher controls: show them from the classroom's staff membership, and always send `sectionId` and `courseId`.
  - B38 and B41 UI.
  - The B22, B23 and B12 wiring, replacing browser counts.
  - Show the new #767 and #1530 refusals.
- **Frontend-only items** (from FE #615 and its sub-issues, listed in LEDGER §2):
  - #579 rounding;
  - #473 Nepali refusal text;
  - #437 types;
  - #625 grade-band confirm;
  - #616 idempotent staff create;
  - #621 one guardian per person;
  - #632 the Home finance card;
  - #634 raw dates and Nepali digits;
  - #627 report card from the profile;
  - the dead getting-started link.
- **Production validation still to run:**
  - writes never run in production: credit-note cancel, re-enroll, assessment edit, clear a mark, unfinalize, drafts and repeats cancel, import dry run, student Give login, staff schedule and archive, MFA enrol and turn-off, course make inactive;
  - a real promotion and close-year on a throwaway test year;
  - the Student role walk, and the Accountant and Teacher re-walks after W1C.

## 5. Order and dependencies

```
A (tracking)          ─────────────► any time, with your go
E-hotfix (R3, R4)     ─────────────► now (frontend only)
B  W1C-1 ── deploy ── FE validates ──┐
D  publish 0.106.0, analytics-stack ─┤
C  test-tenant flags ── flag walk ───┼─► C prod flips S1…S10 ──► Wave 1 alignment done
B  W1C-2 (optional before flips) ────┤
E  round 3 + validation ─────────────┘
```

Backend implementation goes to the backend agent through a written handoff on GitHub. I coordinate, review, check readiness and deploy with your go.
