# EdForge Platform Core — Production Readiness Plan (Identity, People, Relationships, Access)

**Evidence:** [EDFORGE_IAM_PEOPLE_AUDIT.md](EDFORGE_IAM_PEOPLE_AUDIT.md) (finding IDs SEC-, XM-, LC-, GP-, UX-, DATA-, POL-). Model: [EDFORGE_IDENTITY_RELATIONSHIP_MODEL.md](EDFORGE_IDENTITY_RELATIONSHIP_MODEL.md). Tests: [CORE_IAM_TEST_MATRIX.md](CORE_IAM_TEST_MATRIX.md).

**Goal:** make what Platform Core does **today** safe and truthful for real schools — correct authorization and school isolation, lifecycle transitions that actually propagate, guardian links that work, and screens that show the real state — with the smallest set of new capabilities needed to make the domain operationally complete. This plan corrects and hardens; it does not rebuild working systems.

**Status:** proposal awaiting owner approval. **Nothing in this plan has been implemented or deployed.** Source state: backend `7f5cbe0`, frontend `751f501`.

---

## Rules that apply to every task

1. **Environments.** Treat the internal-dev tenant as production: it shares the BASIC Cognito pool, tables and API with the pilot school. Every sprint demo runs **locally** first (DynamoDB Local, unit + integration suites, frontend against MSW/local API). It moves to internal-dev only after the CLAUDE.md human gate; every internal-dev write needs an owner approval recorded on the PR and is limited to synthetic identities under `tenantTag = internal-dev`. No `aws --profile prod`.
2. **Deploy ladder and matrix (CLAUDE.md).** Identity/academics/finance code → `tenant-template-stack-basic` via `scripts/deploy.sh` (it builds bundles from the worktree). Tenant Cognito pool config (`identity-provider.ts`) → `tenant-template-stack-basic`. Tenant lifecycle functions → `controlplane-stack`. Routes → controller + `tenant-api-prod.json` + `route-map.json` → `npm run openapi:generate`; deploy `tenant-template-stack-basic` (handler) **before** `shared-infra-stack` (route). Route **removal** goes the other way: callers first, then `shared-infra-stack`.
3. **Contract rollout: frontend-compatible first.** A response field is added with a read default before the FE reads it; a request field becomes required only after the FE sends it and logs show zero requests without it for 7 days. Tightened authorization ships **behind a per-service flag in `warn` mode first** where a legitimate caller could be refused (log + metric, no refusal), then `enforce`.
4. **Shared types.** Service-only schema changes need no publish. When the FE consumes a change: BE PR (schema + version bump) → merge → `npm publish @aibrains/shared-types` → FE PR bumping the pin; bump consumer pins in the same PR per CLAUDE.md (`^0.X` does not pick up `0.X+1`).
5. **Module wiring.** Any new provider/guard is added to the service's `__tests__/module-wiring.spec.ts` in the same PR.
6. **Authorization tests are role-tabled.** Every route changed for authorization gets a spec with one row per role (TenantAdmin, Principal, VicePrincipal, Teacher, Accountant, Staff, Counselor, Nurse, Parent, Student, no-role-at-school, inactive role, expired role, other-school role). The authz-coverage allowlist entry is updated in the same PR.
7. **Data.** New fields ship with read defaults. A backfill/repair is its own task: dry-run default, idempotent, tenant-tag guarded, paired with a reconciliation check (Test Matrix §5), sanitized output only.
8. **Kill switches.** New flags: `CORE_SCHOOL_BINDING` (off|warn|enforce, academics), `CORE_LIFECYCLE_REVOKE` (off|on, identity), `PORTAL_PROVISIONING_MODE` (inline|queue, academics), `GUARDIAN_LINK_INDEX_READ` (off|on). Existing: `AUTH_CLAIM_CHECK`, `CDK_PARAM_AUTHORIZER_ISSUER_CHECK`, `FAMILY_GROUPS_ENABLED`, `SCOPE_EMAIL_FALLBACK`. Each documented in the runbook with flip steps.
9. **Observability.** Every new refusal code and every lifecycle side-effect failure emits an EMF metric and a structured log with correlation id; no PII (emails masked).
10. **Rollback.** Every task names one: revert + redeploy stack X, flag off, or a compensating script.
11. **Evidence hygiene.** Sanitized summaries only; `npm run lint:deploy-evidence`. No tenant UUIDs, emails, ARNs, tokens.
12. **Finance coordination.** Tasks touching `libs/auth`, the internal key, webhooks, `GET /users/:id/roles/:schoolId`, or academics scope are reviewed by the Finance owner; Finance's `FinanceStaffGuard` and linked-scope behaviour must not change.

### Ticket fields
`Finding` · `Owner` · `Decision` · `Depends on` · `Files` · `Change` (BE / FE) · `Contract / deploy` · `Data` · `Acceptance` (Given/When/Then) · `Tests` (unit / runtime API / UI) · `Obs` · `Rollback`. Omitted fields mean "none".

---

## Epics

| Epic | Name | Outcome | Findings |
|---|---|---|---|
| CH | Core hotfix | No user can trigger tenant-wide role changes, cross-tenant deletion, or read whole-school family/IEMIS data; offboarding records access changes | SEC-01, SEC-02, SEC-04, SEC-05, SEC-08, SEC-15 (part), XM-03 (export), LC-03 |
| C0 | Decisions & safety net | Policies written; exposure measured read-only; deployed == main known; contract tests and identity integration tests exist | POL-01…13, XM-07, Test Matrix §5 |
| C1 | Authorization & school isolation | Every student read/write is bound to its school and the caller's scope; delegation honours active state and seniority | SEC-03, SEC-06, SEC-07, SEC-09, SEC-13, SEC-15, XM-01, XM-02, XM-03, XM-06 |
| C2 | Role model integrity & revocation | One role row can hold several legitimate grants without overwriting; revocation is prompt and uniform | LC-05, SEC-10, SEC-11, DATA-03, DATA-11, GP-06 |
| C3 | Staff employment ↔ access lifecycle | Terminate/suspend/rehire/archive do exactly what the policy says, everywhere, once | LC-01, LC-02, LC-04, LC-06, LC-07, LC-08, DATA-06, DATA-07 |
| C4 | Guardian link & portal correctness | A guardian granted access sees exactly their linked children; link state is visible and repairable | GP-01…GP-07, GP-10, GP-11, LC-13, LC-14 |
| C5 | Accounts & invitations | Operators can see and recover invitation and account state | LC-09, LC-10, LC-11, LC-12, DATA-04, DATA-10 |
| C6 | Access audit & observability | Every access change is durably attributable; an operator timeline exists | DATA-01, DATA-02 |
| C7 | People & access UI consolidation | One truthful place per person for employment, account, roles and relationships | UX-01…UX-13, UX-18 |
| C8 | Guardian directory (minimum) | Operators can find, search and navigate guardians | GP-08 |
| C9 | Reconciliation & data hygiene | Drift is detected automatically; legacy damage is repaired | DATA-05, DATA-08, DATA-09, DATA-12, DATA-13, DOC drift |
| C10 | Accessibility, i18n, responsive | IAM screens meet a11y basics and the `ne` locale | UX-14…UX-17 |
| C11 | Production gate | Evidence Core is ready | — |

## Sprint order

```
CH Hotfix ─> C0 Decisions & safety net ─> C1 Isolation ─> C2 Role model + C6 audit foundation
                                                              ├─> C3 Staff lifecycle ─┐
                                                              └─> C4 Guardian/portal ─┼─> C5 Accounts & invites ─> C7 UI ─> C8 Guardian directory
                                                                                      │
                                                         C9 Reconciliation (starts in C0, repairs after C3/C4) ─> C10 a11y/i18n ─> C11 Gate
```

Why this order: CH removes the exploitable holes with minimal-change fixes. C0 records decisions that C3/C4 cannot be judged without (POL-02, -04, -05, -08). C1 is pure tightening. C2 (grant-source role rows) must land before C3 and C4, otherwise terminating staff keeps removing Parent access and granting parent access keeps demoting staff. The audit-row foundation (C6.1) lands with C2 so every new lifecycle command ships audited from day one. UI consolidation (C7) comes after the backend can report true state.

---

# Sprint CH — Core hotfix

**Demo (local, then non-prod after the gate):** a Parent token gets 403 on backfill, families list, enrollment export and snapshot reads; a provisioning event for an email belonging to another tenant fails permanently; the offboarding function skips foreign users; terminating staff from the profile succeeds.

### CORE-H.1 · BE · Guard `POST /roles/backfill-from-staff`
- **Finding:** SEC-01. **Owner:** Core.
- **Files:** `ID/roles/roles.controller.ts:177-190`; `ID/roles/role-sync.service.ts:344-393`.
- **Change:** add `@UseGuards(GlobalRoleGuard)`; in the backfill skip staff with `employmentStatus ∉ {active, on_leave}` and do not touch rows whose `roles[]` contains roles outside the staff mapping. (Option for owner: delete the route.)
- **Contract / deploy:** `tenant-template-stack-basic`.
- **Acceptance:** Given a Parent token, When `POST /roles/backfill-from-staff`, Then 403. Given TenantAdmin and a terminated staff with an inactive role row, When backfill, Then the row stays inactive.
- **Tests:** controller guard spec (role table); service spec (terminated skipped). Runtime: non-prod API call with a synthetic Parent token → 403.
- **Rollback:** revert + redeploy.

### CORE-H.2 · Tooling · authz-coverage fails on decorator-without-guard
- **Finding:** SEC-02. **Owner:** Shared. **Depends on:** CORE-H.1.
- **Files:** `scripts/audit/authz-coverage.ts:152-168`, `authz-coverage.spec.ts`, `scripts/audit/authz-allowlist.txt:57-66, 115-117`.
- **Change:** `RequireGlobalRole` without `GlobalRoleGuard` (and `RequirePermission` without `PermissionGuard`) → `authn-only` with note; correct the `GET /users/:id/roles*` allowlist text; remove snapshot reads from "reference reads"; regenerate `docs/alpha-launch/authz-coverage.generated.md`.
- **Acceptance:** self-test fixture with decorator-only route classified `authn-only`; gate passes after CORE-H.1/H.4.
- **Rollback:** revert.

### CORE-H.3 · BE · Tenant lifecycle functions never adopt or delete another tenant's user
- **Finding:** SEC-04. **Owner:** Core (controlplane-stack).
- **Files:** `LC/provisioner.ts:89-114, 180-182`; `LC/deprovisioner.ts:91-110`; specs; IAM in `server/lib/bootstrap-template/tenant-lifecycle-lambdas.ts:114-123` (add `cognito-idp:AdminGetUser` to the provisioner).
- **Change:** provisioner: on `UsernameExistsException`, `AdminGetUser`; if `custom:tenantId` ≠ new tenant → `PermanentFailure('ADMIN_EMAIL_BELONGS_TO_ANOTHER_TENANT')` (failure event + operator email). Deprovisioner: read each member's `custom:tenantId` (from `ListUsersInGroup` attributes); skip and alert on mismatches; collect then delete (do not page while deleting).
- **Contract / deploy:** `controlplane-stack`. **Pre-deploy (read-only, owner-run):** `identity-claims-forensics.ts` in each environment → `IN_OTHER_TENANT_GROUP` count recorded (sanitized).
- **Acceptance:** Given an onboarding event whose email exists under tenant A, Then no group change and a failure event. Given a group containing a tenant-A user, When tenant B is offboarded, Then the tenant-A user still exists.
- **Tests:** provisioner/deprovisioner specs; smoke `tenant-lifecycle-lambda.ts` extended to assert no foreign deletion (synthetic tenants only).
- **Obs:** metric `LifecycleForeignUserSkipped`. **Interim control until deployed:** do not offboard tenants without a clean forensics run.
- **Rollback:** revert + redeploy controlplane-stack.

### CORE-H.4 · BE · Lock IEMIS snapshot reads
- **Finding:** SEC-08. **Files:** `ID/external-reporting/reporting-snapshot.controller.ts:108-163`.
- **Change:** `@UseGuards(GlobalRoleGuard)` + `@RequireGlobalRole('TenantAdmin')`, or Principal/`iemis` permission at the snapshot's school via `PermissionGuard` (owner choice; TenantAdmin-only is the minimal hotfix).
- **Acceptance:** Parent/Student/Teacher → 403 on list, read, download; TenantAdmin → 200.
- **Tests:** controller role table. **Rollback:** revert.

### CORE-H.5 · BE · Families and enrollment export: staff-only until scoped properly
- **Finding:** SEC-05, XM-03 (export). **Owner:** Academics.
- **Files:** `AC/families/families.controller.ts:67-254`; `AC/enrollment/enrollment.controller.ts:274-291`.
- **Change:** hotfix guard: allow only school-scope roles (Principal, VicePrincipal, Staff, Accountant; TenantAdmin) on family list/get/members and on export; `GET /students/:id/family` additionally allows the student themself and a linked guardian **only for their own family** if POL-04 permits, otherwise staff-only. Full scope work is C1.4.
- **Acceptance:** Parent token → 403 on `GET /academics/schools/S/families` and export; Principal → 200; the Family tab for staff unchanged.
- **Tests:** controller role tables; FE Family tab vitest unaffected.
- **Rollback:** revert (or `FAMILY_GROUPS_ENABLED=false` as an emergency kill switch — it 404s all family routes).

### CORE-H.6 · FE · Employment-status update uses PATCH
- **Finding:** LC-03. **Owner:** Core (FE).
- **Files:** `FE/apps/people/src/services/staff.service.ts:207-214`; `FE/apps/people/src/hooks/useStaff.ts:265-269` (invalidate `['staff', staffId]` and `['staff', schoolId]` prefixes).
- **Change:** `apiPatch`; add MSW handler and a vitest asserting method + payload. Warning copy in the modal: "Terminating removes this person's school roles" (until C3 replaces it with policy-specific copy).
- **Known interaction:** until C2 lands, this path deactivates **all** the person's role rows including Parent (LC-05). Accepted for the hotfix because the alternative is no revocation at all; recorded on the PR.
- **Acceptance:** UI submit of "Resigned" → 200, a history row exists, role rows inactive.
- **Tests:** vitest + Playwright mocked spec. **Rollback:** FE revert.

### CORE-H.7 · Shared · Internal key: immediate containment
- **Finding:** SEC-15. **Owner:** Shared + Finance. **Decision:** owner approves rotation window.
- **Files:** `server/lib/tenant-template/tenant-template-stack.ts:144-150`; `FIN/webhooks/enrollment-webhook.controller.ts:138-171`; `FIN/webhooks/enrollment-billing.service.ts:324-360`.
- **Change (hotfix part):** generate the key from a random secret in Secrets Manager (created once, referenced by the stack; never derived from public input); in `student-withdrawn`, take `tenantId` from the authenticated context when a JWT is present and confirm the student exists at the school before cancelling. Full removal of `/internal/*` from API-B is C1.6.
- **Contract / deploy:** `tenant-template-stack-basic` (all three functions pick up the new env value together — no mixed-key window).
- **Acceptance:** a request with the old derived key → 401/403; legitimate service-to-service calls succeed.
- **Tests:** guard spec; webhook spec for unknown student → no cancellation. **Rollback:** redeploy previous version (old key).

**CH exit criteria:** all CH acceptance tests green locally; non-prod deploy + role-table smoke (Test Matrix §3 rows marked CH) green; prod after human gate with a 24 h monitor window on new 403 metrics; forensics count recorded.

---

# Sprint C0 — Decisions and safety net

### CORE-0.1 · Record the policy decisions
- **Finding:** POL-01…13. **Owner:** product owner. **Files:** new `docs/decisions/core-iam-policy-v1.md`.
- **Change:** decide and record: one-tenant-per-identity (POL-01), termination/suspension effects incl. TenantAdmin and Parent retention and effective-date handling (POL-02), staff HR read scope (POL-03), sibling/family visibility (POL-04), post-withdrawal/transfer access (POL-05), minor logins opt-in (POL-06), delete vs archive (POL-07), who may grant portal access (POL-08), MFA/token lifetime/revocation SLA (POL-09), admin temp passwords (POL-10), multi-role model (POL-11), co-guardian PII/custody (POL-12), teacher access to medical fields (POL-13).
- **Acceptance:** each decision has an owner sign-off and the tasks that depend on it reference it.

### CORE-0.2 · Read-only exposure report
- **Finding:** §10 of the audit. **Depends on:** none. **Owner:** Core.
- **Files:** new `scripts/operations/core-iam-reconcile.ts` implementing checks R1–R6 and R12 from the Test Matrix (read-only, per tenant, paginated, sanitized CSV of ids and codes only).
- **Change:** run in non-prod, then (owner-approved, read-only) in prod; reuse `identity-claims-forensics.ts` and `identity-roles-consistency.ts`.
- **Acceptance:** report committed as a sanitized summary (counts per finding code per environment, no ids).
- **Tests:** unit tests with fixture rows for each finding code.

### CORE-0.3 · Deployed == main check
- **Change:** read-only `cdk diff tenant-template-stack-basic`, `controlplane-stack`, `shared-infra-stack` in each environment; record which functions differ from `main`. Add sanitized entries to `docs/deploys/INDEX.md` for the Finance Sprint H–11 deploys (XM-07).
- **Acceptance:** each audit finding marked live / not-live in the audit §10 table.

### CORE-0.4 · Contract tests FE ↔ shared-types
- **Finding:** LC-03, LC-11 class. **Owner:** Core (FE).
- **Change:** a vitest suite that runs every identity/people service function in `FE/apps/*/src/services` through MSW handlers that validate method + body against the `@aibrains/shared-types` Zod schemas and the generated route list (`tenant-api-lambda.json` methods).
- **Acceptance:** suite fails on today's `changeGlobalRole` and `updateEmploymentStatus`; passes after CORE-H.6 and CORE-5.3.

### CORE-0.5 · Identity + academics integration harness on DynamoDB Local
- **Change:** reuse the finance integration pattern for identity (users, roles, staff) and academics (students, guardians, scope) with a fake Cognito; seed fixtures from Test Matrix §2.
- **Acceptance:** at least the lifecycle and portal scenarios in Test Matrix §4 runnable locally.

### CORE-0.6 · Restore CI (owner) and add Core gates
- **Finding:** XM-07. **Owner:** owner (billing) + Shared.
- **Change:** once Actions run, add identity/academics unit suites, contract tests (CORE-0.4) and authz-coverage as required checks.

**C0 exit:** decisions signed; exposure report recorded; contract and integration harness green in CI.

---

# Sprint C1 — Authorization and school isolation

### CORE-1.1 · BE · Delegation guard for role mutations
- **Finding:** SEC-03. **Decision:** POL-11 (override policy). **Files:** `ID/roles/roles.service.ts:65-220, 290-541`.
- **Change:** shared `assertCanDelegate(context, targetUserId, schoolId, change)`: assigner row active and unexpired (via `effectiveSchoolRoles`); no self-targeted mutation unless TenantAdmin; target's current effective roles strictly junior; `isActive:true` reactivation TenantAdmin-only; `permissionOverrides` writes TenantAdmin-only (or ⊆ assigner's effective permissions if POL-11 says so).
- **Acceptance:** each hole in SEC-03 returns 403 with code `DELEGATION_DENIED`; legitimate Principal → Teacher assignment still 201.
- **Tests:** unit table (inactive/expired assigner, self, peer Principal, override `*`); runtime non-prod with synthetic users. **Rollback:** revert.

### CORE-1.2 · BE · Role reads: self, admin or school leader; active-only for consumers
- **Finding:** SEC-07, SEC-09. **Coordination:** academics + finance.
- **Files:** `ID/roles/roles.controller.ts:63-90`; `roles.service.ts:224-284`; `AC/common/services/identity-client.service.ts:735-806`; `ID/schools/school-users.controller.ts:52-64`.
- **Change:** `GET /users/:id/roles*` restricted to self, TenantAdmin, or active Principal/VP at that school; add `activeOnly` semantics (return 404 for inactive/expired rows to non-admin callers) and make academics `getUserRole` honour `isActive`/`expiresAt` explicitly; school-users roster requires an active role.
- **Contract:** finance already checks `isActive` client-side — unchanged behaviour. Ship academics client change first, then identity restriction (warn → enforce).
- **Acceptance:** a deactivated Principal gets 403 listing school users and an empty/denied scope in academics.

### CORE-1.3 · BE · `assertStudentAtSchool` for every student write; reject query/body school mismatch
- **Finding:** XM-01. **Owner:** Academics. **Flag:** `CORE_SCHOOL_BINDING`.
- **Files:** `AC/students/students.controller.ts:83-247, 625-705`; `AC/students/students.service.ts:126-152, 598-930, 1921-1981`; `AC/common/guards/permission.guard.ts:84-88`.
- **Change:** writes load the student and require `primarySchoolId === guardSchoolId` (TenantAdmin exempt); `link-guardian` additionally validates `userId` exists in the tenant (identity lookup) and holds or is granted Parent at that school; a request whose `?schoolId` and `body.schoolId` differ → 400 `SCHOOL_MISMATCH`.
- **Rollout:** warn (log + metric `SchoolBindingViolation`) for 7 days, then enforce.
- **Acceptance:** Principal at A editing a school-B student → 403/404; normal edits unchanged.

### CORE-1.4 · BE · School-aware scope for per-student reads; scope the unscoped routes
- **Finding:** XM-02, SEC-06, XM-03, SEC-05 (full). **Decision:** POL-04, POL-05 (historical access), POL-13.
- **Files:** `AC/common/services/data-scope.service.ts:426-431`; grades/enrollment/attendance/section-attendance services (lines in XM-02); `AC/students/student-timeline.*`; `AC/sections/section-enrollment.service.ts:391-440`; `AC/students/students.service.ts:1218-1300` (check-duplicate); `AC/families/*`; `AC/dashboard/*`.
- **Change:** `isStudentInScope` for school scope checks `primarySchoolId === scope.schoolId` or a past enrollment per POL-05; timeline/sections apply `getStudent`-style checks and filter by tenant; check-duplicate gated on `students:create`, returns ids/masks only, bound to guard school; families scoped (staff school-wide; guardians own family per POL-04); dashboard cache keyed by caller scope and guarded.
- **Acceptance:** Test Matrix §3 rows XM-02/03 and SEC-05/06 pass for every role.

### CORE-1.5 · BE · Staff HR read scope
- **Finding:** SEC-13. **Decision:** POL-03. **Files:** `ID/common/guards/staff-read.guard.ts:28-81`, staff/leave/credentials services.
- **Change:** per POL-03 (e.g. Principal/VP at the staff member's schools, self, TenantAdmin; directory-level fields for other staff).

### CORE-1.6 · Shared · Remove `/internal/*` from the public API
- **Finding:** SEC-15 (full), XM-06. **Depends on:** CORE-H.7. **Coordination:** Finance.
- **Change:** move service-to-service calls to direct Lambda invoke (IAM) or a private path; delete the five `/internal/*` routes from `tenant-api-prod.json` → `openapi:generate`; internal controllers take tenant from a signed claim, not a header.
- **Deploy:** callers (tenant-template) first, then `shared-infra-stack`.
- **Acceptance:** `/internal/*` on API-B → 403 "Missing Authentication Token"; enrollment billing still fires (integration test).

**C1 exit:** role-table suites green; non-prod smoke for every C1 row; `SchoolBindingViolation` = 0 for 7 days before enforce in prod.

---

# Sprint C2 — Role model integrity and revocation (+ C6 audit foundation)

### CORE-2.1 · BE · Grant-source aware role rows
- **Finding:** LC-05, DATA-03. **Decision:** POL-11. **Files:** `ID/common/entities/role-assignment.entity.ts`; `ID/roles/role-sync.service.ts`; `ID/roles/roles.service.ts`; `ID/users/users.service.ts:1164-1307`.
- **Change:** add `grants: [{role, source, sourceId, grantedBy, grantedAt}]` (read default: derived from `role`/`roles[]` with `source:'legacy'`); `roles[]` = roles of active grants; role-sync adds/removes **its own** grant (`source:'staff'|'guardian'|'student'`); `RolesService` writes `source:'admin'`; reactivation clears overrides; `deactivateRole` conditional on `attribute_exists(entityKey)`.
- **Data:** no backfill needed for reads (default); repair of already-collapsed rows is CORE-9.3.
- **Acceptance:** Teacher granted parent portal → effective roles `[Teacher, Parent]`; terminating a Teacher+Parent leaves `[Parent]`.
- **Tests:** unit + integration; `identity-roles-consistency.ts` reports 0 new stale rows.
- **Rollback:** revert (grants field ignored by old code; `roles[]` remains authoritative).

### CORE-2.2 · BE/FE · Multi-role aware permissions API and portal entry
- **Finding:** DATA-11, GP-06. **Files:** `ID/roles/roles.service.ts:618-676`; `AC/common/services/data-scope.service.ts:132-155`; `FE/apps/shell/src/hooks/useParentChildren.ts:32`, `useStudentIdentity.ts:31-33`, `useSidebarModule.ts:85-90`.
- **Change:** `/users/me/permissions` returns the union; academics scope resolves per requested role context (Parent scope when called from the parent portal); FE uses `schoolRoles[school]` and offers a role switcher when several.
- **Acceptance:** a Teacher+Parent can open the parent portal and see linked children; teacher views unchanged.

### CORE-2.3 · BE · Uniform revocation
- **Finding:** SEC-10. **Decision:** POL-09. **Owner:** Shared (coordinate Finance). **Flag:** `CORE_LIFECYCLE_REVOKE`.
- **Files:** `ID/auth/auth.service.ts:776-830`; `ID/users/users.service.ts:384-400, 565-660`; `ID/security/security.service.ts:819-845`; `server/lib/tenant-template/identity-provider.ts` (token validity).
- **Change:** `revokeAccess(userId, reason)` = Cognito disable (if policy) + `AdminUserGlobalSignOut` + revoke session rows + audit row; used by suspend, deactivate, delete, terminate; admin revoke-all always signs out the target; set ID/access token validity per POL-09; enable `verifyDynamoRole` on admin-sensitive identity routes.
- **Acceptance:** after suspend, the user's next identity call is 401 within 30 s; other services within the POL-09 SLA.

### CORE-2.4 · BE · Cognito hardening and working password/MFA
- **Finding:** SEC-11. **Decision:** POL-09. **Files:** `identity-provider.ts:60-253`; `ID/security/security.service.ts:211-317, 1217-1224`; `ID/auth/auth.controller.ts:42-53`; `LC/provisioner.ts:101`.
- **Change:** optional TOTP on the pool (required for TenantAdmin by policy enforcement at sign-in); disable implicit grant; explicit token validity; FE uses Amplify `updatePassword`/TOTP APIs (access token) and the backend endpoints are removed or accept an access token; remove dead `/auth/login`; stop writing the placeholder phone number.
- **Deploy:** `tenant-template-stack-basic` — **pool update; verify no replacement in `cdk diff`**.

### CORE-6.1 · BE · Durable audit rows for access changes (foundation)
- **Finding:** DATA-01. **Files:** `ID/common/entities/audit.entity.ts:30-38`; `AuditedWriteService`; `roles.service.ts`, `role-sync.service.ts`, `users.service.ts`.
- **Change:** extend `targetEntity` with `USER`, `ROLE_ASSIGNMENT`, `STAFF`, `GUARDIAN_LINK`; tenant-level partition `AUDIT#PEOPLE#<ts>`; every mutation writes actor, before/after (no secrets), reason, correlation id, in the same transaction where the store allows; wire `publishRoleAssigned/Revoked`.
- **Acceptance:** every role/override/user mutation in C1–C2 produces one audit row; `GET /audit/people?userId=` (TenantAdmin) lists them.

**C2 exit:** grants model live with zero new stale rows for 7 days; revocation SLA measured in non-prod; audit rows present for every access mutation.

---

# Sprint C3 — Staff employment ↔ access lifecycle

### CORE-3.1 · BE · One lifecycle command
- **Finding:** LC-01, LC-02, LC-04, LC-06. **Decision:** POL-02, POL-07. **Depends on:** CORE-2.1, 2.3, 6.1.
- **Files:** `ID/staff/staff.service.ts:428-795`; `ID/staff/staff-assignment.service.ts`; `ID/staff/staff.controller.ts:220-272`.
- **Change:** `PATCH /staff/:id/employment-status` becomes the single transition API (terminate, resign, retire, suspend, on_leave, rehire): ends assignments (`endDate`, `assignmentStatus:ended`), removes **staff-sourced** grants only, applies POL-02 to the account via `revokeAccess` (TenantAdmin demotion mandatory if decided), honours future `effectiveDate` (scheduled via the existing scheduler/SQS), records history, audit row and event. Rehire restores `status:active`, clears termination fields, and re-grants only on new assignments. `PATCH /staff/:id` rejects lifecycle fields (400). `DELETE /staff/:id` becomes "archive" per POL-07 (requires no active login, or performs the terminate command first). Assignment create/update refuses non-active staff.
- **Acceptance:** Test Matrix §4 staff lifecycle rows (terminate, terminate-but-parent, rehire, transfer, future-dated, TenantAdmin terminated).
- **Obs:** metric per side-effect failure; no swallowed errors — partial failure returns 207-style result and leaves an outbox entry retried by the worker.
- **Rollback:** `CORE_LIFECYCLE_REVOKE=off` returns to role-only behaviour.

### CORE-3.2 · BE/FE · Staff + login creation keeps the operator's data; grant login to existing staff
- **Finding:** LC-07, LC-08, DATA-07. **Files:** `ID/staff/staff.controller.ts:88-149`; `ID/users/users.service.ts:103-291`; new `POST /staff/:id/account` (grant login), route files.
- **Change:** with-user creates STAFF from the full DTO, then the user, then links both directions (`STAFF.userId`, `USER.staffId`) idempotently; conflict → 409 `EMAIL_IN_USE` (masked text, POL-01). New endpoint links an existing user (same tenant, same email) or creates one; refuses if already linked.
- **Contract / deploy:** handler then route (rule 2). **FE:** "Grant login" action on the profile Access panel (C7).
- **Acceptance:** wizard-entered employee number and hire date persist; a staff member without a login can be given one and shows as invited.

### CORE-3.3 · BE · Single source for staff↔school assignments
- **Finding:** DATA-06. **Change:** STAFF_ASSIGNMENT rows authoritative; embedded `schoolAssignments[]` derived on read or retired; remove dead `assignToSchool`; one active primary per staff (conditional write). Repair script in C9.

### CORE-3.4 · BE · Server staff summary and `accessStatus`
- **Finding:** UX-01, UX-02, UX-10. **Files:** staff service + mapper; new `GET /staff/summary?schoolId=`.
- **Change:** counts by `employmentStatus`, `employmentType`, `accessStatus` (none/invited/invite_expired/active/disabled — from USER + Cognito via C5.1); `StaffResponseDto.accessStatus`; list includes staff with any active assignment at the school (not only primary), with an `employmentStatus` filter honouring `departmentId`.
- **Contract:** additive fields with defaults; FE switches in C7.

**C3 exit:** every Test Matrix staff-lifecycle row green locally and in non-prod; R6 (terminated staff with access) = 0 after the C9 repair.

---

# Sprint C4 — Guardian link and parent portal correctness

### CORE-4.1 · BE · Guardian link index and paginated scope
- **Finding:** GP-04, GP-01 (rank 4/6). **Flag:** `GUARDIAN_LINK_INDEX_READ`. **Owner:** Academics.
- **Files:** `AC/common/services/data-scope.service.ts:317-385`; `AC/students/students.service.ts:676-698, 1921-1981`; academics table (no new GSI needed if link rows use the base table SK `GUARDIAN_LINK#{userId}#{studentId}`).
- **Change:** link rows written in the same `TransactWriteItems` as the guardian update (version-conditioned); parent scope = `Query begins_with(GUARDIAN_LINK#{sub}#)` (paginated by construction), cross-checked with the student row; interim: paginate `resolveParentScope`/`resolveStudentScope`. Errors propagate as 503 (not `[]`). Invalidate scope cache on link/unlink.
- **Data:** backfill link rows from existing `guardians[].userId` (CORE-9.2) **before** flipping the flag.
- **Acceptance:** a parent whose child sorts beyond page 1 sees the child; DynamoDB error → portal shows retryable error.

### CORE-4.2 · BE · Durable, truthful provisioning
- **Finding:** GP-02, GP-03, GP-05, GP-11. **Decision:** POL-08. **Flag:** `PORTAL_PROVISIONING_MODE`.
- **Files:** `AC/students/students.service.ts:222-228, 308-317, 1995-2090`; `AC/students/academics-jobs-dispatcher.service.ts`; `ID/users/users.controller.ts:81-101`; `ID/users/users.service.ts:1164-1307`.
- **Change:** `createStudent` stores `portalIntent` (not `hasPortalAccess`) and enqueues a provisioning job on the academics SQS worker (as IEMIS import does); the job creates/reuses the account, adds a `guardian` grant (CORE-2.1), writes the link, and records `linkStatus` (`pending|linked|failed:<code>`); `hasPortalAccess` becomes derived (`linkStatus==='linked'`). If POL-08 allows Principals, identity exposes a school-scoped parent/student account endpoint that checks `students:edit` at that school; otherwise the FE hides the Grant button for non-admins. `createParentAccount` fails (not 200) when the role write fails, and returns `{reused:true, inviteSent:false}` when it reused an account.
- **Acceptance:** Principal-registered student with portal intent → either linked (if POL-08 allows) or `linkStatus:failed:NOT_AUTHORIZED` visible to the operator — never a green badge without a link.

### CORE-4.3 · BE/FE · Expose link status; honest portal empty states
- **Finding:** GP-07, GP-01 (F-B7.1), GP-11 (field names). **Files:** `AC/common/mappers/student.mapper.ts:326-358`; `FE/apps/academics/src/components/students/profile/FamilyTab.tsx:91-96, 184-200`; `FE/apps/shell/src/pages/parent-portal/ParentPortalLayout.tsx:65-84`; `useParentChildren.ts:14-23`.
- **Change:** `GuardianDto.linkStatus` (no raw `userId`); badge reflects it with text; "Grant" becomes "Resend/Repair link" when failed. Portal distinguishes no-Parent-role / error / none-linked with guidance; map `currentGradeLevel`/`status`.

### CORE-4.4 · BE · Transfer, withdrawal and guardian removal propagate
- **Finding:** LC-13, LC-14. **Decision:** POL-05. **Files:** `AC/enrollment/enrollment.service.ts:902-1047`; `AC/students/students.service.ts:676-698, 879-930`; identity consumer.
- **Change:** emit `StudentTransferred`/`GuardianUnlinked`/`StudentWithdrawn` consumed by identity to move/remove guardian and student grants per POL-05; conditional put on the transfer destination; family membership handled per policy; fix `deleteStudent` `Limit:1` guard.
- **Acceptance:** after transfer S→T, the linked parent sees the child at T; old-school access per POL-05.

### CORE-4.5 · BE/FE · Student logins only by explicit action
- **Finding:** GP-10. **Decision:** POL-06. **Change:** registration no longer provisions on email entry; explicit "Create student login" action (hook `useCreateStudentAccount` already exists, unused).

**C4 exit:** R5 (guardian flag vs link) = 0 after the C9 repair; Test Matrix portal rows green; parent-portal smoke on non-prod with synthetic family (two guardians, two children, two schools).

---

# Sprint C5 — Accounts and invitations

### CORE-5.1 · BE · Account-state projection and invitation history
- **Finding:** LC-09, LC-10. **Files:** `ID/common/entities/user.entity.ts`; `ID/users/users.service.ts`; `ID/security/security.service.ts:513-539`.
- **Change:** `USER.accountStatus` projection (`invited | invite_expired | active | disabled`) refreshed from Cognito `UserStatus`/`Enabled` on read (cached) and on first session registration (`pending → active`); `INVITE#<ts>` rows (sentAt, sentBy, channel, Cognito message action). Optional (owner): SES configuration-set event destination → SNS → identity handler recording per-recipient delivery/bounce/complaint by message id.
- **Acceptance:** an invited user who never signed in shows "invited"; after 7 days "invite expired"; after first sign-in "active".

### CORE-5.2 · BE/FE · Resend invite and recovery for expired invitations
- **Change:** `POST /users/:id/invitations` → `AdminCreateUser` with `MessageAction:'RESEND'` (or new temporary password when expired); TenantAdmin (and Principal at school if POL-08); audit row; FE action on the Access panel.
- **Acceptance:** a `FORCE_CHANGE_PASSWORD` user with an expired temp password receives a new invitation without console access.

### CORE-5.3 · FE · Global role change contract
- **Finding:** LC-11. **Files:** `FE/packages/types/src/auth.ts:10`; `FE/packages/auth/src/user-mapper.ts:19`; `FE/apps/shell/src/services/users.service.ts:455-460`; `people.tsx:50-53, 413`; `BulkChangeUserRoleModal.tsx`; `InviteTeamStep.tsx:67-73`.
- **Change:** FE enum `TenantUser`; body `{ globalRole }`; filter values fixed; onboarding invite sends `globalRole`; confirmation warns that sessions are revoked.
- **Acceptance:** single and bulk role change → 200; contract test (CORE-0.4) green.

### CORE-5.4 · BE · createUser idempotency and repair; last-admin protection
- **Finding:** LC-09 (non-atomic), LC-12, DATA-04, DATA-10. **Files:** `ID/users/users.service.ts:103-291, 384-400, 565-660, 1073-1083`; `ID/security/security.service.ts:513-539`; `ID/auth/auth.service.ts:635-683`.
- **Change:** `Idempotency-Key` on `POST /users` (existing `IdempotencyService`); on Cognito-exists-in-this-tenant with no USER row, adopt and complete (group, row, link) instead of 409; compensate on failure before the invite where possible (`MessageAction:'SUPPRESS'` then send after rows exist); last active TenantAdmin cannot be disabled/deleted/demoted (paginated count); `touchUserLastActive` conditional on `attribute_exists(entityType)`; JIT respects Cognito `Enabled`.

**C5 exit:** invite lifecycle rows of the Test Matrix green in non-prod with SES sandbox addresses (synthetic).

---

# Sprint C6 — Access audit and observability (completion)

### CORE-6.2 · BE/FE · Per-person access timeline
- **Change:** `GET /users/:id/timeline` merges audit rows, invitations, sign-ins (login history), sessions revoked; FE timeline on the Access panel.
### CORE-6.3 · Ops · Metrics, alarms, retention
- **Change:** metrics for provisioning failures, link failures, lifecycle side-effect failures, `SchoolBindingViolation`, `DelegationDenied`, `LifecycleForeignUserSkipped`; alarms on non-zero failure rates; identity log retention raised per owner (audit rows are the durable record).

---

# Sprint C7 — People & access UI consolidation

All tasks FE unless noted; each ships with vitest + Playwright mocked specs per role (Test Matrix §6).

- **CORE-7.1 · Access panel on staff profile** (account status, last sign-in, school roles with source/grantor, Grant login, Resend invite, Suspend, Revoke at school, timeline). Findings LC-08, LC-09, UX-02, UX-09.
- **CORE-7.2 · Users & Access page:** link `/settings/access` in navigation, merge with User Assignments, server pagination, filters by account status and school role, per-school roles visible, role change/deactivate UI (backend routes exist), Assign User with all 9 roles and success/error feedback. Findings UX-07, UX-12.
- **CORE-7.3 · Truthful directory and overview:** KPIs and chips from CORE-3.4; default filter active employment; status filter; terminated rows visually distinct (tone parity with `StaffStatusBadge`); overview breakdown from `employmentType`; remove hard-coded "1 this month"; "need attention" counts people and links to a filtered list. Findings UX-01, UX-05, UX-10, UX-11.
- **CORE-7.4 · Copy and action truthfulness:** Delete → Archive/Terminate with policy-specific consequences; suspend copy matches CORE-2.3; Overview "Add Staff Member" opens the wizard; parent-account toast distinguishes created/reused/failed. Findings UX-03, UX-06, GP-11.
- **CORE-7.5 · Affordances match backend rules:** consume `/users/me/permissions` (CORE-2.2) or a generated matrix from backend defaults; hide write actions the backend refuses; route guards for `/people/*`, `/settings/access`, `/settings/auth-debug` (auth-debug dev-only or TenantAdmin). Findings UX-04, UX-08, SEC-14.
- **CORE-7.6 · Error states:** errors never render as empty/"All clear"/"not found"/defaults. Finding UX-09.
- **CORE-7.7 · Remove booby-traps:** `/people/new` mock wizard (and its PII console log), orphan `EditUserModal`, dead `assignToSchool`. Finding UX-18. (Per CLAUDE.md: deprecation header first if any test imports them, then delete.)
- **CORE-7.8 · Cookie flag:** `Secure` on `edforge-auth`. Finding SEC-14.

**Verification gate:** `npm run dev:shell` visual confirmation of each changed screen per CLAUDE.md route→component rule.

---

# Sprint C8 — Guardian directory (minimum)

### CORE-8.1 · BE · Guardian list/search
- **Finding:** GP-08. **Depends on:** CORE-4.1.
- **Change:** `GET /academics/schools/:schoolId/guardians?search=&linkStatus=` aggregating guardian copies by normalised email/phone (and link rows), returning `{displayName, email(masked per role), phone, students[{id,name,grade}], linkStatus, accountStatus}`; staff school-scope only.
### CORE-8.2 · FE · Guardians page and bidirectional navigation
- People → Guardians list; guardian detail shows linked students (→ student Family tab) and access panel; Family tab links to guardian detail. "Possible duplicate" hint when the same email/phone appears with different link states.
### CORE-8.3 · Decision-gated · Person-level guardian entity (phase 2)
- **Decision:** POL-12 + owner approval of Relationship Model §7.2. Not scheduled until C0 decisions and C8.1 usage show it is needed.

---

# Sprint C9 — Reconciliation and data hygiene (starts in C0; repairs run after C3/C4)

- **CORE-9.1 · Scheduled read-only reconciliation:** `core-iam-reconcile.ts` R1–R12 on a schedule in non-prod, then prod (owner); alarm on new findings.
- **CORE-9.2 · Repair: guardian links** — backfill `GUARDIAN_LINK#` rows from `guardians[].userId`; report `hasPortalAccess && !userId` (#503/#521 population) to operators for re-grant (no automatic account creation). Dry-run default, tenant-tag guarded.
- **CORE-9.3 · Repair: collapsed role rows** (LC-05 victims) — operator-reviewed list from `identity-roles-consistency.ts`; restore grants from staff/guardian sources.
- **CORE-9.4 · Repair: terminated staff with access** (R6) — apply the C3 command to each, owner-approved list.
- **CORE-9.5 · Repair: staff assignments / bridge** (R7/R8).
- **CORE-9.6 · Pagination and concurrency:** DATA-05 single-page reads; DATA-08 version conditions on USER/ROLE/STAFF/STUDENT updates.
- **CORE-9.7 · Deprovision residue:** DATA-09 — deprovisioner also handles Cognito users carrying the tenant claim outside the group, analytics rows and `tenants/<tid>/` objects; smoke check R11.
- **CORE-9.8 · Seeder SETTINGS retry** (DATA-12) and **email normalisation** (DATA-13).
- **CORE-9.9 · Docs:** update ARCHITECTURE.md (Lambda/API-B, actual event consumers); remove account/tenant identifiers from `scripts/cleanup-orphans/README.md` (evidence hygiene).

# Sprint C10 — Accessibility, i18n, responsive
- **CORE-10.1** a11y pass on IAM screens (tabs, `aria-pressed`, labelled icons, dialog semantics, keyboard menus, non-colour status). **CORE-10.2** move IAM strings to i18n (`en`, `ne`). **CORE-10.3** Security/Users pages stack below `md`. **CORE-10.4** malformed class fixes. Findings UX-14…UX-17.

# Sprint C11 — Production gate
- **CORE-11.1** Test Matrix fully green (unit, integration, contract, role-table API smoke, UI mocked specs) in CI.
- **CORE-11.2** Reconciliation R1–R12 zero (or each row dispositioned) in prod for 14 days.
- **CORE-11.3** Security verification report for Core (extend FIN-10.3 template to identity/academics routes; correct its GSI statement).
- **CORE-11.4** Runbook: flags, revocation SLA, invite recovery, portal triage (the GP-01 decision procedure), offboarding checklist.
- **CORE-11.5** Owner sign-off.

---

## Deployment sequencing (compatibility-first)

| Order | Change | Stack | Why first / compatibility |
|---|---|---|---|
| 1 | CH identity guards (H.1, H.4), academics guards (H.5), webhook check (H.7 part) | tenant-template-stack-basic | Pure tightening; no contract change for legitimate callers |
| 2 | FE PATCH fix (H.6) | Vercel FE | Independent |
| 3 | Lifecycle functions (H.3) | controlplane-stack | Independent of service code; forensics first |
| 4 | Internal key rotation (H.7) | tenant-template-stack-basic | All functions in one deploy so no mixed keys |
| 5 | C1 academics client honours `isActive` → then identity role-read restriction (warn→enforce) | tenant-template | Consumer before producer |
| 6 | C1 school binding warn → enforce | tenant-template | Metric must read 0 for 7 days |
| 7 | C1.6 callers off `/internal/*` → route removal | tenant-template → shared-infra | Callers before route removal |
| 8 | C2 grants field (read default) → writers use grants | tenant-template | Old code ignores `grants`; `roles[]` stays authoritative during rollout |
| 9 | C2.4 Cognito pool changes | tenant-template | Check `cdk diff` for **no pool replacement**; MFA optional first, then required for TenantAdmin |
| 10 | C3/C4 new endpoints (handler) → routes | tenant-template → shared-infra | Rule 2 |
| 11 | C4 link rows backfill → `GUARDIAN_LINK_INDEX_READ=on` | script → env flag | Reads switch only after reconciliation shows parity |
| 12 | C5/C7 FE after BE fields exist; `@aibrains/shared-types` publish + pin bumps when FE consumes new schemas | npm → Vercel | Rule 4 |

Every step: local gates → non-prod `cdk diff` review → deploy → role-table smoke → human gate → prod → monitor window. Finance flows (invoices, family ownership via `linked=true`, `FinanceStaffGuard`) are in the smoke set for every C1/C2 deploy.

## What must not change
`checkPermission` semantics; TenantAdmin bypass (until POL-09 says otherwise); FIN-H/FIN-1 controls; finance linked-scope behaviour; school-keyed identity entity keys; #484 school read scoping; the families single-family invariant; existing forensic scripts' contracts.
