# Core IAM, People & Relationships — Test Matrix

**Status:** test catalogue for the [Readiness Plan](EDFORGE_CORE_PRODUCTION_READINESS_PLAN.md). Nothing here has been executed against a deployed environment. Expected results describe **intended behaviour after remediation**; the "Today (`main`)" column records what the code does now, from the [audit](EDFORGE_IAM_PEOPLE_AUDIT.md).

## 1. Layers and conventions

| Code | Layer | Where | Gate |
|---|---|---|---|
| S | Static | authz-coverage, route-drift, contract (FE payload ⇄ shared-types Zod ⇄ API-B methods) | CI (when Actions run), always locally |
| U | Unit | jest (identity/academics/finance), vitest (FE) with MSW | CI |
| I | Integration | DynamoDB Local + fake Cognito, real services in-process | CI |
| A | Runtime API (read-only) | non-prod, synthetic tokens; prod only read-only and owner-approved | human gate |
| G | Gated runtime (mutating) | non-prod synthetic tenant only; prod never without written owner approval | human gate + approval on PR |
| D | Data reconciliation (read-only) | per-tenant Query, Cognito `ListUsers` | scheduled |
| UI | Playwright | mocked layer by default; non-prod for gated smoke | CI / human gate |

Role column legend (role tables): **TA** TenantAdmin · **P** Principal · **VP** VicePrincipal · **T** Teacher · **AC** Accountant · **SF** Staff · **CO** Counselor · **N** Nurse · **PA** Parent · **ST** Student · **NR** no role at the school · **IR** inactive role · **ER** expired role · **OS** role at another school only. ✔ allowed · ✖ 403/404 · ◐ allowed only for own/linked records.

## 2. Synthetic fixtures (local and non-prod)

All identities synthetic (`@example.test`), tenant tag `internal-dev`, never pilot data.

| Fixture | Description |
|---|---|
| Tenant **T1** (schools **S1**, **S2**), tenant **T2** (school **S3**) | Cross-school and cross-tenant cases |
| **adminT1** | TenantAdmin of T1 |
| **prinS1**, **prinS1b** | two Principals at S1 (peer cases) |
| **vpS1**, **teachS1**, **acctS1**, **staffS1**, **nurseS1** | school roles at S1 |
| **teachParentS1** | Teacher at S1 and guardian of **kidA** (S1) |
| **parentP** | guardian of **kidA** (S1) and **kidB** (S1, surname sorting late) and **kidC** (S2) |
| **parentQ** | second guardian of **kidA** |
| **parentUnlinked** | account with Parent role at S1, guardian copy without `userId` (reproduces GP-01) |
| **kidPending** | student `status:'pending'` (never enrolled) with linked guardian |
| **kidTransferred** | student transferred S1 → S2 |
| **staffNoLogin** | STAFF without `userId` |
| **staffInvited** | user created, never signed in |
| **staffTerminatedAdmin** | TenantAdmin staff, terminated |
| **staffTerminatedParent** | Teacher terminated, also guardian at S1 |
| **userT2Same** | T2 user whose email equals a T1 onboarding email (SEC-04) |
| Large school **S1-big** | > 1 MB of student items (truncation, GP-04) |

## 3. Authorization role tables (S + U + A)

### 3.1 Identity

| Route | TA | P | VP | T | AC | SF | CO | N | PA | ST | NR/IR/ER | Today (`main`) | Finding |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `POST /roles/backfill-from-staff` | ✔ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | **everyone ✔** | SEC-01 |
| `GET /users/:id/roles[/:schoolId]` (other user) | ✔ | ✔ own school | ✔ own school | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | everyone ✔ | SEC-07 |
| `POST /users/:id/roles` Teacher at S1 | ✔ | ✔ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | IR/ER ✖ | IR/ER Principal ✔ | SEC-03 |
| `PATCH /users/<self>/roles/S1 {isActive:true}` | ✔ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | IR Principal ✔ | SEC-03 |
| `PATCH /users/<peerPrincipal>/roles/S1 {isActive:false}` | ✔ | ✖ | ✖ | … | | | | | | | | P ✔ | SEC-03 |
| `PATCH …/roles/S1 {permissionOverrides:[*:manage]}` | ✔ | ✖ (or ⊆ own, POL-11) | ✖ | | | | | | | | | P ✔ | SEC-03 |
| `GET /schools/S1/users` | ✔ | ✔ | ✔ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | IR ✖ | IR P/VP ✔ | SEC-09 |
| `GET /reporting/snapshots[/:id[/download]]` | ✔ | per decision | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | everyone ✔ | SEC-08 |
| `GET /staff`, `GET /staff/:id` (other school's staff) | ✔ | POL-03 | POL-03 | POL-03 | POL-03 | POL-03 | POL-03 | POL-03 | ✖ | ✖ | ✖ | any staff role ✔ | SEC-13 |
| `POST /users`, `/staff`, `/staff/with-user` | ✔ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | as expected | — |
| `POST /users/parent-accounts` | ✔ | POL-08 | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | TA only | GP-05 |
| `PATCH /users/:id/global-role {globalRole}` | ✔ (not self, not last admin) | ✖ | … | | | | | | | | | backend ✔; FE sends wrong body | LC-11 |
| `PATCH /users/:id {status:'inactive'}` on last admin | ✖ | — | | | | | | | | | | ✔ (no protection) | LC-12 |

### 3.2 Academics

| Route | TA | P/VP (S1) | P (S2) | T (S1, not kid's section) | T (kid's section) | AC/SF/N (S1) | PA linked | PA unlinked | ST self | ST other | Today | Finding |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `GET /academics/schools/S1/families` | ✔ | ✔ | ✖ | ✖ | ✖ | ✔ (POL-04) | ✖ | ✖ | ✖ | ✖ | all with `students:view` ✔ | SEC-05 |
| `GET /academics/students/:id/family` | ✔ | ✔ | ✖ | ✖ | POL-04 | ✔ | ◐ POL-04 | ✖ | POL-04 | ✖ | any ✔ | SEC-05 |
| `GET /academics/students/:id/sections` | ✔ | ✔ | ✖ | ✖ | ✔ | ✔ | ◐ | ✖ | ◐ | ✖ | any ✔ | SEC-06 |
| `GET /academics/students/:id/timeline` (incl. T2 student id) | ✔ (T1 only) | ✔ | ✖ | ✖ | ✔ | ✔ | ◐ | ✖ | ◐ | ✖ | any, cross-tenant ✔ | SEC-06/XM-03 |
| `GET …/S1/years/Y/enrollments/export` | ✔ | ✔ | ✖ | ✖ | ✖ | ✔ | ✖ | ✖ | ✖ | ✖ | PA/ST ✔ | XM-03 |
| `GET /academics/students/check-duplicate` | ✔ ids only | ✔ ids only | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | full DTO to any | XM-03 |
| `GET /students/:id/grades|attendance|enrollments` (kid at S2) with `?schoolId=S1` | ✔ | ✖ (POL-05 if past enrollment) | — | ✖ | — | ✖ | — | — | — | — | P at S1 ✔ | XM-02 |
| `PATCH /academics/students/:id?schoolId=S1` (kid at S2) | ✔ | ✖ | — | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ | P at S1 ✔ | XM-01 |
| `POST /academics/students?schoolId=S1` body `schoolId:S2` | 400 | 400 | | | | | | | | | writes S2 | XM-01 |
| `POST /academics/students/:id/link-guardian` (S2 kid, from S1) | ✔ | ✖ | | | | | | | | | P at S1 ✔ | XM-01 |
| `GET /academics/students?schoolId=S1` (parent portal) | all | school | ✖ | section | section | school | linked kids (all pages) | `[]` + guidance | self | — | first page only; error→`[]` | GP-04 |
| `GET /academics/dashboard/overview` | ✔ | ✔ | ✖ | scoped | scoped | ✔ | ✖ | ✖ | ✖ | ✖ | unguarded, shared cache | XM-03 |

### 3.3 Internal and lifecycle

| Case | Expected | Today | Finding |
|---|---|---|---|
| `POST /internal/webhooks/student-withdrawn` with derived key + Parent JWT | 403 / route absent | accepted as TenantAdmin | SEC-15 |
| Same, unknown studentId | no cancellation, 404 | cancels drafts | SEC-15 |
| Provisioner event, email of a T2 user | `provisionFailure`, no group change | success + group add | SEC-04 |
| Deprovision T1 group containing a T2 user | T2 user remains | deleted | SEC-04 |

## 4. Lifecycle and relationship scenarios (U + I, then G in non-prod)

Each row: setup → action → expected API → expected DB → expected UI. "Today" summarises current behaviour.

| # | Scenario | Action | Expected API | Expected DB state | Expected UI | Today |
|---|---|---|---|---|---|---|
| L1 | Staff without platform access | view profile | 200, `accessStatus:'none'` | STAFF `userId` absent | Access panel "No login" + Grant login | "No Account"; no grant action (LC-08) |
| L2 | Staff invited, not activated | view; resend | 200 `invited`; resend 202 | `INVITE#` row added; Cognito RESEND | "Invited · sent <date>"; Resend | "Pending/Invited" forever; no resend (LC-09/10) |
| L3 | Invite expired (>7 d) | resend | 202, new temp password | Cognito user reset; `INVITE#` row | "Invite expired" → Resend | user stuck (LC-09) |
| L4 | Invitation delivery failure (SES bounce, if events enabled) | — | `accessStatus:'invited'`, `lastInvite.delivery:'bounced'` | `INVITE#` delivery field | warning with address check | invisible (LC-09) |
| L5 | Activated account without intended school membership | sign in | `/users/me` assignments `{}` | no ROLE rows | home explains "no school access yet" | generic empty shell |
| L6 | Existing account granted second school | `POST /users/:id/roles` S2 | 201 | second ROLE row; audit row | both schools in switcher | works (audit missing — DATA-01) |
| L7 | Duplicate invitation | `POST /users` same email twice (Idempotency-Key same) | first 201, second same 201 | one Cognito user, one USER | one row | second 409 |
| L8 | Partial create (DDB put fails after Cognito) | retry | 201 completes (adopt) | USER row created, group set | user listed | 409 forever (LC-09) |
| L9 | Terminate staff (no other roles) | `PATCH …/employment-status {terminated}` | 200 | assignments ended; staff grants removed; Cognito per POL-02; sessions revoked; history + audit | "Terminated · Login disabled" | UI call fails (LC-03); roles only via API; login active (LC-01) |
| L10 | Terminate staff who is also a guardian | same | 200 | staff grants removed, **guardian grant kept**; login stays enabled | "Terminated · Parent access retained" | Parent role removed (LC-05) |
| L11 | Terminated TenantAdmin | same | 200 | globalRole demoted per POL-02; global sign-out | — | full admin access retained (LC-01) |
| L12 | Rehire | `{active}` | 200 | status active, termination fields cleared; no grants until assignment | "Active · assign a school to restore access" | status stays inactive (LC-06) |
| L13 | Future-dated termination | effectiveDate +14 d | 202 scheduled | scheduled job; access unchanged until date | "Terminates on <date>" | revokes immediately (LC-01) |
| L14 | Assignment for terminated staff | `POST /staff/:id/assignments` | 409 `STAFF_NOT_ACTIVE` | none | error | reactivates access (LC-06) |
| L15 | Principal → Teacher at same school | assignment role edit | 200 | grant role changed; `STAFF.role` updated; audit | profile shows history | `STAFF.role` stale (LC-06) |
| L16 | Employee leaves S1, stays at S2 | end S1 assignment | 200 | S1 staff grant removed; S2 intact | S1 gone from switcher | works (`endAssignment`) |
| L17 | "Delete" staff with login | `DELETE /staff/:id` | per POL-07: 409 or archive+terminate | per policy | copy states effect | soft-terminate, roles kept (LC-02) |
| L18 | Edit modal role/status change | `PATCH /staff/:id {role|employmentStatus}` | 400 unsupported field | unchanged | role change via assignment UI | silently ignored / raw write (LC-04) |
| L19 | Staff wizard with login | `POST /staff/with-user` | 201 | STAFF has entered employee no., hire date, demographics; links both ways | profile shows entered data | data discarded (LC-07) |
| L20 | Teacher who is also a parent gets portal access | Grant portal access | 200 | ROLE row grants `[Teacher(staff), Parent(guardian)]` | both portals reachable | demoted to Parent (LC-05); portal unreachable by primary role (GP-06) |
| G1 | Guardian linked to two students | grant on kidA and kidB | 200 each | two link rows | parent portal lists both | works only if both on page 1 |
| G2 | Two guardians on one student | grant parentP, parentQ | 200 | two link rows | each sees kidA; co-guardian PII per POL-12 | works; PII policy undefined |
| G3 | Guardian with students in two schools | kidA (S1), kidC (S2) | 200 | grants at S1 and S2 | switcher lists both; each school shows its child | works per school |
| G4 | Guardian relationship revoked | remove parentQ from kidA | 200 | link row removed; guardian grant removed if no other child at S1; sessions unaffected | parentQ no longer sees kidA | account + role kept (LC-14) |
| G5 | Student with pending enrollment | parent portal | 200 lists kidPending | — | child shown with "Not yet enrolled" | listed (no filter); pages empty |
| G6 | Student transferred S1→S2 | transfer | 200 | guardian grant at S2; S1 per POL-05; family per policy | parent sees child at S2 | `[]` at S1, 403 at S2 (LC-13) |
| G7 | Student portal access | student signs in | 200 self | — | own data; family per POL-04 | works; no family UI |
| G8 | Unrelated guardian | parentQ requests kidB | 404 | — | not visible | ✔ for `/students/:id`; ✖ for families/sections/timeline (SEC-05/06) |
| G9 | Parent portal correct children | parentP at S1 | 200 [kidA, kidB] | — | both listed | kidB missing in S1-big (GP-04) |
| G10 | Parent portal incorrectly empty (GP-01 repro) | parentUnlinked | 200 `[]` | guardian copy lacks `userId`, `linkStatus:'failed'` | "No children linked — contact school"; Family tab shows "Link failed" | "No Children Found"; badge green |
| G11 | Principal registers student with portal intent | `POST /academics/students` | 201 | `linkStatus` pending→linked (POL-08 allow) or failed:NOT_AUTHORIZED | status visible | badge green, nothing provisioned (GP-02/05) |
| G12 | Lambda freeze during provisioning | create then idle | job completes from SQS | link written | linked | may be lost (GP-03) |
| G13 | Scope error | DynamoDB throttled | 503 | — | retryable error | `[]` (GP-04) |
| G14 | Student email at registration | create with email | 201, no account (POL-06) | no Cognito user | explicit "Create student login" | silent account + invite (GP-10) |
| M1 | Multi-role multi-school | user P at S1, PA at S2 | per-school decisions | — | role switcher | primary-role only (GP-06) |
| M2 | Token/permission change during active session | revoke role at S1 | next identity call ✖ within 30 s; others within POL-09 SLA | role inactive; caches invalidated | UI reflects on refresh | 5 min caches; TenantAdmin until token expiry (SEC-10) |
| M3 | Suspend user with active session | suspend | subsequent calls 401 within SLA | sessions revoked; Cognito disabled | "Suspended" | token valid ≤60 min (SEC-10) |
| M4 | Global role change from UI | promote/demote | 200 | Cognito + USER; sessions revoked | toast with readable label | 400 (LC-11) |
| X1 | Cross-tenant | T1 token, T2 student id on timeline | 404 | — | — | readable (XM-03) |

## 5. Read-only data reconciliation checks

Run per tenant: `Query` the tenant partition (never `Scan` the pooled table), fully paginated, `ConsistentRead` where offered; Cognito via `ListUsers` once per pool, indexed by `sub` and `custom:tenantId`, plus `ListUsersInGroup(<tid>)`. Output: sanitized CSV of ids + finding codes to `$EDFORGE_DEPLOY_LOG_DIR`; exit 0 clean / 2 findings / 1 error (same contract as existing `scripts/operations/*`). Production runs require owner approval and are read-only.

| ID | Check | Finding codes | Detects |
|---|---|---|---|
| R1 | Users without active role rows (split: staff whose role sync failed; portal users whose grant failed) | `USER_NO_ACTIVE_ROLE`, `STAFF_USER_NO_ROLE`, `PORTAL_USER_NO_ROLE` | DATA-02, GP-11 |
| R2 | Role rows without user/school; on closed school; phantom (no `entityType`/`role`); `roles[]` lacks `role`; active but expired | `ROLE_ORPHAN_USER`, `ROLE_ORPHAN_SCHOOL`, `ROLE_ON_CLOSED_SCHOOL`, `ROLE_PHANTOM`, `ROLE_STALE_SET`, `ROLE_EXPIRED_ACTIVE` | DATA-03, LC-05 |
| R3 | Inactive/suspended users with active roles or live sessions | `INACTIVE_USER_ACTIVE_ROLE`, `INACTIVE_USER_LIVE_SESSION` | SEC-10 |
| R4 | Cognito ↔ app users: no USER row; enabled/status mismatch; not in tenant group; in other tenant group; claim role ≠ USER.globalRole; email drift (extends `identity-claims-forensics.ts`) | `COGNITO_NO_APP_USER`, `ENABLED_MISMATCH`, `APP_USER_NO_COGNITO`, `IN_OTHER_TENANT_GROUP`, `ROLE_MISMATCH`, `EMAIL_DRIFT` | SEC-04, DATA-04/10 |
| R5 | Guardians: `hasPortalAccess && !userId`; dangling/disabled link; linked without Parent role at `primarySchoolId`; email drift; Parent role with no linked child (residual access); same for `portalUserId`/Student | `GUARDIAN_FLAG_NO_ACCOUNT`, `GUARDIAN_LINK_DANGLING`, `GUARDIAN_LINK_DISABLED`, `GUARDIAN_NO_PARENT_ROLE`, `GUARDIAN_EMAIL_DRIFT`, `PARENT_ROLE_NO_CHILD`, `STUDENT_PORTAL_*` | GP-01/02/07, LC-13/14 |
| R6 | Terminated/inactive staff with: active role; enabled login; TenantAdmin; live session. Also active staff with inactive user | `TERMINATED_STAFF_ACTIVE_ROLE`, `TERMINATED_STAFF_ENABLED_LOGIN`, `TERMINATED_STAFF_TENANT_ADMIN`, `ACTIVE_STAFF_INACTIVE_USER` | LC-01/02 |
| R7 | Staff↔user bridge: dangling `STAFF.userId`; `USER.staffId` mismatch; >1 STAFF per user | `STAFF_USER_DANGLING`, `BRIDGE_MISMATCH`, `MULTI_STAFF_PER_USER` | DATA-07 |
| R8 | Embedded vs first-class assignments; multiple primaries; primary not assigned; assignment without role; orphan school | `ASSIGN_EMBEDDED_ONLY`, `ASSIGN_ROW_ONLY`, `MULTI_PRIMARY`, `PRIMARY_NOT_ASSIGNED`, `ASSIGN_NO_ROLE`, `ASSIGN_ORPHAN_SCHOOL` | DATA-06 |
| R9 | Duplicate emails (users, staff); guardian split identity (same email, different `userId`s or mixed linked/unlinked across siblings); duplicate EMIS ids / probable duplicate students | `DUP_USER_EMAIL`, `DUP_STAFF_EMAIL`, `GUARDIAN_SPLIT_IDENTITY`, `DUP_EMIS_STUDENT_ID`, `PROBABLE_DUP_STUDENT` | DATA-13, GP-08 |
| R10 | Family member's student at another school; >1 live family; active student with no current enrollment; overwritten transfer rows | `FAMILY_CROSS_SCHOOL`, `MULTI_FAMILY`, `ACTIVE_NO_ENROLLMENT` | LC-13 |
| R11 | Post-deprovision residue: Cognito users with the tenant claim; resurrected partition rows; analytics; S3 `tenants/<tid>/` | `RESIDUAL_COGNITO_USER`, `PARTITION_RESURRECTED`, `ANALYTICS_RESIDUE`, `S3_RESIDUE` | DATA-09 |
| R12 | Tenant METADATA without SETTINGS; pool id mismatch; tenant with no TenantAdmin whose claim is the tenant | `SETTINGS_MISSING`, `POOL_MISMATCH`, `NO_TENANT_ADMIN` | DATA-12, SEC-04 |

Order of value: R6, R5, R2/R3, R4, R12, R11, then R7–R10.

## 6. UI functional tests (Playwright, mocked by default; per role fixture)

| # | Screen | Assertion | Finding |
|---|---|---|---|
| UI-1 | Staff Directory KPIs | counts equal `/staff/summary`; terminated not in "active" | UX-01 |
| UI-2 | Directory access chip | chip text = `accessStatus`; terminated+disabled shows "Disabled" | UX-02 |
| UI-3 | Directory filter | employment-status filter defaults to Active; Terminated visible on demand | UX-11 |
| UI-4 | Update employment status | sends PATCH; success refreshes profile and table | LC-03 |
| UI-5 | Edit Staff | no role/status fields (or routed to lifecycle) | LC-04 |
| UI-6 | Delete/Archive dialog | copy matches POL-07 consequences | UX-03 |
| UI-7 | Overview | breakdown from `employmentType`; "Add Staff Member" opens wizard | UX-05/06 |
| UI-8 | Access panel | shows account state, roles with source, Grant login, Resend invite, Suspend, Revoke at school | LC-08/09 |
| UI-9 | Users & Access | reachable from nav; paginated; role change sends `{globalRole}`; Assign User lists 9 roles and reports success/error | UX-07/12, LC-11 |
| UI-10 | Per-role affordances | Principal sees no TenantAdmin-only actions; Teacher cannot open `/settings/access`; anyone non-admin cannot open `/settings/auth-debug` | UX-04, SEC-14 |
| UI-11 | Error states | 403/500 never render as empty/"All clear"/"not found"/default security values | UX-09 |
| UI-12 | Family tab | badge shows `linkStatus` text; failed link offers Repair | GP-07 |
| UI-13 | Parent portal | three empty states distinguishable; grade label renders | GP-01 |
| UI-14 | Teacher+Parent | can switch to parent portal; sees linked child | GP-06 |
| UI-15 | Guardians page | search by name/email/phone; navigate to student and back | GP-08 |
| UI-16 | a11y | axe: no critical violations on IAM screens; tabs/menus/dialogs keyboard-operable | UX-14 |
| UI-17 | i18n | `ne` locale renders no hard-coded English on IAM screens | UX-15 |
| UI-18 | Responsive | Users & Access usable at 375 px | UX-16 |

Render-path gate (CLAUDE.md): every changed screen is visually confirmed with `npm run dev:shell` / `dev:people` / `dev:academics` before the PR is marked ready.

## 7. Gated runtime validation plan (mutating — requires explicit owner approval)

**Template (fill per case before execution; attach to the PR; sanitized evidence only):**
- **Environment / tenant / school:** non-prod synthetic tenant (tag `internal-dev`, never the pilot)
- **Test identity:** synthetic (`*@example.test`), created for the test
- **Operation & expected effects:**
- **Data and services that may change:** Cognito / identity table / academics table / SES
- **Reversibility & cleanup:** exact steps
- **Expected API response:**
- **Expected database state:** (keys + fields)
- **Expected UI behaviour:**
- **Approval:** owner name + date on the PR

| Case | Operation | Changes | Cleanup | Expected |
|---|---|---|---|---|
| G-RUN-01 | **GP-01 incident repair (prod, pilot data — owner decision)**: only after the read-only decision procedure confirms rank 1. TenantAdmin with Golden Gate active → Family tab → Grant Portal Access for the guardian | identity ROLE row (re-asserted Parent), academics guardian `userId` + `hasPortalAccess` | none needed (desired state); if wrong guardian, unlink via support script | 200 + 200; student row guardian has `userId == parent sub`; parent portal lists child after ≤15 min or fresh login. **Note:** if the guardian's email belongs to a staff member at Golden Gate, this demotes them to Parent until C2 (LC-05) — check first |
| G-RUN-02 | Create staff with login (non-prod) | Cognito user, USER, STAFF, ROLE; SES email to a test inbox | disable + delete synthetic user; delete rows via test cleanup script | data persisted as entered; invite received |
| G-RUN-03 | Resend invite after expiry | Cognito user reset | as above | new email; status "invited" |
| G-RUN-04 | Terminate staff (each POL-02 branch) | STAFF, ROLE grants, Cognito, sessions | rehire + restore | per L9–L13 |
| G-RUN-05 | Suspend user with a live session; measure revocation latency per service | Cognito, sessions | re-enable | within POL-09 SLA |
| G-RUN-06 | Assign/revoke school role; measure cache propagation in academics/finance | ROLE row | revert | ≤ configured TTL |
| G-RUN-07 | Grant portal to Teacher+Parent | ROLE grants, guardian link | revoke | both roles retained |
| G-RUN-08 | Transfer student with linked guardian | enrollment, student, grants | transfer back | per G6 |
| G-RUN-09 | Disabled user's still-valid ID token against API GW (SEC-10 unverified item) | Cognito disable | re-enable | documents actual behaviour |
| G-RUN-10 | In-app change password (SEC-11 unverified item) | Cognito password | reset | documents actual behaviour |

## 8. Regression test index (finding → tests)

| Finding | Tests |
|---|---|
| SEC-01 | U roles.controller guard spec; S authz-coverage fixture; A role table 3.1 row 1 |
| SEC-02 | U authz-coverage.spec decorator-without-guard |
| SEC-03 | U roles.service delegation table (inactive, expired, self, peer, override `*`) |
| SEC-04 | U provisioner/deprovisioner specs; D R4/R12; smoke tenant-lifecycle |
| SEC-05/06, XM-03 | U academics controller role tables; A table 3.2; X1 |
| SEC-07, SEC-09 | U roles.controller/service; academics identity-client `isActive` spec |
| SEC-08 | U snapshot controller role table |
| SEC-10 | I revocation; G-RUN-05/09; D R3 |
| SEC-11 | U security.service (access token path); G-RUN-10 |
| SEC-15 | U internal-api-key guard; webhook unknown student; A route absent after C1.6 |
| XM-01/02 | U `assertStudentAtSchool`, school-aware `isStudentInScope`; A table 3.2 |
| LC-01/02/04/06 | U/I lifecycle command L9–L18; D R6 |
| LC-03, LC-11 | S contract tests; UI-4, UI-9 |
| LC-05 | U/I grants L10, L20; D R2 `ROLE_STALE_SET` |
| LC-07/08 | U/I L1, L19; UI-8 |
| LC-09/10/12 | U/I L2–L8; G-RUN-02/03 |
| LC-13/14 | I G4, G6; D R5/R10 |
| GP-01…07 | U data-scope pagination/error; I G1–G13; UI-12/13/14; D R5 |
| GP-08 | U/I guardian search; UI-15; D R9 |
| UX-* | UI-1…UI-18 |
| DATA-01 | I audit row per mutation |
| DATA-03…13 | D R1–R12; U conditional writes |
