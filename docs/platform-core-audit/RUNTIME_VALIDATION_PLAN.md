# Core IAM — Runtime Validation Plan (read-only, test school)

**Status:** design, awaiting owner approval. Nothing has been executed.
**Purpose:** move audit findings from *source-verified on `main`* to *observed in the deployed system*, and measure how much real data each defect has already affected — before the Core epics and sprints are finalized. This is evidence gathering, not testing by mutation.

Companion: [EDFORGE_IAM_PEOPLE_AUDIT.md](EDFORGE_IAM_PEOPLE_AUDIT.md) (finding IDs), [CORE_IAM_TEST_MATRIX.md](CORE_IAM_TEST_MATRIX.md) (R1–R12, role tables, gated cases).

---

## 1. What this can and cannot prove

| Question | API reads with a TenantAdmin token | API reads with role tokens (Parent/Teacher/Principal/Student) | Needs an owner-run read-only DynamoDB/Cognito script |
|---|---|---|---|
| Inventory: users, global roles, school roles, staff, employment status, students, guardians, families, sections | ✔ | — | — |
| Staff terminated but user still active / roles still active (LC-01/02) | ✔ (USER.status + role rows) | — | Cognito `Enabled`, live sessions |
| Users stuck "pending" after signing in (LC-10) | ✔ (`status` + `lastLoginAt`) | — | — |
| Collapsed multi-role rows, e.g. teacher demoted to Parent (LC-05) | ✔ (role row `role`/`roles[]`/`previousRole`) | — | — |
| Guardian has "Portal Access" but **no account at all** (GP-02) | ✔ (guardian email not among users) | — | — |
| Guardian has an account but **no Parent role** at the child's school | ✔ | — | — |
| Guardian **actually linked** (`guardians[].userId`) | ✖ — the API strips it (`student.mapper.ts:326-358`) | ✔ for that parent only (`?linked=true`) | ✔ |
| Student login linked (`portalUserId`) | ✖ — not returned | ✔ for that student only | ✔ |
| Parent portal "No Children Found" root cause (GP-01) | partial | ✔ with the affected parent's token | ✔ (`GetItem` of the student row) |
| Row-scope leaks are live (SEC-05/06/07/08/13, XM-02/03) | — | ✔ (status code + item count) | — |
| Invitation state / delivery (LC-09) | ✖ | ✖ | Cognito `UserStatus`; SES has no per-recipient record |
| Deployed version == `main` | ✖ | ✖ | owner-run `cdk diff` |

So the design is **hybrid**: Claude runs the API layer; the owner runs one read-only script for the fields the API never exposes, and shares only its sanitized summary.

## 2. Safety model (non-negotiable)

The test school's tenant is assumed to live on the **production** stack, beside the pilot school. Treat every call as a production call.

1. **Read-only by construction.** The probe runner only sends `GET`. Its route allowlist is compiled from `server/lib/tenant-api-lambda.json` and filtered to the catalogue in §5. Any other method or path raises an error before a request leaves the process. No `POST /…/permissions/check` (read-only, but a POST that emits a `FeatureUsage` analytics event) unless separately approved.
2. **Excluded even though they are GETs:** `/reporting/snapshots/:id/download` and `/analytics/…/export-csv-url` (mint presigned URLs to PII files); `/users/:id/security/login-history` (IP addresses); `/internal/*`; `/tenants/lookup`; any URL containing another tenant's id. `/academics/…/enrollments/export` only in persona probes, recording **status code and byte length, never the body**.
3. **GET side effects checked in source:** `FeatureUsageInterceptor` ignores GET/OPTIONS/HEAD (`libs/analytics-events/src/interceptors/feature-usage.interceptor.ts`), so reads do not inflate adoption analytics. `GET /users/me` writes a USER row only if none exists (self-heal, `auth.service.ts:637-683`). For a persona that has never signed in, it creates that row, as a normal first sign-in would. This is noted per persona.
4. **Tenant lock.** Preflight calls `GET /users/me` and refuses to continue unless the token's tenant equals `EXPECTED_TENANT_ID`, which the owner supplies out of band and which is never written to the repo. The identity API does not expose `tenantTag`, so the owner confirms the tag.
5. **Throttle and budget.** Concurrency 1, at most 2 requests per second, a hard call budget per phase (default 1,500), and pagination followed only via the API's own cursors.
6. **Stop conditions.**
   - Any `401` means the token expired or was revoked: stop and ask for a fresh token.
   - 3 consecutive `5xx`: stop.
   - `429` or throttling: back off, then stop.
   - Budget exceeded: stop.
   - Tenant mismatch: abort before any data call.
7. **Negative-access probes need explicit approval.** Probes where a Parent, Student or Teacher token reads data it should not see are read-only, but they exercise a security hole on production-backed infrastructure. They run only on the test school, only with synthetic or consenting test identities, only after the owner approves the probe list, and they record status and count only.
8. **No probes of write-path holes.** These stay static-only or move to the gated non-production plan (Test Matrix §7):
   - backfill (SEC-01);
   - the internal key and webhooks (SEC-15);
   - lifecycle functions (SEC-04);
   - delegation escalation (SEC-03);
   - any role, user, staff or guardian mutation.

## 3. Credential handling

- **Recommended: a session network secret, not an environment variable or chat.** Claude opens a secure credential card bound to the API Gateway **host**. The owner pastes the ID token into the card. The session's proxy then injects `Authorization: Bearer …` into requests to that host only. The token never appears in the transcript, on disk, in shell history or in process environment, and Claude never sees its value. Saving it also allows HTTPS to that host from this session.
- **Do not paste tokens into chat,** and avoid plain environment variables. They are stored in plain text on the environment and readable by every process.
- **One persona at a time.** The authorizer reads only `Authorization`, so personas run sequentially. The owner replaces the saved credential between phases, and the runner re-runs preflight after every swap so it knows which persona it holds (`GET /users/me` returns the user id, global role and school assignments, so claims never need decoding).
- **Token lifetime is 60 minutes** (Cognito default). Mint each token right before its phase. The runner reports how many calls remain if it stops on `401`.
- **Afterwards:** the owner deletes the saved credential from the environment's network secrets, and optionally signs the test persona out (global sign-out) once done.

## 4. Personas

| Persona | Needed for | Minimum |
|---|---|---|
| **P0 TenantAdmin** of the test tenant | Inventory and API-side reconciliation (§5.2–5.3) | **Required** |
| **P1 Parent**, linked to ≥1 child | Linked-scope truth, portal path, SEC-05/06/XM-03 probes | Strongly recommended |
| **P2 Parent from the GP-01 case** (consenting) | Root cause of "No Children Found" | Only if that parent is in the test tenant and consents |
| **P3 Teacher** with a section | Teacher scope vs section; staff-HR read scope (SEC-13) | Recommended |
| **P4 Principal** at school S1 when the tenant has ≥2 schools | Cross-school per-student reads (XM-02), school-users roster | Recommended |
| **P5 Student** with portal login | Self-scope; family/sibling visibility | Optional |
| **P6 Teacher who is also a guardian** at the same school | Live check of LC-05 / GP-06 | Optional; only if one exists |

## 5. Phases and endpoint catalogue

All paths are as deployed on API-B. `S` = school id and `Y` = academic year id, both discovered in R0/R1. Each phase writes raw responses to the session scratchpad only (§6).

### R0 — Preflight (any persona, 4–6 calls)
`GET /users/me` · `GET /users/me/permissions` · `GET /tenants/my/settings` · `GET /schools` · `GET /schools/{S}/academic-years/current`
- Asserts: tenant lock, persona identity, schools visible.
- Records: global role, assignments per school (primary and all roles), permissions as the backend reports them (DATA-11: union vs primary only).

### R1 — Identity and people inventory (P0)
| Calls | Captures | Feeds |
|---|---|---|
| `GET /users` (all pages) | userId, email, globalRole, status, staffId, lastLoginAt, mfaEnabled | LC-10, LC-12, DATA-07 |
| per user: `GET /users/{id}/roles` | role rows: schoolId, role, roles[], isActive, expiresAt, previousRole, permissionOverrides | LC-05, SEC-03 exposure (overrides in use), DATA-03 |
| per school: `GET /schools/{S}/users` | the school roster as identity reports it, including inactive rows | SEC-09 |
| `GET /staff` (all pages, tenant-wide) + `GET /schools/{S}/staff` | staffId, userId, role (HR), employmentStatus, status, primarySchoolId | LC-01/02, UX-01, UX-11 |
| per staff: `GET /staff/{id}/assignments`, `GET /staff/{id}/employment-history` | assignment status/role/primary; history rows | LC-03 (are history rows missing for terminated staff?), DATA-06 |
| optional per user: `GET /users/{id}/security` | MFA flag, active session count (no IPs) | SEC-10/11 |

### R2 — Academics, guardians and families inventory (P0)
| Calls | Captures | Feeds |
|---|---|---|
| per school: `GET /academics/students?schoolId={S}` (all pages) | studentId, status, grade, has email | GP-10, pending counts |
| per student: `GET /academics/students/{id}?schoolId={S}` | guardians[]: email, relationship, isPrimary, hasPortalAccess, canPickup (no userId); student email | GP-02, GP-07, GP-08 |
| per school: `GET /academics/schools/{S}/families` + `/{fid}/members` | family membership, primaryContact presence | LC-13 (cross-school families), R10 |
| per school/year: `GET /academics/schools/{S}/years/{Y}/enrollments` (scoped list, not export) | enrollment status per student | ACTIVE_NO_ENROLLMENT |
| `GET /academics/sections?schoolId={S}` + `/{id}/students` | section → teacher → students | Teacher-scope baseline for P3 |

### R3 — API-side reconciliation (offline joins over R1+R2; no calls)
Computed by a local analysis script. The output is **counts per finding code** plus pseudonymous examples (§6).

| Code | Join | Finding |
|---|---|---|
| `TERMINATED_STAFF_ACTIVE_USER` | staff.employmentStatus ∈ {terminated, resigned, retired} ∧ staff.userId → user.status = active | LC-01 |
| `TERMINATED_STAFF_ACTIVE_ROLE` | … ∧ any active role row | LC-01/02 |
| `TERMINATED_STAFF_TENANT_ADMIN` | … ∧ user.globalRole = TenantAdmin | LC-01 (Critical) |
| `TERMINATED_NO_HISTORY` | terminal status ∧ no employment-history row | LC-03/04 (terminations recorded via Edit or Delete) |
| `PENDING_BUT_SIGNED_IN` | user.status = pending ∧ lastLoginAt set | LC-10 |
| `USER_NO_ACTIVE_ROLE` | TenantUser with no active, unexpired role | DATA-02 |
| `ROLE_STALE_SET` / `ROLE_DEMOTED` | role ∉ roles[]; previousRole set and current role is Parent/Student | LC-05 |
| `OVERRIDE_PRESENT` | any permissionOverrides (count by resource/effect; `*` flagged) | SEC-03 exposure |
| `GUARDIAN_FLAG_NO_ACCOUNT` | guardian.hasPortalAccess ∧ lower(email) ∉ users | GP-02 (definite orphan) |
| `GUARDIAN_ACCOUNT_NO_PARENT_ROLE` | email ∈ users ∧ no active Parent role at student.primarySchoolId | GP-01 rank 1e/7, F-07 |
| `GUARDIAN_LINK_UNVERIFIABLE` | email ∈ users ∧ Parent role present (link itself not visible) | handed to R6 |
| `GUARDIAN_SPLIT` | same normalized email on several students with differing flags | GP-08 |
| `STAFF_ALSO_GUARDIAN` | staff email = guardian email at the same school, with that user's role row | LC-05 / GP-06 exposure |
| `STUDENT_EMAIL_ACCOUNT` | student has email ∧ user with that email has Student role | GP-10 |
| `FAMILY_CROSS_SCHOOL` / `MULTI_FAMILY` | family.schoolId ≠ student.primarySchoolId; student in >1 family | LC-13 |
| `MULTI_PRIMARY` / `PRIMARY_NOT_ASSIGNED` | staff assignments vs primarySchoolId | DATA-06 |
| `DUP_EMAIL` | duplicate normalized emails among users / staff | DATA-13 |
| Directory truth table | per school: rows the directory would count as "Total Staff · all active" (first 20) vs true active count | UX-01 |

### R4 — Persona scope probes (P1–P6; **owner-approved list only**; status + count only)
Each probe is run with a persona token. It records `HTTP status`, `item count` (or byte length) and a pass/fail against the role table in Test Matrix §3. **Response bodies are discarded in memory.**

| Probe | P1 Parent | P3 Teacher | P4 Principal | P5 Student | Finding |
|---|---|---|---|---|---|
| `GET /academics/students?schoolId={S}` | count = linked children | count = section students | school count | 1 | baseline |
| same with `&linked=true` | count | — | — | — | GP-01/GP-04 |
| `GET /academics/schools/{S}/families` | expect 403 | expect 403 | 200 | expect 403 | SEC-05 |
| `GET /academics/students/{unrelatedStudent}/family` | expect 404 | expect 403/404 | 200 | expect 404 | SEC-05 |
| `GET /academics/students/{unrelatedStudent}/sections` and `/timeline` | expect 404 | expect 404 | 200 | expect 404 | SEC-06 |
| `GET /academics/schools/{S}/years/{Y}/enrollments/export` | expect 403 (record length only) | expect 403 | 200 | expect 403 | XM-03 |
| `GET /academics/students/check-duplicate?…` (fixture name/DOB) | expect 403 | expect 403 | ids only | expect 403 | XM-03 |
| `GET /reporting/snapshots?schoolId={S}` (list only, never download) | expect 403 | expect 403 | per decision | expect 403 | SEC-08 |
| `GET /users/{otherUser}/roles` | expect 403 | expect 403 | own school only | expect 403 | SEC-07 |
| `GET /staff` / `GET /staff/{colleague}` | 403 | POL-03 | POL-03 | 403 | SEC-13 |
| `GET /academics/students/{studentAtS2}/grades?schoolId={S1}` | — | — | expect 403/404 | — | XM-02 |
| `GET /academics/dashboard/overview?schoolId={S}` | expect 403 | scoped | 200 | expect 403 | XM-03 |
| `GET /users/me` assignments vs `/users/me/permissions` | union? | union? | — | — | DATA-11, GP-06 |

The `{unrelatedStudent}` and `{studentAtS2}` ids come from R2. They must be test-school students.

### R5 — Parent-portal case (GP-01)
1. With P2's token: R0, then `GET /academics/students?schoolId={GG}&limit=50` (the portal's exact call), then the same call with `&linked=true`. Classification:
   - both empty: link missing or mismatched (rank 1/2);
   - only `linked=true` returns the child: portal path defect (rank 3/4/6);
   - `/users/me` shows no Parent role at GG: rank 7.
2. With P0: `GET /academics/students/{child}?schoolId={GG}` to read the guardian entry (email, hasPortalAccess) and `GET /users/{parentId}/roles/{GG}`. These come from R1/R2 data, so no new calls.
3. Hand-off to R6 for the decisive field (`guardians[].userId` vs the parent's `sub`, via `/users/me`).
4. **No repair is made.** Repair is Test Matrix G-RUN-01 and needs separate approval.

### R6 — Owner-run read-only script (fields the API never returns)
Claude writes a small read-only script (`scripts/operations/core-iam-reconcile.ts`, Readiness Plan CORE-0.2), reviewed and run by the owner with their own AWS profile, `--tenant <id>` and tenant-tag guarded. It produces a **sanitized** summary only:
- `guardians[].userId` / `portalUserId` presence and validity: R5 codes `GUARDIAN_FLAG_NO_ACCOUNT`, `GUARDIAN_LINK_DANGLING`, `GUARDIAN_NO_PARENT_ROLE`, `PARENT_ROLE_NO_CHILD`;
- Cognito `UserStatus` / `Enabled` vs USER.status, and group membership: R4, plus `INVITE_EXPIRED` (FORCE_CHANGE_PASSWORD older than 7 days);
- live DDB sessions for disabled users and terminated staff: R3/R6;
- phantom role rows and stub USER rows: R2, DATA-04;
- for GP-01, the single student row's guardian `userId` presence and whether it equals the parent's `sub`, reported as yes/no;
- the existing `identity-claims-forensics.ts` and `identity-roles-consistency.ts` re-run alongside.

Separately the owner runs `cdk diff tenant-template-stack-basic` / `controlplane-stack` / `shared-infra-stack` (read-only) so each finding is tagged live or not-live.

## 6. Data handling

- **Raw responses** go to the session scratchpad (`…/scratchpad/runtime/<run-id>/raw/`). They are private to this session and lost when the container is reclaimed, and are never written into either repo. The owner can ask for them to be deleted at any point; the default is to delete at the end of R3.
- **Minimized processing.** Analysis is done by scripts. Claude reads aggregates, not raw person records. Emails, phones and names are never printed to the chat or the logs.
- **Pseudonyms.** Examples in reports use HMAC-SHA256(per-run random key, id) truncated to 8 hex characters. The key lives only in the run directory and is deleted with the raw data, so pseudonyms cannot be linked back afterwards.
- **What leaves the session:**
  - `RUNTIME_EVIDENCE.md`, holding counts per finding code, probe status tables, and live/not-live per finding;
  - no tenant ids, emails, tokens, URLs or hostnames, per CLAUDE.md evidence hygiene;
  - `npm run lint:deploy-evidence` run before anything is committed.

## 7. Runner design (to be built and dry-run before any token is requested)

- **Language and placement:** a TypeScript (`tsx`) script in the scratchpad, not the repo, unless the owner wants it kept.
- **Route allowlist:** generated from `tenant-api-lambda.json`, restricted to the §5 catalogue, and asserted at import time.
- **HTTP client:**
  - GET only;
  - concurrency 1 and 2 rps;
  - timeout 15 s;
  - no retries except one back-off on `429`/`503`;
  - each call logged as `{method, route template, status, ms, count}` with ids replaced by template slots.
- **Pagination:** follows each list API's documented cursor (`nextToken`/`cursor`/`hasMore`); every list call records how many pages it read and whether the server stopped early.
- **Phases are resumable.** Each phase writes a checkpoint, so a token expiry mid-run does not restart from zero.
- **Dry-run mode:**
  - runs the whole plan against a local MSW/JSON fixture server built from the shared-types schemas;
  - validates the call plan, budget and sanitizer;
  - is run and reviewed by the owner before the first real token.
- **Call estimate:** `6 + U·(1–2) + S·3 + Σschools(N·1 + F + sections) + probes`. A test school of ~50 users, ~20 staff and ~200 students comes to about 450 calls, roughly 4 minutes at 2 rps, inside one token lifetime.

## 8. Deliverables

1. `RUNTIME_EVIDENCE.md`, sanitized:
   - inventory counts;
   - R3 reconciliation table;
   - R4 probe matrix with pass/fail;
   - GP-01 classification;
   - live/not-live tag for every audit finding.
2. Updates to the audit's §10 open-questions table and to the severity of findings where live exposure is zero or large.
3. Readiness-plan adjustments: re-ordered or re-sized tickets, and repair tasks sized by the real counts.

## 9. What the owner provides and approves

| # | Item | How |
|---|---|---|
| 1 | Environment the test school runs on (production stack + internal-dev tenant, or a non-prod stack) | chat |
| 2 | API Gateway invoke host (hostname only is enough) | chat or the credential card's host field; not committed |
| 3 | `EXPECTED_TENANT_ID` for the tenant lock | out of band (credential card display name, or confirm after preflight shows it) |
| 4 | P0 TenantAdmin ID token (fresh) | secure credential card; never chat |
| 5 | Which of P1–P6 exist and can be minted; consent for P2 | chat |
| 6 | Approval of the read-only scope (R0–R3, R5) | chat |
| 7 | Separate approval of the negative-access probe list (R4) | chat, listing the probes approved |
| 8 | Willingness to run the R6 script and `cdk diff`, sharing only sanitized output | chat |
