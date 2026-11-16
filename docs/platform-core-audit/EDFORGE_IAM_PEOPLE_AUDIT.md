# EdForge Platform Core — Identity, People, Relationships & Access Audit

**Status:** audit artifact. Read-only investigation of `main` (backend `7f5cbe0`, frontend `751f501`, 2026-11-16). No source changes, no PRs, no deployed calls. 

**Evidence standard.** Every code claim cites `file:line` on `main`, re-checked with `grep -n`/`sed -n`. **Runtime status: not verified** — nothing was executed against a deployed environment, so "Confirmed" below means *confirmed in source on `main`*; whether it is live depends on the deployed function versions (see [Current State §0.2](EDFORGE_CORE_CURRENT_STATE.md)). The screenshots and parent-portal PDF referenced in the brief were **not available**; observations attributed to them come from the brief's text.

Paths: `ID/` = `server/application/microservices/identity/src/`, `AC/` = `server/application/microservices/academics/src/`, `FIN/` = `server/application/microservices/finance/src/`, `FE/` = `edforge-saas-frontend/`, `LC/` = `server/lib/bootstrap-template/lambda/tenant-lifecycle/`.

**Classification:** CD confirmed defect · R risk · UX usability gap · MC missing capability · PD product-policy decision · WAD working as designed · UH unverified hypothesis.
**Ownership:** Core (identity + people + portals), Academics, Finance, Shared.

---

## 1. Executive summary

EdForge's Platform Core has a sound **authentication and tenant-isolation foundation** (ID-token-only authorizer, issuer/audience pinned in services, STS `LeadingKeys` on base tables, recent FIN-H hardening) and a reasonable **permission engine** (`checkPermission`). The weaknesses are concentrated in five places:

1. **Authorization gaps around the engine, not in it.** One tenant-wide admin route is callable by any user (SEC-01); Principal delegation ignores whether the Principal's own role is still active and allows unlimited permission overrides (SEC-03); several academics routes rely on `students:view` alone, which Parent and Student roles hold, so they expose whole-school family data (SEC-05/06). The CI authz gate has a blind spot that let SEC-01 through (SEC-02).
2. **Lifecycle transitions do not propagate.** Terminating, deleting or suspending staff never disables the login, ends sessions or demotes a TenantAdmin (LC-01/02); the one endpoint that revokes roles is unreachable from the UI because of a POST/PATCH mismatch (LC-03). Role-sync overwrites multi-role rows, so making a teacher a parent demotes them and terminating a teacher removes their parent access (LC-05). The tenant offboarding function can delete another tenant's user (SEC-04).
3. **Guardians are copies, and "portal access" is three unsynchronised facts.** A badge shows intent, not a link; provisioning is fire-and-forget inside Lambda; the parent lookup reads one DynamoDB page and turns errors into an empty list. The reported "No Children Found" case is best explained by a missing `guardians[].userId` on the student row (GP-01), with a ranked, read-only decision procedure to confirm it.
4. **Operators cannot see the truth.** There is no account state (invited/expired/active/disabled), no resend-invite, no per-recipient delivery record, no access history, no effective-permissions view; the page that manages users is unlinked; the Staff Directory's "all active" and "System Access: Active" are computed from the wrong fields (UX-01/02); role change from the UI always fails (LC-11).

5. **Cross-module isolation leaks sit in Core and Academics, not Finance.** The internal service key is derivable from public data and opens TenantAdmin-context finance webhooks (SEC-15); academics student writes and per-student reads are not bound to the school the guard checked (XM-01/02); several academics reads have no row scope (XM-03). Finance's own controls (FIN-H, FIN-1) are merged and hold.

Counts (deduplicated across six workstreams): **7 High security/isolation defects** (SEC-01, -03, -04, -05, -15, XM-01, XM-03), **9 High lifecycle/portal defects**, ~30 Medium, ~20 Low, 13 product-policy decisions. Also note **XM-07**: CI gates are currently not running (GitHub Actions billing), so the static guardrails cited throughout are local-only today.

**What must remain unchanged:** see [Current State §6](EDFORGE_CORE_CURRENT_STATE.md#6-what-works-and-should-be-preserved).

---

## 2. Finance cross-reference

Before reporting a finding, each was checked against `docs/finance/FINANCE_PRODUCTION_READINESS_PLAN.md` and the code on `main`:

| Finance item | Status on `main` | Relation to this audit |
|---|---|---|
| FIN-H.1 client cannot write `custom:*` | **Merged** (`a1c586f`, #714); CDK test `identity-provider.spec.ts:84-112` | Not re-reported. Owner verification "pending" per go-live checklist §1.1 |
| FIN-H.3 authorizer pins issuer/audience | **Merged**, issuer check defaults to `warn` | SEC-12 notes the `warn` default; decision already owned by Finance checklist |
| FIN-H.4 verified email change / scope by user id | **Merged** (`6acead0`) | — |
| FIN-H.5 self sign-up off | **Merged** (`bfcf656`) | — |
| FIN-1.6/1.8 tenant-group claim check | **Code merged, flag off** (`AUTH_CLAIM_CHECK` unset) | SEC-12; note it would **not** catch SEC-04 (foreign user ends with groups `[A,B]`, tenant `A`) |
| FIN-1.7 tenant-group backfill | Script merged (`identity-backfill-tenant-groups.ts`) | — |
| FIN-1.9 Parent loses `billing:create` | **Merged** (`5c213a6`) | — |
| FIN-1.0/1.1 multi-role finance guard | Merged (finance-staff guard) | LC-05 still affects which role a dual-role user *holds* |
| FIN-1.15 academics honours `schoolId` on student lookup | **Merged, narrow** (`853bb52`; `AC/students/students.service.ts:344-353`) — `GET /students/:id` only | XM-01/02/03 are the sibling routes it did not cover |
| FIN-1.12–1.14 refuse another school's student | Merged; **student-withdrawn webhook not covered** | SEC-15 |
| FIN-1.16 `ACCOUNT_SCHOOL_MISMATCH` | Merged | — |
| FIN-2.25 bulk job outliving operator token | Spike | XM-05 — shared fix owned by Core |
| FIN-10.3 security verification report | **Template unfilled** | XM-07 |
| linked-students scope (`f67e6f6`, `f41e178`) | **Merged**: paginated, user-id only | GP-03 is the *non*-linked parent path used by the portal, which was not changed |

No identity/people PR is open, so no finding below collides with in-flight work. Findings that touch shared auth code (SEC-11, SEC-12) are flagged as coordination items with Finance.

---

## 3. Security & authorization findings

### SEC-01 · `POST /roles/backfill-from-staff` is callable by any authenticated user
- **Domain:** Authorization · **Severity:** High · **Confidence:** High (source) · **Class:** CD · **Owner:** Core
- **Impact:** Any Parent or Student token can trigger a tenant-wide re-sync of role rows from staff records. The sync **re-activates roles an admin revoked** for any staff whose assignment has no `endDate` (termination never sets one), **overwrites manually assigned roles** (e.g. Accountant → Staff, since nothing maps to Accountant) and collapses multi-role rows. Repeatable.
- **Evidence:** `ID/roles/roles.controller.ts:177-190` — class `@UseGuards(JwtAuthGuard)`, method `@RequireGlobalRole('TenantAdmin')` with **no `GlobalRoleGuard`**. The decorator is metadata only (`ID/common/decorators/require-global-role.decorator.ts:15`); the only APP_GUARD is `SessionRevokedGuard` (`ID/identity.module.ts:87`). Service has no internal check (`ID/roles/role-sync.service.ts:344-393`). Route is in the deployed spec (`server/lib/tenant-api-prod.json:15778`). No frontend caller.
- **Expected:** TenantAdmin only (the decorator states the intent); terminated staff skipped.
- **Reproduction (local only):** start identity locally with a Parent token for a seeded tenant; `POST /roles/backfill-from-staff` → 200 `{synced:n}`; observe a previously deactivated ROLE row now `isActive:true`.
- **Correction:** add `@UseGuards(GlobalRoleGuard)`; make the backfill skip `employmentStatus ∉ {active,on_leave}` and preserve `roles[]`. Consider removing the route (one-time migration).
- **Regression tests:** controller guard spec (Parent → 403, TenantAdmin → 200); service spec (terminated staff skipped; multi-role preserved).
- **Deploy:** identity function only (`tenant-template-stack-basic`); no IAM/DDB.

### SEC-02 · The authz-coverage CI gate counts a decorator without its guard as "authorized"
- **Severity:** Medium · **Confidence:** High · **Class:** CD (tooling) · **Owner:** Shared
- **Evidence:** `scripts/audit/authz-coverage.ts:152-168` — `hasAuthzDecorator` alone yields `authz`; the reverse case (guard without decorator) is detected, this one is not. The generated report lists the SEC-01 route as `authz` (`docs/alpha-launch/authz-coverage.generated.md:427`). The allowlist also states `GET /users/:id/roles` and `/:schoolId` are "verified in roles.service" (`scripts/audit/authz-allowlist.txt:57-66`); they are not (SEC-07).
- **Correction:** classify `RequireGlobalRole` without `GlobalRoleGuard` (and `RequirePermission` without `PermissionGuard`) as `authn-only` with a note; add a self-test case. A scan of identity/academics/finance found SEC-01 as the only current instance.
- **Tests:** `authz-coverage.spec.ts` new fixture.

### SEC-03 · Principal delegation ignores the assigner's own active/expiry state, target seniority and override scope
- **Severity:** High · **Confidence:** High · **Class:** CD · **Owner:** Core
- **Impact:** (a) A Principal whose role was deactivated or expired, or whose user was soft-deleted, can still assign roles and can **re-activate their own Principal row** with `PATCH {isActive:true}` until their token expires. (b) A Principal can demote, expire or deactivate a fellow Principal. (c) A Principal can grant themselves or any subordinate arbitrary `permissionOverrides`, including `{resource:'*', action:'manage', effect:'allow'}`, defeating the seniority model and the invariant "no school role may manage system settings" (`ID/roles/permission-matrix.spec.ts:187`). Overrides changes are not audited (DATA-01).
- **Evidence:** assigner check `assignerRole.role !== 'Principal'` only, at `ID/roles/roles.service.ts:81, 315, 435, 521` — no `isActive`/`expiresAt`. `updateRole` accepts `isActive` (`:360-368`) and overrides (`:355-358`); seniority checked only for the *new* role (`:320-329`, `:435-446`); `deactivateRole` has no seniority check (`:505-541`). Override schema accepts any resource string incl. `*` (`packages/shared-types/src/schemas/identity/role.schema.ts:47-53`). Roster read uses `getRole`, which ignores `isActive` (`ID/schools/school-users.controller.ts:52-64`, `roles.service.ts:266-284`).
- **Expected:** delegation only by an active, unexpired Principal; no self-targeting; target's current role strictly junior; overrides restricted to TenantAdmin or to a subset of the assigner's own effective permissions.
- **Reproduction (unit):** in `roles.service.spec.ts` harness, assigner row `{role:'Principal', isActive:false}` → `assignRole(...Teacher)` currently resolves; `updateRole(self, {isActive:true})` resolves; `updateRole(peerPrincipal, {isActive:false})` resolves; `updateRole(teacher, {permissionOverrides:[{resource:'*',action:'manage',effect:'allow'}]})` resolves.
- **Correction:** shared `assertCanDelegate(assigner, target, change)` used by all four mutators. **Tests:** one case per hole above. **Deploy:** identity only.

### SEC-04 · Tenant provisioning adopts another tenant's user; offboarding then deletes it
- **Severity:** High · **Confidence:** High (code path; trigger needs email reuse) · **Class:** CD · **Owner:** Core (controlplane-stack)
- **Impact:** Onboarding tenant B with an admin email that already belongs to a tenant-A user reports success but creates **no admin for B** (the user's `custom:tenantId` stays A) and adds A's user to B's group. Offboarding B deletes **every** member of B's group, so A's user's Cognito account is permanently deleted. Reusing one's own email for a test tenant is a common operator habit; the `internal-dev` tag passes the default-deny gate.
- **Evidence:** `LC/provisioner.ts:110-111` (`UsernameExistsException` → `'exists'`), `:180-182` (`AdminAddUserToGroup` regardless); `LC/deprovisioner.ts:91-110` (delete every group member, no tenant check). Shared pool, username = lower-cased email (`sbt-lifecycle.ts:133-136`). Existing detector: `scripts/operations/identity-claims-forensics.ts` reports `IN_OTHER_TENANT_GROUP`.
- **Expected:** a tenant's lifecycle functions only create or delete users whose `custom:tenantId` is that tenant.
- **Reproduction:** unit — `provisioner.spec.ts` with Cognito mock throwing `UsernameExistsException` and `AdminGetUser` returning `custom:tenantId=A`: today the handler adds to group B and emits success. `deprovisioner.spec.ts` with a group member whose `custom:tenantId=A`: today it is deleted.
- **Correction:** provisioner: on `exists`, `AdminGetUser` and raise `PermanentFailure` when tenant differs; deprovisioner: skip and alert on foreign users. **Pre-deploy read-only check:** run claims forensics in both environments for `IN_OTHER_TENANT_GROUP` before offboarding any tenant.
- **Deploy:** `controlplane-stack` (lifecycle functions). **Interim operational control:** do not offboard any tenant until the forensics check is clean.

### SEC-05 · Family and sibling routes have no row-level scope
- **Severity:** High · **Confidence:** High · **Class:** CD · **Owner:** Academics (Core data)
- **Impact:** Any Parent, Student or Teacher at a school can list **every family group** at that school (primary-contact name, phone, email, notes), list members (student ids and names), and read **any student's siblings** with grade and status. A guardian removed from a student but still holding the Parent role keeps this access.
- **Evidence:** `AC/families/families.controller.ts:67-125, 142-144, 239-254` — `PermissionGuard` + `students:view` only. Default `students:view` held by Student (`ID/common/entities/role-assignment.entity.ts:241`) and Parent (`:254`). `FamiliesService` never calls `DataScopeService` (`AC/families/families.service.ts:111-165, 420-490`). Flag on: `server/service-info.txt:178`.
- **Expected:** family list/members — staff with school scope only; `students/:id/family` — staff in scope, or the student themself / a linked guardian, subject to the sibling-visibility decision (POL-04).
- **Reproduction (local):** Parent token at school S → `GET /academics/schools/S/families` → 200 with all families.
- **Correction:** apply `resolveScope` (staff-only for list endpoints; student-scoped for `/students/:id/family`). **Tests:** controller/service specs per role. **Deploy:** academics function.

### SEC-06 · `GET /academics/students/:id/sections` and `/timeline` are unscoped
- **Severity:** Medium · **Confidence:** High · **Class:** CD · **Owner:** Academics
- **Evidence:** `AC/students/students.controller.ts:552-565` → `section-enrollment.service.ts:391-409` (tenant-wide GSI2, no scope); `AC/students/student-timeline.controller.ts:45-70`. Student UUIDs leak via SEC-05, so the two chain.
- **Correction/tests:** as SEC-05. See also XM-03 (enrollment export, check-duplicate) and the cross-tenant aspect of the timeline's bare-`studentId` GSI2 key.

### SEC-07 · Any tenant user can read anyone's role assignments
- **Severity:** Medium · **Confidence:** High · **Class:** CD · **Owner:** Core
- **Evidence:** `ID/roles/roles.controller.ts:63-90` (`GET /users/:id/roles`, `GET /users/:id/roles/:schoolId`), no self-or-admin check in `roles.service.ts:224-284`. Reveals global role, school roles and overrides of any user.
- **Correction:** self, TenantAdmin, or active Principal at that school. Note academics' internal role lookup uses this route with the caller's token for *self*, so restricting to self+admin is compatible.

### SEC-08 · Reporting snapshot (IEMIS) list/read/download open to any tenant user
- **Severity:** Medium (content-dependent) · **Confidence:** High (authz) / Low (impact) · **Class:** CD · **Owner:** Core
- **Evidence:** `ID/external-reporting/reporting-snapshot.controller.ts:108-163` — `GET`, `GET :id`, `GET :id/download` have no role guard (writes carry `GlobalRoleGuard` at `:64, 87, 169`). The service validates "per-student fields during generation" (`reporting-snapshot.service.ts:295`), so CSVs likely contain student-level rows. Allowlisted as a "tenant-scoped reference read" despite the #484 caution.
- **Correction:** TenantAdmin or `iemis` permission at the snapshot's school.

### SEC-09 · Revoked school roles still produce academics data scopes
- **Severity:** Medium · **Confidence:** High (code) · **Class:** CD · **Owner:** Core ↔ Academics
- **Evidence:** `RolesService.getRole` returns the row regardless of `isActive`/`expiresAt` (`ID/roles/roles.service.ts:266-284`); academics `getUserRole` reads `.role` only (`AC/common/services/identity-client.service.ts:762-766`) and `DataScopeService` maps it to a scope (`data-scope.service.ts:122-155`), cached 3–5 min. Routes with `PermissionGuard` are protected by `checkPermission`; routes relying on scope alone are not.
- **Correction:** filter inactive/expired in `getRole` (or a dedicated `getActiveRole`). **Coordination:** academics + finance both call this.

### SEC-10 · Disable, delete and demotion do not end access promptly
- **Severity:** Medium · **Confidence:** High · **Class:** R/CD · **Owner:** Shared (libs/auth) — coordinate with Finance
- **Evidence:** `deleteUser` and `PATCH /users/:id {status}` never call `invalidateAllUserSessions` (`ID/users/users.service.ts:384-400, 565-660`), though its doc says it is used on deactivation (`ID/auth/auth.service.ts:776`). TenantAdmin is decided from the JWT only; `verifyDynamoRole` (`ID/common/guards/permission.guard.ts:101-117`) is not used by any route. ID tokens live 60 min (Cognito default; no `idTokenValidity` in CDK). Permission decisions cached 5 min in academics/finance. Admin revoke via `/users/:id/security/sessions/revoke-all` does not sign out a non-self target (`ID/security/security.service.ts:819-845`) while `/sessions/user/:id/revoke-all` does (`ID/sessions/sessions.service.ts:310-390`).
- **UI:** suspend/deactivate copy promises "immediately revoke all access and active sessions" (`FE/apps/shell/src/pages/settings/people.tsx:206-211`).
- **Correction:** single `revokeAccess(userId, reason)` (Cognito disable + global sign-out + session rows), called from every disable/delete/terminate path; shorten ID-token validity (policy POL-09); enable `verifyDynamoRole` or a status/epoch check on admin-sensitive routes.

### SEC-11 · Cognito hardening gaps; in-app change-password and MFA cannot work
- **Severity:** Medium · **Confidence:** High (code) · **Class:** CD/R · **Owner:** Core
- **Evidence:** no `mfa` on the pool, implicit grant enabled, `USER_PASSWORD_AUTH` on, threat protection off, default token lifetimes, a placeholder `phone_number` on every tenant admin (`server/lib/tenant-template/identity-provider.ts:60-253`; `LC/provisioner.ts:101`). Backend change-password and TOTP pass the **ID token** as Cognito `AccessToken` (`ID/security/security.service.ts:211-215, 262-264, 304-317`), which Cognito rejects; error mapped to "Current password is incorrect". Backup codes generated, never stored (`:1217-1224`). Dead public `POST /auth/login` uses a flow the client disallows (`ID/auth/auth.service.ts:76-84`).
- **Correction:** use Amplify client APIs for password/MFA or accept an access token explicitly; enable optional TOTP and require it for TenantAdmin (POL-09); disable implicit grant; set explicit token validity; remove dead login.

### SEC-12 · Authorizer issuer check `warn`; tenant-group claim check off
- **Severity:** Low-Medium · **Class:** PD · **Owner:** Shared — **already tracked** by the Finance go-live checklist (`docs/operations/finance-go-live-checklist.md:88-89`). Not duplicated in the Core plan beyond a dependency note.

### SEC-13 · Staff HR records readable by any staff-type role at any school
- **Severity:** Medium · **Class:** PD/R · **Owner:** Core
- **Evidence:** `ID/common/guards/staff-read.guard.ts:28-81` — any staff role at any school reads tenant-wide staff list, birth dates, addresses, employment history with termination notes, leave and credentials. Decision POL-03.

### SEC-14 · Debug and client-side surfaces
- **Severity:** Low · **Class:** CD/R · **Owner:** Core (FE)
- `/settings/auth-debug` renders and copies raw ID/access tokens for any signed-in user (`FE/apps/shell/src/pages/settings/auth-debug.tsx:310-357`, route `router.tsx:570-574`; only the nav item is hidden). `edforge-auth` cookie (user, roles) set without `Secure` (`FE/apps/shell/src/stores/auth.store.ts:226`). `/people/new` mock wizard `console.log`s person data (`FE/apps/people/src/routes/new.tsx:83-95`).

---

## 4. Lifecycle findings (accounts, staff, roles)

### LC-01 · Ending employment never ends platform access
- **Severity:** High (Critical where the person is a TenantAdmin) · **Confidence:** High · **Class:** CD · **Owner:** Core
- **Impact:** A terminated, resigned or retired staff member keeps a working login and live sessions; if a TenantAdmin, full tenant access is unaffected because every guard short-circuits on the JWT global role. This is the screenshot's "Terminated + System Access Active" — and the chip is *accurate*.
- **Evidence:** `ID/staff/staff.service.ts:553-648` (`updateEmploymentStatus`): sets `status:inactive`, calls `deactivateAllRoleAssignments` in a `.catch` (`:615-622`); no `AdminDisableUser`, no USER status change, no global sign-out, no global-role change, STAFF_ASSIGNMENT rows stay `active`, embedded assignments get no `endDate`. `effectiveDate` ignored (future-dated termination revokes now). `suspended`/`on_leave` change nothing. TenantAdmin bypass: `ID/common/guards/staff-read.guard.ts:52-54`, `roles.service.ts:550-553`. `StaffStatusChanged` has no consumer.
- **Expected:** owner-defined termination policy (POL-02) applied atomically across STAFF, roles, account and sessions, with Parent access preserved where legitimate.
- **Reproduction (local):** TenantAdmin staff with `userId`; `PATCH /staff/:id/employment-status {terminated}`; the same token still calls `GET /users` → 200.
- **Correction:** one server-side lifecycle command (Readiness Plan E3).

### LC-02 · `DELETE /staff/:id` is a silent soft-terminate that keeps every role
- **Severity:** High · **Class:** CD · **Owner:** Core
- **Evidence:** `ID/staff/staff.service.ts:765-795` sets `status:inactive, employmentStatus:terminated` only — no role deactivation, history, event, `updatedBy`. List endpoints don't filter `status`, so the row returns as "Terminated". Dialog says "permanently delete … remove all their data and access" (`FE/packages/i18n/src/locales/en/people.json:432`).
- **Correction:** route delete through the lifecycle command or block delete while a login exists; fix copy (POL-07).

### LC-03 · "Update employment status" in the UI always fails (POST vs PATCH)
- **Severity:** High · **Confidence:** High (static) · **Class:** CD · **Owner:** Core (FE)
- **Evidence:** `FE/apps/people/src/services/staff.service.ts:207-213` uses `apiPost`; backend `@Patch(':staffId/employment-status')` (`ID/staff/staff.controller.ts:237`); spec lists only `patch` for the path. Expected API GW response: 403 "Missing Authentication Token" → global "Access Denied" toast. No MSW/e2e mock of the route.
- **Consequence:** the only endpoint that writes employment history and deactivates roles is unreachable; operators use the Edit modal (LC-04) or Delete (LC-02).
- **Correction:** `apiPatch`; fix query-key invalidation (`FE/apps/people/src/hooks/useStaff.ts:265-269` vs `detail.tsx:1521`, `staff.tsx:179`); add a contract test.

### LC-04 · `PATCH /staff/:id` writes employment status raw and silently ignores role/email/hireDate/userId
- **Severity:** High · **Class:** CD · **Owner:** Core
- **Evidence:** `ID/staff/staff.service.ts:449-457` (whitelist excludes `role`, `email`, `employmentType`, `hireDate`, `userId` though the schema allows them, `packages/shared-types/src/schemas/identity/staff.schema.ts:274-282`); `:494-513` writes `status`, `employmentStatus`, `terminationDate/Reason` with no history or revocation. UI shows a success toast after a dropped role change (`FE/apps/people/src/components/staff/EditStaffModal.tsx:233-248`).
- **Correction:** remove lifecycle fields from the generic PATCH; return 400 for unsupported fields.

### LC-05 · Role-sync overwrites multi-role rows: parent grant demotes staff; termination removes parent access
- **Severity:** High · **Confidence:** High · **Class:** CD · **Owner:** Core
- **Impact:** A Teacher/Principal whose child attends their school becomes **Parent-only** there when portal access is granted (common in small PABSON schools). A parent later hired as staff loses Parent. Terminating a teacher who is also a parent deactivates the shared row, removing parent access. A row reactivated as Parent keeps old staff `permissionOverrides`.
- **Evidence:** `ID/roles/role-sync.service.ts:66-86, 159-185` (`SET #role`, `roles[]` untouched); `effectiveSchoolRoles` distrusts `roles[]` lacking `role` (`ID/common/entities/role-assignment.entity.ts:105-108`); `createParentAccount`/`createStudentAccount` call it on conflict (`ID/users/users.service.ts:1164-1307`); `deactivateAllRoleAssignments` has no role filter (`role-sync.service.ts:297-303`); reactivation keeps overrides (`:89-120, 187-216`). Correct semantics already exist in `RolesService.assignRole` (`roles.service.ts:108-161`). `scripts/operations/identity-roles-consistency.ts` detects resulting rows.
- **Correction:** grant-source aware role rows (Relationship Model §7.3) or, minimally, role-sync append/remove within `roles[]`; clear overrides on reactivation.

### LC-06 · Assignments and rehire resurrect or strand access inconsistently
- **Severity:** Medium · **Class:** CD · **Owner:** Core
- **Evidence:** `createAssignment` doesn't check `employmentStatus` and reactivates role rows (`ID/staff/staff-assignment.service.ts:58-154`); role edit on an ended assignment re-activates (`:373-386`); `PATCH …/assignments/:id {assignmentStatus:'ended'}` bypasses role deactivation (`:313-325`); primary switch doesn't demote the old primary (`:130-142`); rehire leaves `status:inactive`, termination fields set, roles off (`staff.service.ts:587-622`).

### LC-07 · Staff + login wizard discards operator data
- **Severity:** High · **Class:** CD · **Owner:** Core
- **Evidence:** `POST /staff/with-user` → `createUser` auto-creates a reduced STAFF row (`staffUniqueId: userId`, `employmentType:'full_time'`, `hireDate: now`; `ID/users/users.service.ts:205-249`); controller returns that row (`ID/staff/staff.controller.ts:107-122`). Lost: Ed-Fi employee number, hire date, type, title, demographics, addresses, emergency contacts, IEMIS fields. Neither `staffUniqueId` nor `hireDate` is editable afterwards. Conflicts become 500 echoing the message (`:143-149`). GSI-lag can create a duplicate STAFF row (fallback `createStaff`, `:132-137`).
- **Correction:** create STAFF from the full DTO, then the user, then link; 409 on conflict.

### LC-08 · No way to give an existing staff member a login (or to link one)
- **Severity:** High (product) · **Class:** MC · **Owner:** Core
- **Evidence:** no endpoint sets `STAFF.userId` after creation (`updateStaff` ignores `userId`); `POST /users` with the staff email creates an unlinked user. The Directory raises "N staff have no system access … create their user accounts from the directory" (`FE/packages/i18n/src/locales/en/people.json:57`) with no such action. `User.staffId` back-link written only in `createUser` (`users.service.ts:225-233`); academics Teacher scope reads `User.staffId` (`AC/common/services/identity-client.service.ts:605-616`), so teachers linked any other way get an empty scope.

### LC-09 · Invitation lifecycle is invisible and unrecoverable
- **Severity:** Medium-High · **Class:** MC/CD · **Owner:** Core
- **Evidence:** no invitation fields on USER (`ID/common/entities/user.entity.ts`); Cognito `UserStatus` read and only logged (`ID/auth/auth.service.ts:634, 744`); no `MessageAction:'RESEND'`/`AdminResetUserPassword` anywhere (backend or frontend; resend removed per `FE/apps/shell/src/pages/settings/people.tsx:453-455`); temp password expires after 7 days, and a `FORCE_CHANGE_PASSWORD` user cannot use ForgotPassword — **stuck until a console action**. SES publishes aggregate metrics only (`server/lib/shared-infra/email-identity.ts:125-153`); suppressed/bounced addresses fail silently. `createUser` non-atomic, no compensation, retry → 409 (`users.service.ts:103-291`). Admin-asserted `email_verified:true` (`:141`) and optional admin-chosen temporary password (POL-10).
- **Highest confirmation the system can expose today:** "Cognito user created" (implicitly, via the USER row) and "has signed in at least once" (`lastLoginAt`). It **cannot** show queued/accepted/delivered/bounced/expired.
- **Correction:** Readiness Plan E2.

### LC-10 · `USER.status` never leaves `pending`
- **Severity:** Low-Medium · **Class:** CD · **Owner:** Core
- **Evidence:** set at `ID/users/users.service.ts:187`; first sign-in path (`POST /users/:id/security/sessions` → `touchUserLastActive`, `ID/security/security.service.ts:513-539`) updates `lastLoginAt` only. UI shows "Invited"/"Pending" next to "Last active 2h ago". Last-admin query filters `status='active'` (`users.service.ts:1073-1083`).

### LC-11 · Global role change from the UI always fails
- **Severity:** Medium-High · **Confidence:** High · **Class:** CD · **Owner:** Core (FE↔shared-types)
- **Evidence:** FE `changeGlobalRole` sends `{ newRole }` with `'TenantAdmin'|'StandardUser'` (`FE/apps/shell/src/services/users.service.ts:455-460`, type `FE/packages/types/src/auth.ts:10`); backend validates `{ globalRole: 'TenantAdmin'|'TenantUser' }` (`packages/shared-types/src/schemas/identity/role.schema.ts:140-142`, `ID/users/users.controller.ts:279-284`). Bulk change uses the same call. "Standard User" filter sends `globalRole=StandardUser`, never matching. Onboarding invite omits `globalRole` (`FE/apps/shell/src/components/onboarding/steps/InviteTeamStep.tsx:67-73`).
- **Correction:** align FE enum to `TenantUser`; contract test parsing FE payloads with shared-types schemas.

### LC-12 · No last-admin protection on delete/disable; admin can disable self
- **Severity:** Low-Medium · **Class:** CD · **Evidence:** `ID/users/users.controller.ts:292-340`, `users.service.ts:384-400, 565-660`.

### LC-13 · Transfer leaves portal roles and family at the old school; can overwrite history
- **Severity:** Medium · **Class:** CD · **Owner:** Academics ↔ Core
- **Evidence:** `AC/enrollment/enrollment.service.ts:902-1047`: moves `primarySchoolId`/`gsi1pk`; destination `PutItem` unconditional (`:998`) overwrites an earlier same-year row; no identity consumer of `StudentTransferred`; Parent/Student roles stay at old school (parent gets `[]` there and 403 at the new school); FAMILY_MEMBER stays in the old school's family.

### LC-14 · Removing a guardian, withdrawing or deleting a student revokes nothing
- **Severity:** Medium · **Class:** R/PD · **Owner:** Academics ↔ Core
- **Evidence:** guardian removal = array replacement (`AC/students/students.service.ts:676-698`); `deleteStudent` sets `status:inactive` (`:915-924`) and its active-section guard uses `Limit:1` + filter, which can be bypassed (`:897-907`). Account, Parent role and portal visibility persist (POL-05).

---

## 5. Guardian, family & portal findings

### GP-01 · Parent portal "No Children Found" — root cause analysis (Phase 6)

**Classification:** *Inconsistent or incomplete relationship data* + *identity linking issue* (most likely), with contributing *API filtering* (single page, error→empty) and *frontend handling* (conflated empty state) defects. **Not** caused by a Pending-status filter. **Final classification for the specific case: Unresolved pending read-only evidence**, with a ranked hypothesis and a decision procedure below.

**How the portal resolves children (traced):** `ParentPortalLayout` → `useParentChildren` (`FE/apps/shell/src/hooks/useParentChildren.ts:30-46`, enabled only if `assignments[activeSchoolId] === 'Parent'`) → `GET /academics/students?schoolId=<active>&limit=50` → `PermissionGuard students:view` (`AC/common/guards/permission.guard.ts:83-125`) → `StudentsService.listStudents` → `DataScopeService.resolveScope` → identity `GET /users/{sub}/roles/{schoolId}` (cached 3 min incl. negatives) → `resolveParentScope` (`AC/common/services/data-scope.service.ts:317-356`): **one** GSI1 Query of the school partition (Limit 1000, also 1 MB cap, no pagination), keep students where `guardians.some(g => g.userId === sub)`; any error → `studentIds: []`; result cached 5 min, never invalidated. Empty → 200 `{items:[]}` (`students.service.ts:425-428`). FE renders "No Children Found" for **error or empty**, and also when the role is not Parent (no request sent) (`ParentPortalLayout.tsx:65-84`).

**What the admin sees, by contrast:** TenantAdmin bypasses scope and reads the same GSI1 partition; the Family tab shows `guardian.email` and a **"Portal Access" badge = `guardian.hasPortalAccess`** (`FE/apps/academics/src/components/students/profile/FamilyTab.tsx:91-96`) plus a **Grant button shown for any guardian with an email** (`:184-200`). The actual link `guardian.userId` is stripped from every response (`AC/common/mappers/student.mapper.ts:326-358`). So the admin view **cannot** show whether the parent is linked.

**"Pending":** academics writes `status:'pending'` on create until first enrollment (`students.service.ts:282`; `enrollment.service.ts:219-223`). The portal path applies **no status filter** (`students.service.ts:431-449, 466-469`). Identity `USER.status` is also always `pending` (LC-10). Either way it does not hide a child. It is, however, consistent with the student having been created through the wizard path that provisions guardians fire-and-forget.

**Discriminating inference.** The student's own portal lookup (`resolveStudentScope`) runs the same single-page GSI1 query on the same school. If the student's portal loads their own record, the record is on page 1 and in the Golden Gate partition, which rules out truncation and school mismatch for this case. The remaining difference is the match predicate (guardian `userId`).

**Ranked causes**

| Rank | Cause | Likelihood | Code paths that produce it | Read-only check |
|---|---|---|---|---|
| 1 | `guardians[i].userId` absent on the Golden Gate student row | **High** | (a) create-path provisioning partially ran — fire-and-forget under Lambda (`students.service.ts:308-317`; `AC/lambda.ts:47-50`); (b) `createParentAccount` 403 for non-TenantAdmin creator or `null` on 409 → link skipped (`identity-client.service.ts:1047-1050`, `students.service.ts:2028-2045`); (c) historic #503 wipe, never repaired; (d) historic #521 silent no-match; (e) account made via Settings → Users + Parent role (no link ever); (f) RMW race between guardian edit and link (`:1966-1975` vs `:737-745`) | `GetItem` academics `STUDENT#<id>`: `guardians[].userId`, `hasPortalAccess`, `version`, `createdAt`, `updatedAt`, `updatedBy`. Absent ⇒ confirmed. `version:1 && updatedAt==createdAt` ⇒ (a)/(b). |
| 2 | `userId` present but ≠ parent's `sub` | Medium-Low | Cognito user deleted and re-created; federated sign-in as a different user | Decode the parent's ID token (`sub`) in the browser; compare. Identity GSI1 `EMAIL#<email>` → `userId`. |
| 3 | Stale cached empty scope | Low-Medium, transient | Parent opened the portal before linking; server 5 min, browser 10 min | Reload ≥15 min later in a fresh tab. |
| 4 | First-page truncation | Low here | school > ~1 MB of student items | GSI1 Query, check `LastEvaluatedKey` position. |
| 5 | School/tenant context mismatch | Low | grant while another school active; transfer | Network tab `schoolId` vs `primarySchoolId` vs role row `schoolId`. |
| 6 | Swallowed scope error | Low | throttling / credential vending | Academics log `Parent scope resolution failed for <sub>`. |
| 7 | Role at Golden Gate not `Parent` | Very low (a request was observed) | shared guardian/student email → Student role; staff role | Identity `USER#<sub>#ROLE#<GG>` `role`. |

**Single API discriminator:** with the parent's token, `GET /academics/students?schoolId=<GG>&linked=true` (paginated, user-id match, `data-scope.service.ts:193-231`). Child returned ⇒ the link exists and the portal path is at fault (rank 3/4/6). Still empty ⇒ rank 1/2.

**Minimal reproduction of the code defect behind rank 1 (deterministic, local):** sign in as a **Principal** of school S; register a student with guardian `{email, hasPortalAccess:true}` → `POST /users/parent-accounts` returns 403 (TenantAdmin-only, `ID/users/users.controller.ts:81-91`) → log `Failed to provision portal account…` → row stores `hasPortalAccess:true` with no `userId` → Family tab shows "Portal Access". Unit form: stub `identityClient.createParentAccount` → `null`; assert the stored guardian has `hasPortalAccess:true` and the link update is never called.

**Remediation of the incident** requires a deployed write (Grant Portal Access as TenantAdmin with Golden Gate active) and therefore **owner approval** — see Test Matrix gated case G-RUN-01. Do not mutate the parent/student/guardian records during investigation.

### GP-02 · `hasPortalAccess` is persisted from client intent before any account exists
- **Severity:** High · **Class:** CD · **Owner:** Academics ↔ Core
- **Evidence:** `AC/students/students.service.ts:222-228` (`hasPortalAccess: g.hasPortalAccess ?? false`), `:695` (new guardian on update keeps client value, never provisioned); nothing ever clears it; contradicts the #503 principle (`students.service.guardianMerge.spec.ts:175-191`). Generators of orphan flags: every portal-enabled student created by a Principal/VP (403), every 409 (email in another tenant), every guardian added via PATCH.

### GP-03 · Portal provisioning is fire-and-forget inside a Lambda runtime
- **Severity:** High · **Confidence:** Medium-High · **Class:** CD · **Owner:** Academics
- **Evidence:** `students.service.ts:308-317` (not awaited); `AC/lambda.ts:47-50` (serverless-express); `libs/common-utils/src/runtime.ts:6-8` ("frozen between invocations"); IEMIS import already moved to SQS for this reason (`AC/students/academics-jobs-dispatcher.service.ts:8-12`).

### GP-04 · Parent and student scopes read only the first DynamoDB page; errors become empty
- **Severity:** High · **Class:** CD · **Owner:** Academics
- **Evidence:** `data-scope.service.ts:317-356` and `:375-385` single `queryGSI`; `dynamodb-client.service.ts:252-318` issues one `QueryCommand`; errors → `[]` (`:351-355`). The linked variant paginates (`:193-231`) and is what Finance uses — so **fees and portal can disagree** in larger schools.

### GP-05 · Grant/create gated on `students:edit/create` while account creation is TenantAdmin-only
- **Severity:** Medium · **Class:** CD · **Owner:** Core ↔ Academics · **Decision:** POL-08 (should Principals grant portal access?)
- **Evidence:** `ID/users/users.controller.ts:81-101`; Principal holds `students:*` (`role-assignment.entity.ts:156-195`); FE shows Grant to Principal (`FE/apps/academics/src/routes/students/$studentId.tsx:284-299`).

### GP-06 · Portal entry uses the primary role only — staff who are parents cannot reach the parent portal
- **Severity:** Medium · **Class:** CD · **Owner:** Core (FE)
- **Evidence:** `useParentChildren.ts:32`, `useStudentIdentity.ts:31-33`, `useSidebarModule.ts:85-90` read `assignments[school]` (primary) instead of `schoolRoles[school]`. Backend `DataScopeService` likewise resolves from the single primary role (`data-scope.service.ts:132-155`).

### GP-07 · Link state is invisible; no repair for #503/#521 victims
- **Severity:** High (operability) · **Class:** MC · **Owner:** Academics
- **Evidence:** `guardian.userId` never returned (`student.mapper.ts:326-358`); no migration references #503/#521. Operators cannot tell linked from unlinked guardians; triage requires raw DynamoDB reads.

### GP-08 · No guardian entity, directory, dedupe or derived siblings
- **Severity:** Medium-High (operations) · **Class:** MC · **Owner:** Academics/Core
- **Evidence:** embedded copies (`student.entity.ts:70-71, 186-202`); no GSI on guardian attributes; student search ignores guardian fields (`AC/students/student-search.ts:13-24`); the people MFE guardian wizard searches hard-coded mock data (`FE/apps/people/src/components/steps/GuardianLinkingStep.tsx:46`) and submits nothing (`FE/apps/people/src/routes/new.tsx:84-93`). Missing semantics: legal guardian flag, financially responsible, lives-with, custody/no-contact, effective dates. Family groups are unrelated to guardians.

### GP-09 · Student portal shows no family or siblings
- **Class:** WAD / PD (POL-04). No hook calls `/students/:id/family`; no UI. Do **not** expose siblings to students without the policy decision.

### GP-10 · Student email at registration silently creates a minor's login and sends an invite
- **Severity:** Medium · **Class:** PD/R · **Evidence:** `AC/students/students.service.ts:2048-2070`; UI copy "Optional for students" only (`FE/apps/academics/src/components/students/registration/steps/ContactInfoStep.tsx:64-70`). POL-06.

### GP-11 · Smaller portal defects
- Portal expects `gradeLevel`/`enrollmentStatus`, API sends `currentGradeLevel`/`status` (`useParentChildren.ts:14-23` vs `student.mapper.ts:54-64`) — Low.
- `link-guardian` accepts an unvalidated `userId` and doesn't compare URL school with `student.primarySchoolId` (`AC/students/students.controller.ts:628-634`, `students.service.ts:1921-1981`) — Medium, UH (another layer may block).
- "Parent portal account created successfully" also shown when an existing account was reused (no invite) or the Parent role failed silently (`ID/users/users.service.ts:1184-1215`; `FE/apps/academics/src/hooks/useStudents.ts:522`) — Medium.
- Identity comment claims an academics consumer of `UserCreated` links guardians; none exists (`users.service.ts:1162, 1217`) — Low (doc).
- Guardian email logged in clear (`students.service.ts:2038, 2043`) — Low.

---

## 6. Operator UX & product findings (summary; detail in the UX assessment)

| ID | Finding | Sev | Class | Key evidence |
|---|---|---|---|---|
| UX-01 | Staff Directory "Total Staff · all active" is a raw count of the first 20 loaded rows; "all active" is a hard-coded label; terminated rows counted | Medium | CD | `FE/apps/people/src/routes/staff.tsx:240-313`; `useStaff.ts:71-88`; `people.json:150` |
| UX-02 | "System/Platform Access: Active" = `!!staff.userId`; never reflects disabled/pending/deleted | Medium-High | CD | `StaffTable.tsx:189-196`; `AccessChip.tsx:10-19`; `detail.tsx:630-655` |
| UX-03 | Delete dialogs promise permanent deletion and access removal; bulk copy differs | High | CD | `people.json:432, 119` |
| UX-04 | Write actions shown to roles the backend rejects (Principal sees add/edit staff, assign, credentials, leave, grant portal) | Medium | CD | client matrix `FE/packages/abac/src/permissions.ts:158` vs `ID/staff/staff.controller.ts:73-271` |
| UX-05 | People Overview "Employment type" built from employment status; hard-coded "1 this month"; "Active Teachers" ignores status; synthesised activity | Medium | CD | `FE/apps/people/src/routes/overview.tsx:83-86, 112-133, 172-180` |
| UX-06 | Two "Add Staff Member" buttons do different things (Overview → user-only Quick Add) | Medium | CD | `overview.tsx:230-235, 372`; `CreateUserModal.tsx:80-82` |
| UX-07 | User Accounts (`/settings/access`) has no inbound link; reachable Security Policies page caps at 100 users, shows only the global role, offers only "Copy email" | Medium | UX | `FE/apps/shell/src/router.tsx:555-559`; `rbac-security.tsx:437-441, 520-529` |
| UX-08 | Roles & Permissions matrix is a static client copy that diverges from backend defaults; 5 of 9 actions; misleading coverage % | Medium | CD | `rbac-security.tsx:48, 81-86, 252`; vs `role-assignment.entity.ts:155-265` |
| UX-09 | Errors rendered as empty/"All clear"/"not found"/"MFA Not Enabled·Never" | Medium | CD | `staff.tsx:261`; `detail.tsx:667-703, 1585-1605`; `rbac-security.tsx:603-608` |
| UX-10 | "need attention" counts signals not staff; colour-only severity; un-actionable "no system access" | Medium | UX | `FE/packages/ui/src/components/header-zone/AttentionCorner.tsx:141-146, 223-237` |
| UX-11 | Directory = primary-school staff only; no employment-status filter; `departmentId` filter ignored server-side | Medium | UX/CD | `ID/staff/staff.service.ts:360-363`; `staff.tsx:76-79` |
| UX-12 | Assign User modal offers 6 of 9 roles, no success/error feedback; no UI to change/deactivate a school role; no per-user role view | Medium | CD/MC | `FE/apps/shell/src/components/modals/AssignUserModal.tsx:17-24, 52-68` |
| UX-13 | Three role vocabularies; six spellings of the global role; raw enums in header/toasts | Medium | UX | `Header.tsx:264`; `useUsers.ts:62, 78` |
| UX-14 | Accessibility: tabs, toggles, matrix cells, menus, modals lack roles/names/state; colour-only selection | Medium | CD | `rbac-security.tsx:152-216, 664-689`; `people.tsx:142-156, 305-311`; `detail.tsx:237-243` |
| UX-15 | Hard-coded English on IAM screens despite `ne` locale | Medium | UX | `rbac-security.tsx`, `people.tsx`, `AccessChip.tsx`, `detail.tsx:630-703` |
| UX-16 | Security Policies not responsive (fixed-width panels) | Low-Medium | UX | `rbac-security.tsx:139, 339, 539-541` |
| UX-17 | Suspend button malformed class; employment-history suspended colour typo | Low | CD | `people.tsx:210`; `EmploymentHistory.tsx:41` |
| UX-18 | `/people/new` live mock wizard; orphan `EditUserModal`; dead `StaffService.assignToSchool` | Low | CD | `routes/new.tsx:83-95`; `staff.service.ts:654-760` |

---

## 7. Data integrity & audit findings

| ID | Finding | Sev | Class | Evidence |
|---|---|---|---|---|
| DATA-01 | No durable audit of access changes: AUDIT_LOG excludes people entities; role update/deactivate/reactivate/override and all role-sync writes unaudited; `logRoleAssigned/Revoked`, `publishRoleAssigned/Revoked` never called; CloudWatch audit lines retained 1 month | Medium-High | CD/MC | `ID/common/entities/audit.entity.ts:30-38`; `roles.service.ts:201-214`; `libs/logger/src/audit-logger.service.ts:303,321`; `identity-events.service.ts:478,497`; `server/lib/tenant-template/lambda-service.ts:71-73` |
| DATA-02 | No cross-store transactions; `IdempotencyService` unused; follow-on steps swallow errors (user create, role sync, staff create/terminate, portal grant, transfer) | Medium | R | `ID/identity.module.ts:80`; write-path table in F-report §3 |
| DATA-03 | `deactivateRole` upserts a phantom ROLE row when none exists | Low-Medium | CD | `roles.service.ts:526-536`; `dynamodb-client.service.ts:350-373` |
| DATA-04 | First-login race can create a stub `USER#` row before the self-heal (no `entityType`/`email`/`globalRole`) → invisible user | Medium | UH | `ID/security/security.service.ts:513-539`; `auth.service.ts:639-644`; `FE/apps/shell/src/hooks/useSessionLifecycle.ts:44` |
| DATA-05 | Single-page reads treated as complete: last-admin count, `cleanupExpiredRoles`, `backfillFromStaff`, parent/student scope, legacy staff search | Low-Medium | CD | `users.service.ts:1073-1083`; `roles.service.ts:690-696`; `role-sync.service.ts:353-361` |
| DATA-06 | Staff↔school in two places (embedded + STAFF_ASSIGNMENT) that drift; referenced backfill script does not exist; multiple "primary" assignments possible | Medium | CD | `staff.service.ts:215-216, 654-760`; `staff-assignment.service.ts:130-142` |
| DATA-07 | User↔Staff bridge one-directional; multiple STAFF per `userId` possible; `createStaff` accepts unvalidated `userId` (grants a school role to any user) | Medium | CD/R | `users.service.ts:225-233`; `staff.service.ts:163, 235-242` |
| DATA-08 | No optimistic concurrency on USER/ROLE/STAFF/STUDENT updates (`version` incremented, never conditioned) | Low-Medium | CD | `users.service.ts:432-440`; `staff.service.ts:525-533`; `students.service.ts:737-745, 1960-1977` |
| DATA-09 | Deprovision residue: Cognito users with the tenant claim but not in the group can still sign in and re-create rows in the deleted partition; analytics and S3 objects not removed | Medium | R | `LC/deprovisioner.ts:197-204`; `post-auth/handler.ts:189-216`; `auth.service.ts:637-683` |
| DATA-10 | JIT self-heal writes `status:'active'` even when Cognito `Enabled=false` | Low | CD | `auth.service.ts:635, 669` |
| DATA-11 | `getUserPermissions` returns primary-role defaults only; `checkPermission` uses the union | Low | CD | `roles.service.ts:618-676` |
| DATA-12 | Tenant SETTINGS can be permanently missing (failure swallowed; retry skipped by METADATA condition) | Low | CD | `tenant-seeder-lambda.ts:365-401` |
| DATA-13 | Duplicate/normalisation: staff email stored as typed; Cognito email changes never propagate to USER/STAFF/guardian copies; guardians duplicated per sibling by design | Low | R | `staff.entity.ts:236`; `provisioner.ts:97` |

Reconciliation checks R1–R12 that would detect each of these in deployed data are specified in the [Test Matrix §5](CORE_IAM_TEST_MATRIX.md#5-read-only-data-reconciliation-checks).

---

## 8. Cross-module findings (Academics / Finance)

**How Core authorization reaches the other modules.** Neither academics nor finance reads the identity table. Both call identity over HTTP with the caller's JWT: `PermissionGuard` → `POST /users/:id/roles/permissions/check` (checks `isActive`/expiry, union of roles; cached 5 min). Finance's `FinanceStaffGuard` uses `getSchoolRoles`, which **does** check `isActive`/expiry (`FIN/common/services/identity-client.service.ts:627-650`). Academics' `DataScopeService` uses `getUserRole`, which **does not** (SEC-09), and resolves scope from the primary role only. The guard proves "caller holds P at school S"; whether the *record* belongs to S is left to each service. Finance answers structurally (school in every entity key, tenant-prefixed GSIs); academics answers only in some places — the root of XM-02/03/04.

**Finance is the best-defended module** — every Finance-plan identity item (FIN-H.1/H.2, FIN-1.0–1.16) is merged; no finance cross-school read path was found. The cross-module risk is in Core and Academics, which Finance depends on.

### SEC-15 · Internal service API key is derivable from public data; `/internal/*` webhooks run as TenantAdmin
- **Severity:** High · **Confidence:** High (code) / Medium (depends on deployed `CDK_PARAM_TENANT_NAME`) · **Class:** CD · **Owner:** Shared (Core infra) + Finance
- **Evidence:** key = `sha256("edforge-internal-api-key:" + tenantName)` (`server/lib/tenant-template/tenant-template-stack.ts:144-150`), `tenantName` defaults to `basic` (`server/bin/ecs-saas-ref-template.ts:57,61`); the repo is open source. `InternalApiKeyGuard` compares only that header (`AC/common/guards/internal-api-key.guard.ts:22-38`; its comment still says "Service Connect mesh only"). Since cost-redesign Sprint 6 the five `/internal/*` routes are **public API-B routes** behind the ordinary authorizer (`server/lib/tenant-api-lambda.json:24850, 24930, 25022, 25126, 25190`). `POST /internal/webhooks/student-withdrawn` builds a context with `role:'TenantAdmin'` and tenant from the **body** (`FIN/webhooks/enrollment-webhook.controller.ts:138-171`), then cancels every draft invoice of the named student with no existence check (`FIN/webhooks/enrollment-billing.service.ts:324-360`; FIN-1.14 covered only enrollment).
- **Impact:** any signed-in tenant user (e.g. a Parent) who computes the key can cancel draft invoices and read internal academic data within their tenant (base-table IAM still binds writes to the JWT tenant).
- **Correction:** random key in Secrets Manager with rotation; remove `/internal/*` from API-B or put it behind IAM auth/resource policy; take tenant from the JWT; confirm the student on withdrawal. **Deploy order:** shared-infra (route removal) only after callers move to a private path — coordinate with Finance.
- **Not in the Finance plan.**

### XM-01 · Academics student writes are not bound to the school the guard checked
- **Severity:** High · **Confidence:** High · **Class:** CD · **Owner:** Academics
- **Evidence:** `PATCH /academics/students/:id`, `PATCH /:id/descriptors`, `DELETE /:id`, `POST /:id/link-guardian` admit on `students:edit/delete` at `?schoolId` and pass only `studentId` to the service (`AC/students/students.controller.ts:625-705`; e.g. `_schoolId // extracted by PermissionGuard` then unused). Services load tenant-wide and write without comparing `primarySchoolId` (`AC/students/students.service.ts:598-930, 1921-1978`). Create/import/duplicate-check trust `body.schoolId` while the guard prefers `?schoolId` (`AC/common/guards/permission.guard.ts:84-88`).
- **Impact:** a Principal/VP of school A can edit, deactivate or **re-link guardians** (changing who owns the child in academics *and* finance) for students of school B, or create students at B.
- **Correction:** `assertStudentAtSchool(studentId, schoolId)` in every student write; reject query/body `schoolId` mismatch. Natural follow-up to FIN-1.15.

### XM-02 · School-scope roles read any tenant student's academic record
- **Severity:** Medium-High · **Class:** CD · **Owner:** Academics
- **Evidence:** `isStudentInScope` returns `true` for `scope.type === 'school'` regardless of student (`AC/common/services/data-scope.service.ts:426-431`); grades, enrollment history, attendance, section attendance query by `studentId` without a school filter (`AC/grades/grades.service.ts:640-659`; `AC/enrollment/enrollment.service.ts:653-684`; `AC/attendance/attendance.service.ts:938-987, 1337-1360`; `AC/section-attendance/section-attendance.service.ts:574-622`). FIN-1.15 fixed only `GET /students/:id`.

### XM-03 · Unscoped academics reads (extends SEC-05/SEC-06)
- **Severity:** High · **Class:** CD · **Owner:** Academics
- `GET …/schools/:schoolId/years/:yearId/enrollments/export` — whole-school CSV; Parent and Student hold `enrollment:view`, Teacher and Staff do not (`AC/enrollment/enrollment.controller.ts:274-291`; `enrollment.service.ts:1394-1430`; `listEnrollments` on the same data does scope, `:542`).
- `GET /students/:studentId/timeline` reads a **bare-`studentId` GSI2 key** with no tenant segment — also a cross-tenant read for a known UUID (`AC/students/student-timeline.service.ts:63-126`). Known class of risk: `docs/alpha-launch/gsi-tenant-isolation-audit.md` R2.2 (open).
- `GET /students/check-duplicate` returns full student DTOs including guardians and medical info to any `students:view` holder (`AC/students/students.controller.ts:165-180`; `students.service.ts:1218-1300`).
- Dashboard overview has no permission guard and caches aggregates by `tenant:school:year:date` across callers (`AC/dashboard/dashboard.controller.ts:40-63`; `dashboard.service.ts:43-50, 80, 110`) — Low.

### XM-04 · Historical access after transfer is undefined (policy + risk)
- Old school: `GET /students/:id?schoolId=OLD` resolves through any past enrollment and returns the full *current* record (guardians, address, medical) indefinitely (`AC/students/students.service.ts:344-361`). New school sees all prior schools' grades/attendance. Parents lose `enforceStudentOwnership` for old-school invoices/receipts because the linked scope follows the current roster (`FIN/common/services/identity-client.service.ts:1253-1270`). Owner decision POL-05.

### XM-05 · Background jobs act with the operator's bearer token
- Bulk and IEMIS jobs carry context + JWT in SQS (`FIN/bulk-ops/jobs-dispatcher.service.ts:76-86`; `AC/worker.ts:36`); the token-vending machine decodes without verifying (`server/application/libs/auth/src/token-vending-machine.ts:152`), so jobs outlive token expiry/revocation and tokens rest in SQS/DLQ. **Already tracked** as Finance FIN-2.25 (U-8); Core owns the shared fix.

### XM-06 · Tenant taken from header/body/path in internal controllers and webhooks
- `x-tenant-id` (`AC/enrollment/enrollment-types.internal.controller.ts:62-70`, `ID/academic-years/academic-years.internal.controller.ts:67-70`), body (`FIN/webhooks/enrollment-webhook.controller.ts:100-107`), path (`ID/tenants/tenants.service.ts:50-56`). Backed only by base-table IAM; GSI reads unbacked. Low; becomes Medium in combination with SEC-15.

### XM-07 · Process: CI gates are not running; security verification report is blank
- GitHub Actions is blocked by account billing (`docs/operations/finance-go-live-checklist.md:75`), so `authz-coverage`, `cdk-typecheck`, `lint`, `archetype-invariants`, `finance-tests` do **not** run on PRs; evidence is local gates. `docs/operations/finance-security-verification-report.md` (FIN-10.3) is an unfilled template, and it incorrectly states every index key includes the tenant (false for academics GSI2). `docs/deploys/INDEX.md` has no entry after 2026-09-22. The generated authz map is stale (374 routes vs ~414 today).

---

## 9. Product policy decisions required (cannot be judged correct until decided)

| ID | Decision | Why it blocks | Default recommendation to consider |
|---|---|---|---|
| POL-01 | **One account per person per tenant only?** Shared BASIC pool with username = email means a person can belong to one tenant; cross-tenant parents/teachers cannot be provisioned; 409 text discloses existence in another tenant | Blocks multi-tenant guardians; shapes SEC-04 fix | Document exclusivity for V1; mask the 409 text; plan per-tenant usernames later |
| POL-02 | **What termination/resignation/retirement does**: disable login? end sessions? demote TenantAdmin? keep Parent? honour future `effectiveDate`? what do `suspended`/`on_leave` do? | LC-01/02/06 | Revoke staff-derived grants on effective date; disable login only if no other active grant; always end sessions; TenantAdmin demotion mandatory |
| POL-03 | **Who may read staff HR data** (birth date, address, termination notes) | SEC-13 | Principal/VP/HR at their school; self; TenantAdmin |
| POL-04 | **Sibling and family visibility** for guardians, students, teachers | SEC-05, GP-09 | Guardians: own linked children only; students: none in V1; teachers: guardians of their section students only |
| POL-05 | **Parent access after withdrawal/graduation/transfer**; link end-dating | LC-13/14 | Read-only historical access for a defined window, then end |
| POL-06 | **Student (minor) logins**: explicit opt-in? age threshold? | GP-10 | Explicit opt-in action, not implicit on email entry |
| POL-07 | **Delete vs terminate** for staff and users; is hard delete ever allowed? | LC-02, UX-03 | "Archive" (soft) only; rename Delete |
| POL-08 | **May Principals grant portal access / create accounts?** | GP-05, UX-04 | Allow parent/student account creation at own school via scoped internal call |
| POL-09 | **MFA for TenantAdmin; ID-token lifetime; revocation SLA** | SEC-10/11 | TOTP required for TenantAdmin; 15-min ID tokens; revocation ≤ 15 min |
| POL-10 | **Admin-chosen temporary passwords and admin-asserted `email_verified`** | LC-09 | Disallow admin-chosen passwords; keep Cognito-generated |
| POL-11 | **Multi-role model**: one row per (user, school) with grant sources vs separate rows | LC-05 | Grant sources on the existing row (no new table) |
| POL-12 | **Co-guardian PII and custody/no-contact restrictions** | GP-08 | Add restriction flag + hide co-guardian contact where flagged |
| POL-13 | **Teachers seeing medical/disability/notes in the student list** | privacy | Restrict to profile view with explicit permission |

---

## 10. Unresolved hypotheses and the evidence that would settle them

| Item | What is unknown | Read-only evidence needed |
|---|---|---|
| Deployed == `main` for identity/academics | Whether every finding is live | `cdk diff tenant-template-stack-basic` (function asset hashes) per environment |
| GP-01 specific case | Which rank-1 sub-path (or rank 2/3) produced the empty portal | Steps in §5 GP-01 decision procedure; student row `GetItem`; parent ID-token `sub`; identity role row; academics logs |
| SEC-15 exploitability | Deployed `CDK_PARAM_TENANT_NAME` value | Operator `.env.<profile>` inspection (do not paste the key anywhere) |
| SEC-08 impact | Snapshot CSV content in practice | List snapshot objects' column headers for an internal-dev school (no download of rows) |
| SEC-04 exposure | Whether any user already sits in two tenant groups | `identity-claims-forensics.ts` → `IN_OTHER_TENANT_GROUP` count per environment |
| LC-05 exposure | How many rows already collapsed | `identity-roles-consistency.ts` |
| GP-02/GP-07 exposure | How many guardians have `hasPortalAccess && !userId` | Reconciliation R5 (Test Matrix §5) |
| LC-01 exposure | Terminated staff with enabled logins / TenantAdmin | Reconciliation R6 |
| DATA-04 | Whether stub USER rows exist | Identity rows `USER#x` lacking `entityType` |
| SEC-10 | Whether API GW rejects a disabled user's still-valid ID token | Non-prod controlled test (Test Matrix gated case) |
| SEC-11 | Whether in-app change-password truly fails at runtime | Non-prod controlled test with a synthetic user |
| Screenshot details | Exact labels/counts in the supplied screenshots (not received) | Owner to attach; the code explanation in UX-01/02/10 covers the described symptoms |
