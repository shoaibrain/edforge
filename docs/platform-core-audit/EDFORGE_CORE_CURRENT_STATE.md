# EdForge Platform Core — Current State

**Status:** audit artifact (read-only investigation, 2026-11-16). Factual description of what exists today. Findings and judgements live in [EDFORGE_IAM_PEOPLE_AUDIT.md](EDFORGE_IAM_PEOPLE_AUDIT.md); the data model detail lives in [EDFORGE_IDENTITY_RELATIONSHIP_MODEL.md](EDFORGE_IDENTITY_RELATIONSHIP_MODEL.md).

Paths: `ID/` = `server/application/microservices/identity/src/`, `AC/` = `server/application/microservices/academics/src/`, `FE/` = `edforge-saas-frontend/`.

---

## 0. Baseline — versions, environments and what evidence applies where

### 0.1 Version matrix

| Item | Value | Evidence |
|---|---|---|
| Backend repo | `shoaibrain/edforge`, `main` HEAD `7f5cbe0` (merge of #908, 2026-11-16 19:04 UTC) | `git log -1`; shallow clone, history from 2025-09-25 |
| Frontend repo | `shoaibrain/edforge-saas-frontend`, `main` HEAD `751f501` (merge of #506, 2026-11-16 19:15 UTC) | `git log -1` |
| Audit branch | `claude/optimistic-allen-t76l3w` in both repos, identical to `main` HEAD; working trees clean apart from this `docs/platform-core-audit/` folder | `git status` |
| Open backend PRs | 9, all Finance: #905 (agreement reconciliation), #895 (agreements spike docs), #853/#841/#839/#837/#836/#834 (Sprint 7 refund approval, drafts), #833 (authorizer `GetApiKey` IAM, draft) | GitHub API, 2026-11-16 |
| Open frontend PRs | 3: #496 (bulk add students to section), #481 (sync `uat` with `main`), #476 (crayon sign-in page) | GitHub API |
| Identity/people PRs open | **None.** No open PR touches identity, staff, guardians, portals or role assignment. | — |
| Recent identity hardening on `main` (2026-11-13) | FIN-H.1 (client writes `email` only, `a1c586f`), FIN-H.3 (authorizer pins issuer/audience, `a1c586f`, `23f36fd`), FIN-H.4 (email change needs verification, `6acead0`), FIN-H.5 (self sign-up off, `bfcf656`), stale `roles[]` never grants (`0ff0e10`), linked-students scope by user id only (`f67e6f6`, `f41e178`), Parent loses `billing:create` (`5c213a6`), staff-by-email needs staff-read (`eb9039d`), association routes use caller's role/school (`c7f33ff`) | `git log` |
| Finance deploy state (per `docs/operations/finance-go-live-checklist.md:9-15`, written 2026-11-14) | "In production (main == prod) are Sprint H and Sprints 0–6"; Sprints 8–10 merged but listed as not deployed at that date; Sprint 7 parked (draft PRs) | checklist |
| Finance work on `main` | Well past Sprint 3: Sprint 4–11 phase 1 merged, including deploy branches (`fin-sprint-*-deploy`, latest merged 2026-11-15) | `git log --grep deploy` |

### 0.2 Deployed state — what can and cannot be asserted

- **Not verified by this audit.** No AWS, Cognito, DynamoDB or deployed API call was made. The tracked deploy index (`docs/deploys/INDEX.md`) was last updated **2026-09-22**; Finance deploys since then are recorded only as merged `deploy:` PRs. `docs/operations/finance-go-live-checklist.md:33` states the FIN-H.1 client change has been "in prod since 2026-11-13; verification pending".
- Consequently every finding in the audit is **source-verified on `main`**. Whether `main` equals what is deployed for identity/academics functions must be confirmed with a read-only `cdk diff tenant-template-stack-basic` (function asset hashes) before any finding is reported as live. Several findings (e.g. families exposure) also depend on **deployed config values** that are tracked in `server/service-info.txt` (e.g. `FAMILY_GROUPS_ENABLED=true` at `:178`, `SCOPE_EMAIL_FALLBACK=on` at `:181`; `AUTH_CLAIM_CHECK` absent).
- **Environment boundary:** CLAUDE.md documents two live profiles (non-production + production). The brief states the internal-dev tenant may share production infrastructure with a pilot school. The repo confirms tenants share **one BASIC Cognito pool and one set of pooled tables** per environment (`identity-provider.ts`; ABAC partitioning), so an `internal-dev` tenant inside the production environment is **not isolated** from the pilot tenant at the infrastructure level — only by tenant partition and group. Treat any runtime check against it as production.

### 0.3 Missing inputs

The brief references screenshots and a parent-portal investigation PDF. **Neither was available in this session.** The staff-directory and parent-portal analyses use the brief's textual description of them; conclusions that depend on exactly what a screenshot showed are marked *unverified*.

---

## 1. Runtime shape (as built, not as ARCHITECTURE.md describes)

ARCHITECTURE.md still draws ECS Fargate services and an NGINX `rproxy`. Since cost-redesign Sprints 5–6 (Sept 2026) the services run as **Lambda functions** behind **API-B** (a `SpecRestApi` generated from `server/lib/tenant-api-prod.json` + `route-map.json` into `tenant-api-lambda.json`, ~300 paths). The diagram in ARCHITECTURE.md is stale (doc drift, see audit DOC-01).

| Component | Role in Core |
|---|---|
| Control plane (SBT) + AdminWeb | Tenant onboarding/offboarding; emits `sbt_aws_onboardingRequest` / `offboardingRequest` |
| `edforge-tenant-provisioner` / `-deprovisioner` (`server/lib/bootstrap-template/lambda/tenant-lifecycle/`) | Create tenant admin Cognito user + tenant group + alert topic; on offboard delete group users, group, tenant partitions, topic |
| `tenant-seeder` (controlplane-stack) | Writes METADATA + SETTINGS#WORKSPACE |
| Tenant Cognito pool (one per environment for BASIC) | `identity-provider.ts`; PostAuthentication trigger writes login history only |
| API Gateway TOKEN authorizer (`server/lib/shared-infra/Resources/tenant_authorizer.py`, `layers/cognito/cognito_authorizer.py`) | Validates **ID tokens**, issuer check mode `warn` by default; passes context; `allowAllMethods` — authorization is left to services |
| identity function (NestJS) | Users, roles, sessions, security, staff, schools, tenants, academic years, reporting snapshots |
| academics function | Students (+ embedded guardians), enrollments, sections, families, grades, attendance, exams; `DataScopeService` row scoping |
| finance function | Billing; reads ownership via academics `linked=true` |
| analytics stack | Sole consumer of identity domain events (metrics + 90-day raw copy) |

---

## 2. Authentication and request identity

1. Frontend signs in via Amplify (Cognito code flow + PKCE, `FE/packages/auth/src/config.ts:97`) and sends the **ID token** on every call (`FE/packages/api-client/src/index.ts:90-94`).
2. Authorizer accepts only `token_use == 'id'` with single `aud`; requires `sub`, `cognito:username`, `custom:tenantId`, `custom:userRole`.
3. Each service re-validates with passport-jwt pinned to the BASIC pool issuer and client (`libs/auth/src/jwt.strategy.ts:88-101`) and builds `TenantContext` **entirely from claims**: `userId=sub`, `tenantId=custom:tenantId`, `globalRole=custom:userRole` (unknown/legacy `StandardUser` → `TenantUser`, `:173-182`), `email`, `emailVerified`.
4. `schoolId` is never a claim; it comes from the route param, query or body (`ID/common/guards/permission.guard.ts:119-124`).
5. Tenant-group claim check (FIN-1.6/1.8) is implemented (`jwt.strategy.ts:45-59,124-138`) but **off** (`AUTH_CLAIM_CHECK` unset).
6. Session revocation (`SessionRevokedGuard`, identity only, APP_GUARD) blocks a revoked ID-token hash; it is fail-open with 30 s cache.
7. Token lifetimes are Cognito defaults (ID/access 60 min, refresh 30 days, temp password 7 days); no MFA configured on the pool.

## 3. Authorization model

- **Global role** (`TenantAdmin` | `TenantUser`): TenantAdmin bypasses every permission and scope check in identity, academics and finance.
- **School roles** per (user, school) row with `roles[]` multi-role and `permissionOverrides[]`; defaults in `ID/common/entities/role-assignment.entity.ts:155-265`; seniority in `ID/roles/roles.service.ts:41-51`.
- **Decision engine:** `RolesService.checkPermission` (`roles.service.ts:546-612`): TenantAdmin → allow; no school → deny; row missing/inactive/expired → deny; override deny > override allow > union of role defaults.
- **Guards:** `JwtAuthGuard` per controller; `GlobalRoleGuard` reads `@RequireGlobalRole` (must be attached explicitly); `PermissionGuard` reads `@RequirePermission` (no-op without it); `StaffReadGuard` (any staff-type role at any school); `InternalApiKeyGuard` for service-to-service.
- **Row-level scope** (academics `DataScopeService`): TenantAdmin tenant; Principal/VP/Staff school; Teacher own sections; Parent students whose `guardians[].userId == sub`; Student `portalUserId == sub` (or verified-email fallback). Finance uses the paginated `linked=true` variant for family ownership.
- **Delegation:** a Principal may assign/update/change/deactivate non-Principal roles at their school (service-layer checks, `roles.service.ts:73-99, 308-333, 428-450, 514-522`).
- **Static checks** (note: GitHub Actions is currently blocked by account billing, so these run locally only — `docs/operations/finance-go-live-checklist.md:75`): `scripts/audit/authz-coverage.ts` (route classifier + allowlist), `finance-access-matrix.txt`, `permission-matrix.spec.ts` snapshots, `module-wiring.spec.ts`.
- **Frontend:** global role from the claim, school roles from `GET /users/me`, permissions from a static client matrix (`FE/packages/abac/src/permissions.ts`); only `/finance/$` has a route-level permission guard.

## 4. Major workflows — traced

Each line is UI → client → controller → guard → service → store → response → UI. File references are to `main`.

### 4.1 Tenant onboarding
AdminWeb Create Tenant → control-plane `POST /tenants` → SBT event → provisioner `ensureUser` (`AdminCreateUser`, username = lower-cased email, `custom:userRole=TenantAdmin`; `UsernameExistsException` treated as success, `provisioner.ts:110-111`) → `ensureGroup` → `AdminAddUserToGroup` (`:180-182`) → alert topic → `sbt_aws_provisionSuccess` → seeder writes METADATA/SETTINGS. **No USER row** is written; it is created on first `GET /users/me` by the self-heal (`ID/auth/auth.service.ts:637-683`).

### 4.2 Admin creates a user account (Settings → User Accounts / Quick Add)
`FE/apps/shell/src/services/users.service.ts` `POST /users` → `users.controller.ts` (`GlobalRoleGuard` TenantAdmin) → `UsersService.createUser` (`users.service.ts:103-291`): GSI1 email pre-check → `AdminCreateUser` (Cognito sends invite now) → group create/add → `PutItem USER{status:'pending'}` → prefs → optional staff auto-create + role sync (errors swallowed) → events/audit log line → 201. No compensation; retries return 409.

### 4.3 Staff create (Staff Directory → Add Staff Member wizard)
`FE/apps/people/src/components/staff/wizard/StaffWizard.tsx:155-187` → `POST /staff` (no login) or `POST /staff/with-user` → TenantAdmin guard → with-user calls `createUser` which **auto-creates a reduced STAFF row** (`staffUniqueId = userId`, `hireDate = now`, `users.service.ts:205-249`), controller returns that row (`staff.controller.ts:107-122`) → optional `POST /staff/:id/assignments` → `StaffAssignmentService.createAssignment` → role-sync writes the ROLE row.

### 4.4 Staff termination
Profile → History → Update status → `apiPost('/staff/:id/employment-status')` (`FE/apps/people/src/services/staff.service.ts:213`) — **backend route is PATCH only** (`staff.controller.ts:237`), so it fails. Working paths: Edit modal → `PATCH /staff/:id` (raw field write) or Directory → Delete → `DELETE /staff/:id` (`staff.service.ts:765-795`). None touches Cognito, USER or sessions.

### 4.5 School role assignment (Security Policies → User Assignments → Assign User)
`FE/apps/shell/src/pages/settings/rbac-security.tsx` `AssignUserModal` → `POST /users/:id/roles` → `RolesController` (JWT only) → `RolesService.assignRole` (TenantAdmin, or active-or-not Principal for lower roles) → append to `roles[]` / reactivate / put → structured `AUDIT` log line (new rows only).

### 4.6 Global role change (User Accounts → Change role)
`changeGlobalRole` sends `{ newRole }` (`users.service.ts:455-460` FE) → backend `ChangeGlobalRoleDtoZ` requires `{ globalRole }` (`packages/shared-types/src/schemas/identity/role.schema.ts:141-143`) → **400**. The backend flow itself (Cognito first, then DDB, then `invalidateAllUserSessions`) is sound but unreachable.

### 4.7 Student registration with guardian portal access
`RegistrationWizard` → `GuardianForm` "Portal access" → `POST /academics/students` → `StudentsService.createStudent` stores `guardian.hasPortalAccess` from the payload (`students.service.ts:222-228`), returns 201, and starts `provisionPortalAccounts` **without await** (`:308-317`) → identity `POST /users/parent-accounts` (TenantAdmin-only) → Parent role via role-sync → academics `linkGuardianToUser` writes `guardians[i].userId`. Under Lambda, work after the response may be frozen or lost.

### 4.8 Grant parent portal access (Student → Family tab)
`FamilyTab.tsx:184-200` → `useGrantPortalAccess` (`FE/apps/academics/src/hooks/useStudents.ts:493-531`) → `POST /users/parent-accounts` → `POST /academics/students/:id/link-guardian` (`students:edit`) → `linkGuardianToUser` matches by `guardianId` then lower-cased email; 404 on no match (since #521).

### 4.9 Parent portal "my children"
`/parent-portal` → `ParentPortalLayout` → `useParentChildren` (`FE/apps/shell/src/hooks/useParentChildren.ts:30-46`): enabled only if the **primary** role at the active school is `Parent`; `GET /academics/students?schoolId=<active>&limit=50` → `PermissionGuard students:view` → `listStudents` → `DataScopeService.resolveScope` → identity `GET /users/{sub}/roles/{schoolId}` → `resolveParentScope` (single GSI1 page, `guardians[].userId === sub`, errors → `[]`, cached 5 min) → 200 `{items:[]}` or the linked students → UI shows "No Children Found" on error **or** empty.

### 4.10 Student portal
`/student-portal` → `useStudentIdentity` (`limit:1`) → same list route → `resolveStudentScope` (`portalUserId === sub`, else verified-email fallback, on in prod). Pages: home, grades, attendance, schedule. **No family or sibling UI exists.**

### 4.11 User disable / delete
`/settings/access` (no nav link) → `PATCH /users/:id {status}` → `AdminDisableUser`/`AdminEnableUser` + DDB; `DELETE /users/:id` → disable + deactivate all roles + `status:inactive`. Neither revokes sessions.

### 4.12 Session revocation
`POST /sessions/user/:uid/revoke-all` (staff profile → Security → Terminate all sessions) → DDB sessions revoked + `AdminUserGlobalSignOut`. `POST /users/:id/security/sessions/revoke-all` revokes rows but does not sign out a non-self target. ID tokens remain valid until expiry in all services except identity (which checks the revoked hash).

### 4.13 Tenant offboarding
AdminWeb delete → deprovisioner: default-deny on missing METADATA / `production` tag without `confirmProduction`; `ListUsersInGroup(tenantId)` → `AdminDeleteUser` each (no `custom:tenantId` check, `deprovisioner.ts:91-110`) → delete group → delete tenant partitions in three tables → delete topic.

---

## 5. Frontend surfaces (route → component)

| Surface | URL | Component | Gate |
|---|---|---|---|
| People overview | `/people` | `FE/apps/people/src/routes/overview.tsx` | auth only (module) |
| Staff Directory | `/people/staff` | `routes/staff.tsx` → `StaffTable`, `StaffDrawer` | auth only; actions gated by client ABAC |
| Staff wizard | `/people/staff/new` | `routes/staff/new.tsx` → `StaffWizard` | auth only |
| Staff profile | `/people/staff/$staffId` | `routes/staff/detail.tsx` (8 tabs) | auth only |
| Legacy "new person" | `/people/new` | `routes/new.tsx` (mock submit) | auth only |
| User Accounts | `/settings/access` | `FE/apps/shell/src/pages/settings/people.tsx` | `view staff`; **no nav link** |
| Security Policies | `/settings/security-policies?tab=roles\|assignments` | `pages/settings/rbac-security.tsx` | `manage settings` |
| Auth Debug | `/settings/auth-debug` | `pages/settings/auth-debug.tsx` | none (nav hidden) |
| School admin | `/settings/organization[...]` | `organization.tsx`, `school-detail.tsx` (+ per-school Audit Log tab) | mixed |
| Student Family tab | `/academics/students/$studentId?tab=family` | `FamilyTab.tsx` | `students:view`; Grant button `students:edit` |
| Parent portal | `/parent-portal/*` | `ParentPortalLayout` | primary role Parent |
| Student portal | `/student-portal/*` | `StudentPortalLayout` | primary role Student |

---

## 6. What works and should be preserved

- **Tenant isolation on base tables** via STS `LeadingKeys` and verified JWT tenant claim; ID-token-only authorizer with pinned issuer/audience in services.
- **FIN-H hardening** (client attribute writes, self sign-up off, verified email change) and the stale-`roles[]` guard.
- **`checkPermission`** semantics (inactive/expired deny, deny-override precedence, multi-role union).
- **School reads scoped to role assignments** (#484) and identity's school-keyed entity keys (no cross-school IDOR on academic years, calendars, branding).
- **Finance family ownership** through the paginated `linked=true` scope (user-id only, `f41e178`).
- **Global role change backend flow** (no self-change, last-admin check, Cognito-first, global sign-out) — only its UI contract is broken.
- **`endAssignment`** correctly deactivates the school's role row.
- **`RolesService.assignRole`** multi-role append semantics.
- **#503 guardian-merge fix** and **#521 link-guardian 404** — correct going forward.
- **Families single-family invariant** with conditional write (documented residual race).
- **authz-coverage gate, route-drift linter, module-wiring spec, archetype invariant** — good guardrails that need one gap closed (decorator without guard).
- **Read-only forensic tooling:** `identity-claims-forensics.ts`, `identity-roles-consistency.ts`, `identity-parent-billing-overrides.ts`.
