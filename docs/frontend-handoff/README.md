# Frontend handoff: what the backend now offers (2026-11-22)

**Who it is for:** the frontend team and agents.

**Why now:** the backend is **frozen for 1–2 days**, from 2026-11-22: no deploys, no flag flips and no new backend tickets. The goal is to bring the frontend up to date with everything delivered by:
- the **Platform Core** epic (identity, people, access; #926), live since 2026-11-20;
- **Academics Core Wave 1** (#1523), merged and deployed on 2026-11-22 with **every flag off**;
- the recent **Finance** work, including the counter discount at payment (#1520).

**Sources:** backend `main` at `9a16e0f7`, which matches production. Frontend `main` at `8196d7b5`.

| File | What it covers |
|---|---|
| [01-platform-core.md](01-platform-core.md) | Accounts and invitations, roles and RBAC, staff, students, guardians, families, sessions, audit |
| [02-academics-wave-1.md](02-academics-wave-1.md) | The flag register, every feature area, **contract changes that apply with flags off**, and Wave 2 deferrals |
| [03-finance.md](03-finance.md) | Counter discount, search, preview, async jobs, agreements, adjustments, statements |
| [04-frontend-coverage.md](04-frontend-coverage.md) | Screens that exist, stubs that can now be wired, backend routes with no caller, broken calls, the shared-types pin |

Every endpoint in the files cites its controller (`path:line`). The route source of truth is `server/lib/tenant-api-prod.json`.

---

## What is on, what is waiting

| Area | State in production | What the frontend does now |
|---|---|---|
| Platform Core | **On.** Flags `studentLoginExplicit`, `ownFamilyView`, `historicalStudentView`, `guardianAccessLifecycle` and `versionCheck` are on; `inviteOnlyAccounts` is off. | Build the screens: almost none exist yet (only 0.F01 shipped). |
| Academics Wave 1 | **Deployed, flags off.** They flip S1→S10 after the freeze, test tenant first; S9 (messaging) stays off. | Handle the flags-off changes (02 §3) now. Then prepare each screen for its flag **before** it flips (02 §1). |
| Finance | **On:** counter discounts, charge adjustments and agreements. Sprint 7 (refund approvals) is **parked**. | Finish the counter discount (FE #585); wire the routes that have no caller. |

---

## Contract every screen must follow

1. **Error envelope:**
   ```
   { statusCode, errorCode, code?, message, errors?, details, …payload, timestamp, requestId, path }
   ```
   - **Branch on `code`**, never on `errorCode` (which is generic) and never on `message`.
   - The domain payload sits at the top level: `params`, `meta`, `reason`, `allowed`, `fields`, `use`.
   - Some 403s and 409s carry no `code`. Fall back to the status.
   - Test against this wire shape, not against service-level exceptions.
2. **Lists:**
   - Most lists are `{items, lastEvaluatedKey?, hasMore, total?, partial?}`.
   - `partial: true` means the server's read budget ran out. Keep paging.
   - The exceptions:

     | List | Shape |
     |---|---|
     | sessions | `{sessions, total}` |
     | login history | `{entries, total, hasMore, nextCursor}` |
     | invitations | `{items}`, unpaged |
     | school users | `{schoolId, users, lastEvaluatedKey, hasMore}` |
     | section gradebook, without `limit` or `cursor` | a bare array |
3. **Cursors are opaque** (`c1.…`, bound to the tenant).
   - Send `lastEvaluatedKey` back as `?cursor=` exactly as received. Never parse or build one.
   - A bad cursor returns 400 `INVALID_CURSOR`.
4. **Concurrent edits** of users, roles, staff and students return **409 `VERSION_CONFLICT`**. Academics also returns `STUDENT_CHANGED` and `ENROLLMENT_CHANGED`.
   - Reload, then let the user retry.
   - The client sends no version field, except `expectedVersion` on the local-subject PUT.
5. **Sessions:**
   - After sign-in, the shell calls `POST /users/{me}/security/sessions`. It already does, in `apps/shell/src/hooks/useSessionLifecycle.ts`; keep that. Without that row, revocation can't reach the token.
   - A revoked session gets **401 "Session has been revoked"**, with no code, from every service. Sign out on it.
6. **Scope:** a parent or student whose scope can't be read gets **503 `SCOPE_UNAVAILABLE`**. Show an error, never "no children" or an empty list.
7. **Role context:** academics requests may send `X-Role-Context: Staff|Parent|Student`.
   - An invalid value returns 400 `INVALID_ROLE_CONTEXT`.
   - A role the user doesn't hold returns 403 `ROLE_CONTEXT_NOT_HELD`.
8. **Idempotency:**
   - Finance idempotent routes need an `Idempotency-Key` header.
   - User creation takes `Idempotency-Key` (16–64 characters).
   - Counter discounts need an `idempotencyKey` in the body.
   - Keep one key per user action across retries.
9. **Permissions:**
   - Read them from `GET /users/me/permissions` → `schools[]`. `schoolPermissions` is deprecated.
   - `GET /roles/defaults` gives the default matrix.
10. **Types:** bump `@aibrains/shared-types` from `^0.97.0` to **`^0.105.1`** everywhere (04 §4e).
    - On 0.x, a caret does not cross minors.
    - Academics Wave 1 types need `^0.106.0`, which the owner publishes when the frontend is ready.

---

## Ranked feature-surfacing backlog

Order: correctness first, then what is live but invisible, then preparation for the next flag flips. Each row is one page or one PR.

### P0: fix what is wrong today

| # | Work | Reference |
|---|---|---|
| 1 | Bump shared-types to `^0.105.1` across every app and package. Typecheck, test and build. | 04 §4e |
| 2 | Fix calls to removed or mismatched routes. | 01 G, 04 §4d |
| 3 | Error handling across every API client. | Contract 1–6 above |
| 4 | Academics changes that apply with flags off. | 02 §3 |
| 5 | Finish the counter discount. | FE #585 (brief on the PR), 03 §1 |
| 6 | Show the staff-assignment "end" failure clearly. It returns 500 until #1527 lands after the freeze. | 01 C |

**#2, the calls to fix:**
- Employment status: use `PATCH` and handle its union response.
- Global-role change: send `{globalRole}`.
- Change-password and MFA: move them to Amplify.
- `PUT /tenants/:id`: use `PATCH`.
- Bulk-send jobs: hide `BulkSendInvoiceReminderDrawer`, and poll `GET /finance/jobs/:id`.

**#3, error handling:**
- Branch on `code`.
- `VERSION_CONFLICT`: reload.
- 401 revoked: sign out.
- 503 `SCOPE_UNAVAILABLE`: show an error.
- Pass cursors through unchanged.

**#4, flags-off changes in academics:**
- **Rosters:** a roster add needs a school enrollment for the year (`STUDENT_NOT_ENROLLED_FOR_YEAR`), and can return 409 `ENROLLMENT_CHANGED`.
- **Exits** shrink rosters.
- **Courses:** never send `archived`.
- **Grading policies:** handle the default-policy refusals.
- **Single holder:** handle 409 `SINGLE_HOLDER_CONTENDED` on set-current year, set-default bell schedule and default calendar (retry).
- **Reports:** the monthly report path is `/academics/attendance/monthly-report`.

### P1: Platform Core is live, but has almost no UI

| # | Page | What it shows | Reference |
|---|---|---|---|
| 7 | **Users & Access** | Account status filter and badge; resend or re-issue an invite; invitation history; global-role change with its session-revocation note; last-admin and self-change refusals | 01 A |
| 8 | **Staff directory and detail** | The directory projection; `accessStatus`; KPIs from `/staff/summary`; "Give login"; lifecycle (dry-run preview → apply or schedule, the allowed next statuses, rehire); archive instead of delete; locked fields with `use` hints | 01 C |
| 9 | **Staff create forms** | Drop the temporary-password field. That unblocks `inviteOnlyAccounts`. | 01 A |
| 10 | **Student detail** | "Create student login" and `hasLogin`; the historical view for a former school; the restricted-guardian display | 01 D |
| 11 | **Guardians** | `linkStatus` badges with failure reasons; repair-link or resend (then re-fetch); the school guardian directory with search and link-status filter | 01 E |
| 12 | **Roles** | Per-school roles (assign, change, end with a reason); delegation refusals by `reason`; a default-matrix view from `/roles/defaults` | 01 B |
| 13 | **Security** | My sessions and revoke; admin revoke-all for a user; login history | 01 G |
| 14 | **Audit** | The people audit (`/audit/people`) and one person's access timeline | 01 H |
| 15 | **Parent portal** | Own-family view (`/academics/students/{id}/family`) | 01 F |

### P2: get Academics Wave 1 screens ready, in flip order

Each flag flips only after its screen handles the new behaviour. 02 §1 lists what each flag needs.

| # | Sprint | Work |
|---|---|---|
| 16 | S1 | Academic writes send only schema fields, and show `UNKNOWN_FIELDS` `meta.fields`. Hide write controls outside the user's classroom scope (`SECTION_OUT_OF_SCOPE`). |
| 17 | S2 | Course form: live `POST /courses/validate` and code availability. Grade-band overlap confirm step (`/grade-levels` only). Course archive / unarchive UI and the archived filter, built before the flag. |
| 18 | S3 | Classroom form: live `/sections/check`, `/availability`, `/identifier-availability`, the new `meetings` / `staff` shape, `impact`. Enroll picker from `eligible-students` with per-row reasons. Closed classrooms read-only. **Keep the Close button hidden until `acadSectionClosedLock` is on and #1532 is fixed.** |
| 19 | S4 | Gradebook: lock columns after finalize, "Unfinalize". Classroom-staff write controls. A warning that letters will be re-derived on a policy save. |
| 20 | S5 | Roll numbers. Exit type from the catalog (the flag is held at warn). Student merge with a dry-run preview. Transfer certificate and documents (S8). |
| 21 | S6 | Import outcomes (`fix`, `repeated_in_file`, `returning_student`, `ambiguous_match`). |
| 22 | S7 | `keepsDailyRegister` toggle on classrooms. Exam scoring limited to enrollments from the exam's school and year. |
| 23 | S8 | Standards (frameworks, alignment), with courses moving to `learningStandardIds`. Classwork scheduling and attachments. |
| 24 | — | Wire the stubs whose backend now exists: roster PDF, move student, delete section attendance, re-enroll, admissions, import dry run, learning standards, grade-level rules. **Not messaging:** S9 is parked. |

### P3: finance routes with no screen

| # | Work |
|---|---|
| 25 | Credit notes |
| 26 | Discount rules |
| 27 | Bulk-cancel drafts, payment reconcile, fee-structure overrides, the per-student agreement list |
| 28 | Keep the stubs that still have no backend, such as day close and the monthly report (03, 04 §4b) |

Refund approvals stay parked until Finance Sprint 7 resumes.

---

## Working rules for the frontend agent

- **Acknowledge** this handoff on the PR that delivers it before starting. One page or one PR at a time, in the order above unless the owner reorders it.
- **Start at the URL.** Trace router → page → tab → component before editing (`CLAUDE.md`, "Route → component").
- **Backend changes:** the frontend does not change backend code. Where an endpoint is missing, keep or add a `backendPending` stub that logs the request and shows the waiting-on-backend toast. Then list the gap on the PR.
- **Archetype terms:** none in generic UI (e.g. "Export", not "IEMIS export"). The platform picks the format by archetype.
- **Mobile responsiveness** is its own sprint. Judge on contrast, feel and concise domain copy.
- **Gates per PR:**
  - typecheck;
  - eslint with 0 errors;
  - vitest;
  - en and ne i18n keys;
  - a check on the PR's Vercel preview, against the internal test tenant only.
- **Data hygiene:** no ids, emails or names in PR text or screenshots.
- **Merging:** the owner merges.
- **Reference designs:** FE #573 (the Wave 1 design handoff) stays open for this. Don't merge it.
- **Set aside:** FE #476 (crayon sign-in) for now.

## Backend queue after the freeze (for context)

1. **#1527:** identity transactions run on the wrong role; it causes the staff-assignment end 500.
2. **#1533:** QA script fixes.
3. **#1528:** course rename not copied to classrooms.
4. **#1530:** a transfer skips the date-in-session check.
5. **#1532:** a grade accepts a classroom that doesn't exist. It is needed before the S3 and S4 lock flags.
6. Then the Wave 1 soak and the S1→S10 flips, test tenant first.
