# EdForge audit, track A: identity, authentication, account lifecycle and authorization (backend)

**Mode:** read-only. No repo files changed, no git mutations, no AWS/network calls.
**State audited:** backend `/home/user/edforge` at branch `claude/optimistic-allen-t76l3w`, HEAD `7f5cbe0` (merge of #908). Frontend `/home/user/edforge-saas-frontend` at `751f501` (merge of #506), same branch name.
**Caveat:** the backend clone is shallow (history starts 2025-09-25, `fcc2629`). `git log -S` can't see past that point.
**Line numbers:** every file:line below was checked with `grep -n` / `sed -n` against the working tree.

Classification key: **CD** = Confirmed defect, **R** = Risk, **WAD** = Working as designed, **PD** = Policy decision needed, **UH** = Unverified hypothesis. Severity runs Critical / High / Medium / Low. Confidence runs High / Medium / Low.

---

## 0. Findings at a glance

| ID | Finding | Class | Sev | Conf |
|---|---|---|---|---|
| A-01 | `POST /roles/backfill-from-staff` has `@RequireGlobalRole('TenantAdmin')` but no `GlobalRoleGuard`. Any authenticated tenant user (Parent, Student) can run a tenant-wide role re-sync. That re-sync reactivates revoked staff roles and overwrites manual role changes. | CD | High | High |
| A-02 | The `authz-coverage` CI gate counts a decorator with no guard as "authz", so it passed A-01. The allowlist also wrongly says `GET /users/:id/roles*` is enforced in the service. | CD (tooling) | Medium | High |
| A-03 | Principal delegation checks never look at the assigner row's `isActive` or `expiresAt`. A revoked or expired Principal keeps delegation power and can re-activate their own row. The same flaw lets a revoked Principal/VP list school users. | CD | High | High |
| A-04 | A Principal can edit peers and themselves: there's no target-seniority check on update/change/deactivate, and `permissionOverrides` are unrestricted (resource `*` is allowed). That's privilege escalation inside the school, plus the ability to demote or deactivate co-Principals. | CD | High | High |
| A-05 | `GET /users/:id/roles` and `GET /users/:id/roles/:schoolId` have no self-or-admin check. Any tenant user can read anyone's role assignments, overrides and global role. | CD | Medium | High |
| A-06 | Creating a parent or student account for an existing same-tenant user overwrites their active school role at that school (Teacher or Principal becomes Parent). A reactivated row keeps its old `permissionOverrides`. | CD | High | High |
| A-07 | The provisioner's "user exists" path adds a user from another tenant to the new tenant's group. Deprovisioning deletes every user in that group, so offboarding tenant B deletes the tenant-A user's Cognito account. | CD | High | High (code path) |
| A-08 | All tenants share one pool with Username = email, so one person can belong to only one tenant. Identity `createUser` returns "already exists in Cognito", which tells an admin that an email exists in another tenant. | PD / R | Medium | High |
| A-09 | Frontend and backend disagree on global roles. The frontend sends `{newRole:'StandardUser'}`; the backend requires `{globalRole:'TenantAdmin'\|'TenantUser'}`, so promote/demote from the UI always gets a 400. The onboarding invite drops the role the admin picked. | CD | Medium | High |
| A-10 | DDB user `status:'pending'` never changes. The UI shows invited users as "Pending" forever, and the last-admin check miscounts. | CD | Low-Med | High |
| A-11 | There's no invite lifecycle: no resend, Cognito `UserStatus` isn't stored or shown, an expired temporary password can't be recovered, and SES delivery isn't tracked per recipient. | CD (gap) | Medium | High |
| A-12 | `createUser` isn't atomic. The Cognito invite goes out before the group and DDB writes, nothing rolls back, and a retry gets 409. "Atomic staff+user" turns a conflict into a 500. | CD | Medium | High |
| A-13 | Disabling or deleting a user doesn't revoke sessions. ID tokens stay valid for up to 60 minutes in every service. `verifyDynamoRole` is never used, so a demoted TenantAdmin keeps admin power until token expiry. Academics and finance cache permission decisions for 5 minutes. | R / CD | Medium | High |
| A-14 | There's no last-admin protection on delete or disable, and an admin can disable themselves through `PATCH /users/:id`. | CD | Low-Med | High |
| A-15 | Backend change-password and MFA pass the ID token to Cognito where an access token is required, so they fail. The pool has no MFA configured. Backup codes are generated but never stored. | CD | Medium | High (code) |
| A-16 | The API authorizer's issuer check defaults to `warn`, so it accepts ID tokens from any Cognito pool in the region. NestJS services and analytics block such tokens on their own. | R / PD | Low-Med | High |
| A-17 | The tenant-group claim check (FIN-1.6/1.8) is in code but `AUTH_CLAIM_CHECK` isn't set, so it's off. | WAD / PD | — | High |
| A-18 | FIN-H.1 / S-01 (users could write `custom:userRole`) is fixed on main: the app client writes `email` only. | WAD (fixed) | — | High |
| A-19 | Cognito hardening gaps: implicit grant on, USER_PASSWORD_AUTH on, no MFA, threat protection off, default token lifetimes, a fake shared phone number on every tenant admin. | R / PD | Medium | High |
| A-20 | Public `POST /auth/login` is dead code: its auth flow isn't enabled on the client and it returns a token type the authorizer refuses. It's still an unauthenticated endpoint. | CD (dead) | Low | High |
| A-21 | Access changes have no durable audit trail. Role update, deactivate, reactivate and multi-role append aren't audited at all, and the `logRoleAssigned/Revoked` and `publishRoleAssigned/Revoked` helpers are never called. | CD (gap) | Medium | High |
| A-22 | First login can leave a stub `USER#` row: `touchUserLastActive` upserts a partial row before the `/users/me` self-heal runs. | UH | Medium | Medium |
| A-23 | `getUserPermissions` returns only the primary role's defaults, while `checkPermission` combines all of the user's roles. | CD | Low | High |
| A-24 | `StaffReadGuard` isn't school-scoped: a staff role at any school can read staff records across the tenant. | R / PD | Low-Med | High |
| A-25 | Reporting snapshot (IEMIS) list, read and download are open to any authenticated tenant user, including Parents. | CD (authz) | Medium (content-dependent) | High / Low on impact |
| A-26 | Permission vocabulary drift: `exams`, `result-cards`, `update` and `publish` don't exist in the identity defaults or the override enum, so only TenantAdmin passes those routes. | CD (cross-scope) | Medium | High |
| A-27 | Session model weaknesses: revocation is tied to the hash of one ID token and enforced only by identity; per-session and except-current revokes leave refresh tokens alive; two revoke APIs behave differently. | R | Low-Med | High |
| A-28 | Data hygiene: `deactivateRole` creates a row when none exists, the multi-role append leaves `gsi3sk` stale, and sync paths leave `roles[]` stale. | CD | Low | High |

---

## 1. Cognito configuration and tenant-admin creation

### 1.1 User pool: `server/lib/tenant-template/identity-provider.ts`

- **Pool** (`:60-191`):
  - `selfSignUpEnabled: false` (`:67`, FIN-H.5).
  - `deletionProtection` only in the prod account (`:71`).
  - `accountRecovery: EMAIL_ONLY` (`:73`).
  - `keepOriginal: { email: true }` (`:75`, FIN-H.4): an email change takes effect only after the code is confirmed.
  - Password policy: length 8 or more, upper, lower, digit and symbol (`:83-89`).
- **No `mfa` setting.** The CDK default is `Mfa.OFF`. The comment at `:63-64` says threat protection (Advanced Security) is also off.
- **No token-validity settings** anywhere in `server/lib` (I grepped for `idTokenValidity|accessTokenValidity|refreshTokenValidity|tempPasswordValidity|preventUserExistenceErrors`). Cognito defaults apply: ID and access tokens 60 minutes, refresh 30 days, temporary password 7 days.
- **Custom attributes** (`:90-109`): `tenantId`, `userRole`, `apiKey`, `tenantTier`, `tenantName`, all `mutable: true`. Mutability can't change on an existing pool. That's fine because only admin APIs write them now (§1.3).
- **Invite template** (`:110-190`): Cognito's built-in `userInvitation` HTML, with `{username}` plus temporary password `{####}` and a link to `clientAppUrl`. There's no custom-message trigger and no custom SES invite. SES transport is flag-gated (`:50-58`, `CDK_PARAM_SES_ENABLED`); `docs/operations/ses-cognito-cutover-closeout.md:21` says it's on in prod.
- **Groups:** the CDK creates no static groups. Each tenant's group, named by tenant id, is created at runtime by the provisioner or by `users.service` (§1.4, §4).

### 1.2 App client (`:229-253`)

- `generateSecret: false`.
- `authFlows: { userPassword: true, adminUserPassword: false, userSrp: true, custom: false }`.
- OAuth: `authorizationCodeGrant: true, implicitCodeGrant: true` (`:248-251`). The frontend uses the code flow with PKCE (`edforge-saas-frontend/packages/auth/src/config.ts:97`), so the implicit flow isn't needed. Implicit grant puts tokens in the URL fragment (browser history, referrer, any XSS). **A-19, R, Medium.**
- `USER_PASSWORD_AUTH` is enabled next to SRP, so the password crosses the wire to Cognito. That's acceptable over TLS but weaker than SRP-only. **PD.**
- `preventUserExistenceErrors` isn't set. **UH:** whether this client reports `UserNotFoundException` vs `NotAuthorized` (user enumeration at sign-in and forgot-password) depends on the CFN default for clients created without the property. Check the deployed client.
- `adminUserPassword: false` means the backend `POST /auth/login`, which calls `AdminInitiateAuth` with `ADMIN_USER_PASSWORD_AUTH` (`auth.service.ts:76-84`), can't succeed. See A-20.

### 1.3 Write and read attributes (FIN-H.1 / S-01): fixed on main (A-18, WAD)

```ts
// identity-provider.ts:206-210
// S-01: the app client may write standard attributes only. ...
const writeAttributes = new aws_cognito.ClientAttributes()
  .withStandardAttributes({ email: true });
```

- Read attributes still include every custom attribute, plus `email_verified` (`:217-219`).
- The CDK test `identity-provider.spec.ts:84-112` asserts `WriteAttributes == ['email']` for both values of `useFederation`.
- History: at the shallow base (`fcc2629`, and also `4a477dd`, `1b5e6f6`, `18caa9f`) the client's write list was `.withCustomAttributes('tenantId','userRole','apiKey','tenantTier','tenantName')`. Commit `a1c586f` (2026-11-13, "S-01" comment) removed them, merged in PR #714 (`c14218f`).
- `docs/operations/finance-go-live-checklist.md:33` says it's "in prod since 2026-11-13; verification pending". The forensic script for users who wrote these attributes before the fix is `scripts/operations/identity-claims-forensics.ts` (FIN-H.2). Its outcome is "recorded by the owner", and I can't verify it from the repo.
- Residual: users can still write `email`. `keepOriginal` plus the `email_verified` checks mitigate that (FIN-H.4).

### 1.4 Tenant-admin creation: `server/lib/bootstrap-template/lambda/tenant-lifecycle/provisioner.ts`

- `ensureUser` (`:89-114`) calls `AdminCreateUser` with `Username = usernameFor(email)`, which is the lower-cased email (`sbt-lifecycle.ts:134-136`). It sets `DesiredDeliveryMediums:['EMAIL']`, `email_verified:'true'`, a placeholder `phone_number:'+11234567890'` (`:101`) for every tenant admin, `custom:userRole:'TenantAdmin'`, `custom:tenantId`, `custom:tenantTier:'BASIC'` and `custom:tenantName`.
- **`UsernameExistsException` is treated as `'exists'`** (`:111`). The handler then runs `ensureGroup(tenantId)` and **`AdminAddUserToGroup(existing user → new tenant's group)`** (`:180-182`). It does **not** check or update that user's `custom:tenantId`.
- **No DDB `USER#` row is written** for the tenant admin. The seeder writes only `METADATA` and `SETTINGS#WORKSPACE` (`tenant-seeder-lambda.ts:290,352`). The row is created later by the `/users/me` self-heal (§4.1).
- IAM (`tenant-lifecycle-lambdas.ts:114-115`): `AdminCreateUser`, `CreateGroup`, `AdminAddUserToGroup` on `userpool/*`. The deprovisioner has `ListUsersInGroup`, `AdminDeleteUser`, `DeleteGroup` (`:122-123`).

**A-07 (CD, High).** The deprovisioner deletes by group membership:

```ts
// deprovisioner.ts:91-110
page = await cognito.send(new ListUsersInGroupCommand({ UserPoolId, GroupName: tenantId, ... }));
for (const user of page.Users ?? []) {
  await cognito.send(new AdminDeleteUserCommand({ UserPoolId, Username: user.Username }));
```

Put the two together. An operator onboards tenant B (often a test or sandbox tenant) with an admin email that already belongs to a tenant-A user. Provisioning reports success, but tenant B has no working admin: the existing user's `custom:tenantId` is still A. Later, offboarding tenant B lists group B, finds the tenant-A user and **deletes their Cognito account**. The default-deny `tenantTag` check protects only tenant B's own production tag, not foreign members of B's group. Reusing one's own email for test tenants is a common operator habit, so the likelihood is real.

Fixes, in rough order:
1. On `'exists'`, run `AdminGetUser` and refuse (`PermanentFailure`) when `custom:tenantId` isn't the new tenant.
2. In the deprovisioner, skip any user whose `custom:tenantId` isn't the tenant being offboarded.

---

## 2. End-to-end request authentication

### 2.1 API Gateway Lambda authorizer

Files: `server/lib/shared-infra/Resources/tenant_authorizer.py` and `layers/cognito/cognito_authorizer.py`.

- A TOKEN authorizer with a 30 s result cache (`server/lib/tenant-api-lambda.json:17-26`).
- Every route in `tenant-api-lambda.json` carries the authorizer **except `POST /auth/login` and `GET /tenants/lookup`**. I checked by script over all 299 paths.
- `validateJWT` (`cognito_authorizer.py:131-182`):
  - Accepts only `token_use == 'id'` with a single-string `aud` (`:140`), so access tokens are refused.
  - Loads the trusted set of `{pool → app clients}` from SSM path `/edforge/tenant-idp/`, published by each tenant stack (`identity-provider.ts:264-271`).
  - Verifies signature, `exp`, `iss`, `aud`.
  - **In `warn` mode, a token whose issuer isn't trusted is still validated against its own pool's JWKS and accepted** (`:160-165`). The issuer only has to be `https://cognito-idp.<region>.amazonaws.com/<pool>`, so any Cognito pool in the region qualifies, including an attacker's pool in another AWS account. The mode defaults to `warn` (`api-gateway.ts:129`, `utilities/tenant-idp-parameter.ts:15-20`). The go-live checklist (`finance-go-live-checklist.md:89`) lists `enforce` as an owner decision still pending.
- `tenant_authorizer.py:78-84` requires `sub`, `cognito:username`, `custom:tenantId` and `custom:userRole`. `policy.allowAllMethods()` (`:106`) means authorization is left to the services.
- It assumes `AUTHORIZER_ACCESS_ROLE` with an inline policy scoped by `user_role` and `tenant_id` (`:121-131`).
- It passes this context (`:151-171`): STS keys, `userName`, `tenantPath`, `apiKey`, `userRole`, `sub`, `tenantId`, `tenantTier`, `email` and `issuerTrusted`. It also sets `usageIdentifierKey` to the tier API key.

**A-16 (R, Low-Medium, mitigated).**
- The NestJS service functions don't use the authorizer context. They re-validate the bearer with passport-jwt, pinned to the BASIC pool's issuer and client: `libs/auth/src/jwt.strategy.ts:88-101` uses `audience: authConfig.clientId, issuer: authConfig.authority`, and `auth-config.ts:9-12` reads `COGNITO_USER_POOL_ID/CLIENT_ID`, injected by `utilities/ecs-utils.ts:9-19`. A foreign-pool token is therefore rejected there.
- The analytics Lambda refuses requests where `issuerTrusted !== 'true'` (`analytics/lambda/api/jwt-claims.ts:36`).
- Residual exposure: any future integration that trusts the authorizer context, the per-request STS credentials minted for an arbitrary `tenant_id`, and usage-plan accounting.
- **PD:** switch `CDK_PARAM_AUTHORIZER_ISSUER_CHECK=enforce` once the `AuthorizerIssuerMismatch` metric reads 0.

### 2.2 Service-side identity

- `JwtAuthGuard` (`libs/auth/src/jwt-auth.guard.ts`) is applied per controller. Only `SessionRevokedGuard` is global (`identity.module.ts:87`), and no global role guard exists (grep of `APP_GUARD|useGlobalGuards`).
- `JwtStrategy.validate` (`jwt.strategy.ts:112-156`) builds `TenantContext` **entirely from token claims**:

| Context field | Claim |
|---|---|
| `userId` | `sub` |
| `username` | `cognito:username` |
| `tenantId` | `custom:tenantId` |
| `tenantTier` | `custom:tenantTier` (unknown → BASIC) |
| `tenantName` | `custom:tenantName` |
| `email`, `emailVerified` | `email`, `email_verified` |
| `globalRole` | `custom:userRole`; `TenantAdmin` or `TenantUser`, legacy `StandardUser` → `TenantUser`, unknown → `TenantUser` (`:173-182`) |

- `schoolId` isn't a claim, and there's no pre-token-generation trigger. The only Cognito trigger is PostAuthentication (`server/lib/auth-events/cognito-post-auth-trigger.ts:128-131`), which writes login-history only.
- School context comes from the **route param, query or body** (`permission.guard.ts:119-124`). `X-School-Id` appears only in academics/finance CORS allow-lists and is never read.

**What's trusted from the JWT and what's looked up**

| Datum | Source of truth at request time |
|---|---|
| tenantId, userId, email | JWT (verified) |
| globalRole (TenantAdmin bypass) | **JWT only.** The `verifyDynamoRole` re-check exists (`permission.guard.ts:101-117`), but **no route sets it**: grep finds it only in the decorator and guard. |
| School role, overrides, expiry | DDB `USER#<uid>#ROLE#<schoolId>` per request in identity (`roles.service.ts:546-612`). Academics and finance call identity and **cache the decision 5 min per process** (`academics/.../permission.guard.ts:41,179`; `finance/.../permission.guard.ts:73,253`). |
| User status (active, inactive) | **Not consulted** by any guard |
| DDB tenant isolation | STS session with `dynamodb:LeadingKeys = tenantId` (`libs/auth/src/policies.json:11,26`), via `getClient(tenantId, jwt)`. Some paths use the unscoped `getSystemClient()` with the JWT tenantId: `auth.service.ts:118,638`, `permission.guard.ts:106`, `invalidateAllUserSessions`. That's acceptable because the claim is verified. |

**Tenant-group claim check (FIN-1.6/1.8), A-17.**
- `jwt.strategy.ts:45-59,124-138` compares `cognito:groups` with `custom:tenantId` when `AUTH_CLAIM_CHECK` is `warn` or `enforce`.
- The variable isn't in `server/service-info.txt`, so it's **off** in deployed config (`finance-go-live-checklist.md:88`).
- The authorizer doesn't check groups either.
- The check wouldn't catch A-07: the foreign user ends up with groups `[A,B]` and tenantId `A`, which passes.
- **PD:** warn, then backfill (`scripts/operations/identity-backfill-tenant-groups.ts`), then enforce.

**SessionRevokedGuard** (`common/guards/session-revoked.guard.ts:44-94`) runs before JWT validation. It decodes the token's claims without verifying them, builds a tenant client for that unverified `custom:tenantId`, and looks up `TOKEN#sha256(bearer)`. It's fail-open and caches for 30 s. The read happens before authentication on attacker-chosen tenant credentials, but it's a read keyed by the attacker's own token hash. **Low.**

---

## 3. Role model

### 3.1 Two orthogonal layers

1. **Global role** (`custom:userRole` in Cognito, mirrored to `USER#.globalRole`): `TenantAdmin` or `TenantUser`.
   - Backend schema: `globalRoleSchema = z.enum(['TenantAdmin','TenantUser'])` (`packages/shared-types/src/schemas/identity/user.schema.ts:22`).
   - TenantAdmin bypasses every permission check: `PermissionGuard` (`:101-117`), `checkPermission` (`roles.service.ts:550-553`), `StaffReadGuard`, and the academics/finance guards.
2. **School operational roles** (`RoleAssignment`, `common/entities/role-assignment.entity.ts:30-75`): one row per (user, school), `SK USER#<uid>#ROLE#<schoolId>`.
   - Fields: `role` (primary), `roles[]` (multi-role, P0.14), `permissionOverrides[]`, `expiresAt`, `isActive`, `deactivated*`, `previousRole`, `gsi3pk/sk` (school-users index).
   - Roles: Principal, VicePrincipal, Teacher, Accountant, Staff, Counselor, Nurse, Student, Parent.
   - Defaults: `DEFAULT_ROLE_PERMISSIONS` (`:155-265`).
   - Seniority: `roles.service.ts:41-51` (Principal 100 … Parent 10).
   - `effectiveSchoolRoles` (`:105-108`) trusts `roles[]` only when it contains `role`.

**Where the labels come from**
- Backend: only `TenantAdmin` and `TenantUser`. `StandardUser` exists only as a legacy mapping (`jwt.strategy.ts:176-178`).
- Frontend: uses **`'StandardUser'`** as the global-role value and labels it "Standard User" or "Tenant Admin":
  - `packages/types/src/auth.ts:10` `GlobalRole = 'TenantAdmin' | 'StandardUser'`
  - `packages/auth/src/user-mapper.ts:19`
  - `apps/shell/src/pages/settings/people.tsx:51-52`
  - `apps/shell/src/pages/settings/rbac-security.tsx:365-366`
  - `apps/shell/src/components/people/BulkChangeUserRoleModal.tsx:27-28`
  - The onboarding invite labels `StandardUser` as "Staff" (`InviteTeamStep.tsx:18-21`).
  - The staff wizard uses the backend value `TenantUser` with label "Standard User" (`apps/people/src/components/staff/wizard/staff-wizard.utils.ts:64`).
- So "Standard User" / "Tenant Admin" are frontend labels for the **global** axis. Principal, Teacher and the rest are **school** roles. The UI vocabulary doesn't say they're orthogonal; a "Standard User" can be a Principal.

**A-09 (CD, Medium): contract mismatch**
- The frontend calls `apiPatch('/users/${userId}/global-role', { newRole })` with `'TenantAdmin'|'StandardUser'` (`apps/shell/src/services/users.service.ts:455-460`).
- The backend `ChangeGlobalRoleDtoZ` is `z.object({ globalRole: globalRoleSchema })` (`shared-types/.../role.schema.ts:141-143`), validated by the global `ZodValidationPipe` (`identity/src/app-setup.ts:28`).
- Every UI promote/demote, single or bulk, therefore fails with 400.
- Separately, `InviteTeamStep.tsx:67-73` calls `createUser` **without** `globalRole`. A teammate the admin chose as "Admin" is silently created as `TenantUser`.

### 3.2 How permissions are computed

`checkPermission` (`roles.service.ts:546-612`):
1. TenantAdmin → allow.
2. No schoolId → deny.
3. Load the row; deny if it's missing, `!isActive`, or expired.
4. Overrides: any matching deny wins, then any matching allow.
5. Otherwise, the union of defaults over `effectiveSchoolRoles`.

Wildcards (`common/utils/permission-matcher.ts:22-35`): `*:*`, `res:*`, `*:action`, `res:a,b`. The override schema allows any `resource` string (including `*`) with an `action` from the enum (`role.schema.ts:47-53`).

**A-23 (CD, Low):** `getUserPermissions` (`:618-676`, used by `GET /users/me/permissions`) returns `DEFAULT_ROLE_PERMISSIONS[role.role]`, the primary role only (`:665`). The frontend under-reports multi-role users' abilities compared with what `checkPermission` enforces.

**A-26 (CD, cross-scope, Medium):**
- Academics routes require `exams:update`, `exams:view`, `result-cards:update`, `result-cards:publish` (e.g. `academics/src/exams/exam-scores.controller.ts:58,71`).
- No school role's defaults contain `exams` or `result-cards`, and `update`/`publish` aren't in `PermissionAction` (`role-assignment.entity.ts:90-98`), so no override can grant them.
- In practice only TenantAdmin can record exam scores or publish result cards.
- `exam-scores.controller.ts` takes `schoolId` from the body or query, chosen by the caller. Whether the exam's school is cross-checked belongs to the academics review. **UH.**

**Caching:** identity does no caching (DDB read per check). Academics and finance cache allow/deny for 5 minutes in process (above). A new grant or a revoke takes up to 5 minutes per warm function instance.

### 3.3 Delegation defects (A-03, A-04)

All four mutators share this assigner check:

```ts
// roles.service.ts:81 (assignRole), :315 (updateRole), :435 (changeRole), :521 (deactivateRole)
if (!assignerRole || assignerRole.role !== 'Principal') { throw new ForbiddenException(...) }
```

**A-03.** Nothing checks `assignerRole.isActive` or `expiresAt`. A Principal whose role was deactivated (`DELETE /users/:id/roles/:schoolId`) or whose user was soft-deleted (cascade sets `isActive:false` with `role` still `'Principal'`) still passes, until their ID token expires. A deactivated but **still-enabled** user can then:
- assign Teacher, Accountant and other roles at that school;
- run `PATCH /users/<self>/roles/<schoolId>` with `{"isActive": true}` (`updateRole` `:360-368` accepts `isActive`), which **reactivates their own Principal role**;
- read the school roster: `school-users.controller.ts:52-64` uses `rolesService.getRole`, which ignores `isActive` and expiry (`roles.service.ts:266-284`). A revoked Principal/VP keeps reading user emails and phones.

The comment at `schools.service.ts:173-175` notes that `getRole` doesn't drop expired rows, so the team knows about this for school reads but not for delegation.

**A-04.** In `updateRole`, seniority is checked only when `updateRoleDto.role` is supplied (`:320-329`). There's no check on the **target's** current role and no self-check. A Principal can therefore:
- deactivate or expire a co-Principal: `PATCH` with `{isActive:false}` or `{expiresAt:<past>}` on that peer's row;
- demote a co-Principal through `changeRole` (`:435-446`: only the **new** role is checked) or `updateRole` with `{role:'Teacher'}`;
- **grant arbitrary overrides**, for example `{"resource":"*","action":"manage","effect":"allow"}` and the same for `delete`, `create` and so on, to any subordinate or to themselves. That goes through `assignRole` (`:194`), `updateRole` (`:355-358`) or `changeRole` (`:474`). It defeats the seniority model and the documented invariants, e.g. "no school role may manage system settings" (`permission-matrix.spec.ts:187`) and the VP billing narrowing (`role-assignment.entity.ts:189-202`).

`deactivateRole` (`:505-541`) has no seniority check at all. No unit test covers a deactivated assigner, peer modification, self-reactivation or override escalation: I read the test names in `roles.service.spec.ts`, `roles.role-change.spec.ts` and `permission-matrix.spec.ts`.

Fixes:
- Assigner must be `isActive` and unexpired, using `effectiveSchoolRoles`.
- Forbid self-targeted mutations.
- Require target role seniority to be below the assigner.
- Let only TenantAdmin set overrides, or cap overrides to a subset of the assigner's own permissions.
- Restrict `updateRole.isActive:true` to TenantAdmin.

### 3.4 Role-sync side effects (A-06, A-01, A-28)

`RoleSyncService.assignSchoolRole` (`roles/role-sync.service.ts:144-234`) and `syncRoleAssignment` (`:44-138`) do this when an **active** row has a different role:

```ts
// role-sync.service.ts:165-183
'SET #role = :role, previousRole = :previousRole, gsi3sk = :gsi3sk, ...'
```

That overwrites `role` and leaves `roles[]` alone, so `effectiveSchoolRoles` becomes `[newRole]` and every other role is lost.

**A-06.** `createParentAccount` / `createStudentAccount` (`users.service.ts:1164-1236`, `1241-1307`) catch the `ConflictException` for an existing tenant user and call `assignSchoolRole(...,'Parent'|'Student')`. A Teacher, Accountant or **Principal** whose child attends the same school, which is common in small PABSON schools, is **silently downgraded to Parent at that school**. The error is caught and logged, and the API still returns 201 with `schoolRole:'Parent'`.

The reactivation branches (`:89-120`, `:187-216`) reset `role` and `isActive` but **keep `permissionOverrides` and `roles[]`**. A row reactivated as Parent keeps any allow overrides from its earlier staff role.

**A-01 (CD, High).**

```ts
// roles.controller.ts:177-190
@Controller('roles')
@UseGuards(JwtAuthGuard)
export class RolesAdminController {
  ...
  @Post('backfill-from-staff')
  @RequireGlobalRole('TenantAdmin')   // metadata only — GlobalRoleGuard is not attached
```

`GlobalRoleGuard` isn't applied here or globally, so the metadata is never enforced. The route is registered (`roles.module.ts:20`), deployed (`tenant-api-lambda.json:13203`), and no frontend code calls it.

`backfillFromStaff` (`role-sync.service.ts:344-393`) runs `syncRoleAssignment` for every staff record with an open school assignment. That:
- **reactivates every admin-revoked role** for staff whose staff-assignment has no `endDate`;
- **overwrites** manually set roles (e.g. Accountant, which has no staff-role mapping, becomes `Staff`; a manually promoted Principal returns to the staff-record role);
- collapses multi-role sets.

Any Parent or Student token can trigger it. It's an integrity and privilege-restoration issue for a whole tenant, and it can be repeated.

**A-28 (Low):**
- The multi-role append in `assignRole` (`:120-141`) changes the primary `role` but not `gsi3sk`, so school-user listings by role drift.
- `deactivateRole` runs an unconditional `UpdateItem`, which creates a stub row for a non-existent (user, school) pair (`dynamodb-client.service.ts:350-373` has no condition).

---

## 4. Account lifecycle

### 4.1 Persisted state

`User` (`common/entities/user.entity.ts`) holds:
- identity: `userId`, `email`, `cognitoUsername`, `cognitoSub`
- profile fields, `staffId`
- `globalRole`, `status` (`active|inactive|pending|suspended|locked`, `base.entity.ts:118`)
- `lastLoginAt`, `lastLoginIp`, `failedLoginAttempts`, `lockedUntil`, `mfaEnabled`
- `gsi1pk = EMAIL#`, `gsi1sk = TENANT#`

There are **no invitation fields** (invitedAt, invitedBy, invite expiry, delivery status), and **Cognito `UserStatus` isn't stored**. `auth.service.ts:634` reads `UserStatus` and only logs it (`:744`).

Where rows come from:
- `createUser` sets `status:'pending'` (`users.service.ts:187`).
- The self-heal in `GET /users/me` (`auth.service.ts:637-672`) and the dead `/auth/login` (`:141`) set `'active'`.

**A-10 (CD).** Nothing ever moves `pending` to `active` (grep shows `'pending'` only at `:187` and in the last-admin filter). `touchUserLastActive` (`security.service.ts:513-539`) updates only `lastLoginAt`. Effects:
- The admin People page shows every admin-invited user as "Pending" indefinitely (`people.tsx:59,432,653`).
- The last-admin query filters `#status = 'active'` in DDB (`users.service.ts:1074-1081`), so the JS filter that also allows `pending` never sees pending rows. A `pending` admin can't be demoted while only one `active` admin exists, even though demoting the pending one would leave that active admin in place.

### 4.2 Create / invite

`users.service.ts:103-270`:
1. Duplicate check: GSI1 email within the tenant, else 409 (`:112-122`).
2. `AdminCreateUser` (`:134-148`) with `Username = email`, `DesiredDeliveryMediums:['EMAIL']`, an optional admin-chosen `TemporaryPassword` (`createUserSchema.temporaryPassword`, `user.schema.ts:57`), `email_verified:'true'`, `custom:tenantId/userRole/tenantTier`. Cognito sends the invite email **now**.
3. `GetGroup`, else `CreateGroup(tenantId)` (`:153-165`).
4. `AdminAddUserToGroup` (`:167-171`).
5. DDB `putItem` of the user, then preferences (`:174-201`).
6. Optional staff auto-create plus `syncRoleAssignment`, with errors swallowed (`:204-251`).
7. Events and audit (`:254-280`). Catch: `UsernameExistsException` → 409 "already exists in Cognito"; anything else → 500 (`:282-291`).

**A-12 (CD, Medium).** There's no compensation. If step 3, 4 or 5 fails:
- the invite has already gone out;
- the Cognito user may have no group (they'll be refused once `AUTH_CLAIM_CHECK=enforce`);
- there's no DDB row, so the admin list doesn't show them;
- a retry gets 409 from Cognito, and no API exists to repair the state.

`POST /staff/with-user` claims to be "atomic" (`staff.controller.ts:106`) but is the same sequence, and it wraps a 409 into a 500 that echoes the error message (`:144-149`).

**A-08 (PD/R, Medium).** One pool for all BASIC tenants plus `Username = email` means:
1. A person (e.g. a parent with children at two schools that are separate tenants, or a teacher working at two organizations) can't have accounts in two tenants. `createUser` returns 409, and the parent/student path fails with "exists but could not be looked up" (`users.service.ts:1191-1196`).
2. The 409 text "already exists in Cognito" tells a TenantAdmin that the address is registered with **some other** EdForge tenant, which is cross-tenant enumeration.
3. A-07 above.

**Policy decision:** keep one tenant per identity (and document it), move to per-tenant usernames (e.g. `email#tenantId` with email as an alias), or add a multi-tenant membership model.

`email_verified:'true'` is asserted by the admin, so a typo in an invite sends a working TenantAdmin or TenantUser invitation to a stranger. An admin-chosen temporary password lets the admin log in first and set their own password, which is impersonation. **PD.**

### 4.3 Resend, reset, invite expiry: A-11 (CD gap, Medium)

- No resend-invite endpoint exists: no `MessageAction: 'RESEND'` or `AdminResetUserPassword` anywhere in the backend or frontend. `AdminSetUserPasswordCommand` is imported but unused (`security.service.ts:19`).
- The temporary password expires after the 7-day default. A user in `FORCE_CHANGE_PASSWORD` can't use ForgotPassword; Cognito refuses a reset in that state. The frontend only offers ForgotPassword (`apps/shell/src/components/layout/ForgotPasswordPage.tsx`). Re-inviting returns 409. **Such a user is stuck until an operator acts in the Cognito console.**
- SES (`server/lib/shared-infra/email-identity.ts:125-153`): the configuration set publishes **aggregate** CloudWatch metrics (send, delivery, bounce, complaint, reject) and suppresses bounced or complained addresses (`:128`). There's no per-recipient SNS or EventBridge destination, and nothing records per-user delivery state. A bounced or suppressed invite fails silently, and the admin UI can't tell "never received" from "ignored".

### 4.4 Disable, enable, delete

- `PATCH /users/:id` with `status`, TenantAdmin only (`users.controller.ts:292-319`): `AdminEnableUser` / `AdminDisableUser` first (`users.service.ts:385-399`), then the DDB update. Re-enabling restores roles that the cascade deactivated (`:448-454`, `reactivateCascadedRoles :512-560`).
- `DELETE /users/:id`, TenantAdmin only, not self (`users.controller.ts:326-340`): `AdminDisableUser` (`users.service.ts:582-585`), deactivates every role with reason `'User deactivated'`, then sets status `inactive`. It's a soft delete; the Cognito user stays and the email is "taken" until re-enabled.
- **A-14:** neither path checks for the last active TenantAdmin. `PATCH /users/:id` has no self-check for admins, so an admin can disable their own account and lock out a single-admin tenant. Two admins can also disable each other.
- **A-13:** neither path calls `invalidateAllUserSessions` / `AdminUserGlobalSignOut` or revokes session rows. The doc-comment at `auth.service.ts:776` says that function is "used when … user is deactivated", but it isn't. `AdminDisableUser` stops sign-in and refresh; the ID token stays valid for up to 60 minutes against every service.

### 4.5 Global role change

`users.service.ts:1033-1150`:
- no self-change;
- target must not be inactive or suspended;
- last-admin check (A-10 caveat; it also reads a single DDB page);
- Cognito `custom:userRole` first, then DDB;
- `invalidateAllUserSessions`, which revokes DDB sessions and calls `AdminUserGlobalSignOut` (`auth.service.ts:779-830`);
- `GlobalRoleChanged` event.

That's a sound shape, but it isn't reachable from the UI (A-09). A demoted admin keeps TenantAdmin until their current ID token expires (A-13).

### 4.6 Password and MFA (A-15, CD, Medium)

- Every frontend API call sends the **ID token** (`packages/api-client/src/index.ts:90-94`, `getIdToken`), and the authorizer accepts only ID tokens.
- The backend passes that bearer as Cognito's `AccessToken`:
  - `ChangePasswordCommand` (`security.service.ts:211-215`)
  - `AssociateSoftwareTokenCommand` (`:262-264`)
  - `VerifySoftwareTokenCommand` / `SetUserMFAPreferenceCommand` (`:304-317`)
- These APIs require an access token, so they fail. Change-password maps `NotAuthorizedException` to "Current password is incorrect" (`:236-238`), which is misleading.
- The pool has no MFA configuration, so TOTP couldn't be enabled anyway.
- `generateBackupCodes` (`:1217-1224`) returns codes that are never persisted or checked.
- Net: in-app change-password and MFA don't work, and TenantAdmins of a K-12 system that holds minors' PII have no MFA. **High confidence by code. Runtime confirmation pending** (no calls to deployed systems).

### 4.7 Stub-row race: A-22 (UH, Medium)

- On a first login with no `USER#` row (every provisioned tenant admin, and any user whose `createUser` DDB write failed), the shell calls `POST /users/:id/security/sessions` (`apps/shell/src/hooks/useSessionLifecycle.ts:44`) roughly in parallel with `GET /users/me`.
- `registerSession` → `touchUserLastActive` does an unconditional `UpdateItem` on `USER#<uid>` (`security.service.ts:513-539`). That **creates** a partial row: `lastLoginAt` and `updatedAt`, with no `entityType`, `globalRole`, `email` or `status`.
- If it lands first, the self-heal's `getItem` (`auth.service.ts:639-644`) sees a row and skips creation.
- Result: the user is invisible in `GET /users` (filter `entityType = USER`), doesn't count in last-admin logic, has no `cognitoUsername` (so `sessions.service.globalSignOut` skips at `:79-81`), and the GSI1 duplicate check misses them.
- Fix: add `ConditionExpression: attribute_exists(entityType)` to the touch.

### 4.8 Dead public login: A-20 (Low)

- `POST /auth/login` is unauthenticated in both the controller (`auth.controller.ts:42-53`) and the deployed spec.
- It uses `ADMIN_USER_PASSWORD_AUTH`, which the client doesn't allow (`identity-provider.ts:234`), so it always fails with a 500.
- It returns an access token, which the authorizer would refuse anyway.
- Each call still runs a Cognito admin API and emits a `LoginFailure` analytics event carrying the caller-supplied email (`auth.service.ts:262-271`).
- `/auth/refresh` is likewise unusable by the frontend.
- Remove both or document them.

---

## 5. What disable or revocation does to active sessions

| Action | Cognito effect | DDB session rows | Effective cut-off |
|---|---|---|---|
| Delete / disable user | `AdminDisableUser`: no sign-in, no refresh | untouched | ID token valid ≤60 min in all services; academics/finance permission cache ≤5 min (a TenantAdmin isn't cached; they bypass) |
| Global role change | `AdminUserGlobalSignOut` | revoked | ≤60 min: TenantAdmin comes from the JWT; `verifyDynamoRole` is unused |
| School role revoke / change | none | none | identity: next request (DDB read); academics/finance ≤5 min cache. **But** the Principal delegation paths ignore `isActive` (A-03) |
| Self "revoke all" (identity `security` API) | GlobalSignOut only if `!exceptCurrent && self` (`security.service.ts:819-845`) | revoked | identity: that token blocked within 30 s; other services ≤60 min |
| Admin revoke-all for a user via `/sessions/user/:id/revoke-all` | GlobalSignOut on the target (`sessions.service.ts:310-390`) | revoked | as above |
| Admin revoke-all via `/users/:id/security/sessions/revoke-all` | **no** GlobalSignOut for a non-self target (comment `security.service.ts:~830`) | revoked | the target can keep refreshing for 30 days. Two APIs, two behaviours (A-27). |
| Per-session revoke | none | that row | blocks only that ID-token hash, in identity only; the device's next refreshed token is untracked and allowed (`session-revoked.guard.ts:19-31` says so) |

- `SESSION_CONFIG.REFRESH_TOKEN_EXPIRY_SECONDS` is 24 h (`session.entity.ts:121`) and acts as an idle window, while the real Cognito refresh token lives 30 days. Sessions drop out of the "active sessions" UI while the device can still refresh.
- **Recommendation:** set `idTokenValidity`/`accessTokenValidity` to 5-15 minutes, and either add a per-request `authzEpoch`/status check on sensitive routes or turn on `verifyDynamoRole` widely. On disable, call `invalidateAllUserSessions`.

---

## 6. Audit of access changes: A-21 (CD gap, Medium)

- The durable `AUDIT_LOG` entity (`common/entities/audit.entity.ts`) only covers `SCHOOL | CONFIG | ACADEMIC_YEAR | FEE_STRUCTURE | GRADING_PERIOD | CALENDAR | CALENDAR_BLOCK | REPORTING_SNAPSHOT`. There's **no USER or ROLE_ASSIGNMENT audit row**.
- User create, update and delete go to `AuditLoggerService` (CloudWatch log plus an `AuditLogged` analytics event; `users.service.ts:262-268,466-471`, `libs/logger/src/audit-logger.service.ts`). The analytics aggregator turns `AuditLogged` into a **count metric** (`server/lib/analytics/lambda/aggregator/event-metric-map.ts:50`), not a queryable who-did-what record. **UH:** whether raw events are also kept elsewhere.
- Role assignment, new rows only: a structured `AUDIT {...}` log line (`roles.service.ts:201-214`).
- **Not audited:**
  - the multi-role append and reactivation paths of `assignRole`;
  - `updateRole` (overrides, isActive, expiry);
  - `deactivateRole`;
  - every `RoleSyncService` mutation, including the A-01 backfill;
  - the cascades in `deleteUser` and reactivate.
- `changeRole` and `changeGlobalRole` publish fire-and-forget EventBridge events (`roles.service.ts:486`, `users.service.ts:1127`).
- `AuditLoggerService.logRoleAssigned/logRoleRevoked` (`audit-logger.service.ts:303,321`) and `IdentityEventsService.publishRoleAssigned/publishRoleRevoked` (`identity-events.service.ts:478,497`) are **never called**.
- Effect: you can't answer "who gave this Teacher billing:manage, and when" for override changes. The only trace is the `updatedBy`/`updatedAt` on the row itself, overwritten on the next edit, plus CloudWatch logs with limited retention.

---

## 7. Route-level guard coverage of identity controllers

I scanned every `*.controller.ts` under `identity/src` with a script that matched route decorators to guards. Summary:

| Controller | Class guards | Notes |
|---|---|---|
| `users/users.controller.ts` | `JwtAuthGuard` | create, parent/student-accounts, list, global-role and delete use `@RequireGlobalRole('TenantAdmin') + GlobalRoleGuard`. `GET :id`, `:id/preferences`, `:id/assignments` use `assertSelfOrAdmin` in the handler. `PATCH :id` allows self with a field allow-list, admin unrestricted (A-14). `GET :id/display-name` is deliberately open within the tenant. `GET me`, `me/permissions` act on self. |
| `roles/roles.controller.ts` (`users/:id/roles`) | `JwtAuthGuard` | All authorization is in the service (TenantAdmin or Principal) → A-03/A-04. **`GET` and `GET :schoolId` have no authorization at all (A-05).** `permissions/check` evaluates the caller (OK). `permissions/catalog` is static. |
| `roles/roles.controller.ts` (`roles`) | `JwtAuthGuard` | **`POST backfill-from-staff`: decorator without guard (A-01).** |
| `admin/admin.controller.ts` | `JwtAuthGuard` | `cleanup-expired-roles` has the TenantAdmin guard (OK). It reads one DDB page only. |
| `auth/auth.controller.ts` | none | `login` (public, dead), `health` (public), `refresh`, `logout`, `me` (JWT). |
| `security/security.controller.ts` | `JwtAuthGuard` | Service-level `verifyAccess` (self or TenantAdmin) for reads; writes are self-only. A-15 functional breakage. |
| `sessions/sessions.controller.ts` | `JwtAuthGuard` | Service-level ownership or TenantAdmin (`sessions.service.ts:146,174,288,316`). |
| `schools/school-users.controller.ts` | `JwtAuthGuard` | In-handler Principal/VP check via `getRole`, which ignores `isActive` (A-03). |
| `schools/schools.controller.ts` | `JwtAuthGuard, GlobalRoleGuard` | Reads scoped by role assignments (#484, `schools.service.ts:178-211`). Depends on the user row (`getUserRoles` throws 404 without one). |
| `staff`, `credentials`, `leave`, `staff-trainings` | `JwtAuthGuard` | Writes need TenantAdmin. Reads use `StaffReadGuard`, which accepts **any** staff-type role at **any** school (`staff-read.guard.ts:59-81`), so a Teacher at school A can read school B's staff, credentials and leave (A-24, PD). |
| `external-reporting/reporting-snapshot.controller.ts` | `JwtAuthGuard` | create, preflight and transition need TenantAdmin. **`GET`, `GET :id`, `GET :id/download` have no role check** (`:108-163`). The service only loads by (tenant, school, id) and presigns S3 (`reporting-snapshot.service.ts:380-410`). A Parent or Student can list and download IEMIS submission CSVs for any school in the tenant (A-25). The allowlist calls these "tenant-scoped reference reads" despite its own #484 caution. Severity depends on the CSV contents (staff or student-level rows?) — **UH**. |
| `tenants/tenants.controller.ts` | per-method | `lookup` is public (returns tenantId and name). Settings writes need TenantAdmin. |
| `iemis`, `branding`, `pdf-templates`, `academic-years`, `schools/*` (calendar, sessions, …) | `PermissionGuard` with `@RequirePermission` | School-keyed entity keys (`EntityKeyBuilder.academicYear(schoolId, …)`, `base.entity.ts:163,224`) make the route schoolId binding, so no cross-school IDOR there (WAD). |
| `academic-years.internal.controller.ts` | `InternalApiKeyGuard` | OK. |

**A-02, tooling.** `scripts/audit/authz-coverage.ts:152-168` classifies a route as `authz` when it has an authz *decorator*, even with no matching guard. It catches the opposite case (guard without decorator → "no-op") but not this one. The generated report literally lists `POST /roles/backfill-from-staff | authz | RequireGlobalRole | JwtAuthGuard` (`docs/alpha-launch/authz-coverage.generated.md:427`). The allowlist (`scripts/audit/authz-allowlist.txt:57-66`) says `GET /users/:id/roles` and `/:schoolId` are "verified in roles.service", but the service has no such check (`roles.service.ts:224-284`). I ran the same scan over academics and finance and found no other decorator-without-guard routes.

**Existing tests**
- `roles.cross-tenant.spec.ts` only asserts that tenantId is passed to mocked DDB calls (isolation really rests on the DDB key plus STS LeadingKeys).
- `permission-matrix.spec.ts` snapshots default-permission invariants but not delegation or overrides.
- `roles.role-change.spec.ts` covers `roles[]` consistency.
- No test covers A-01, A-03, A-04, A-05 or A-06.

---

## 8. Multi-school membership and school context

- A user's tie to schools is entirely the set of `RoleAssignment` rows (`USER#<uid>#ROLE#<schoolId>`), one per school, multi-role within a school through `roles[]`. There's no `schoolIds` on `User`.
- `GET /users/me` returns `assignments` with school names (`users.controller.ts:183-201`, `users.service.getUserAssignments`). The shell uses them for the school switcher (`apps/shell/src/lib/shell-context.tsx:304`).
- School context per request is the `:schoolId` route param, or for some routes query or body (`permission.guard.ts:119-124`). It's validated by reading the caller's role row at that school, so membership is checked on every guarded request. TenantAdmin is tenant-wide with no membership check (WAD).
- Gaps:
  - Delegation and roster paths ignore `isActive` (A-03).
  - `StaffReadGuard` isn't school-scoped (A-24).
  - Reporting snapshot reads aren't membership-checked (A-25).
  - Routes whose `schoolId` comes from the body or query and refers to an entity that isn't keyed by school depend on the service cross-checking the entity's school. Identity's school-keyed entities are safe. The academics exam routes need their own review (cross-scope **UH**).
  - Record-level scope (Parent → own children, Teacher → own sections) isn't in identity. Identity's defaults give Parent and Student school-wide `students:view`, `grades:view`, `attendance:view` (`role-assignment.entity.ts:236-264`), and row-level limits are delegated to academics `DataScopeService` (`academics/src/common/services/data-scope.service.ts`). Any route that relies only on `PermissionGuard` for these resources would expose the whole school to parents. That needs the academics auditor's confirmation.
- The same person at two schools in one tenant is supported through `assignRole`. The same person in two **tenants** isn't (A-08).

---

## 9. Suggested remediation order

1. **A-01:** add `@UseGuards(GlobalRoleGuard)` to `backfill-from-staff`, then fix the **A-02** classifier (decorator without guard means not authz) and correct the allowlist entries for `GET /users/:id/roles*` (**A-05**: add self-or-admin, or Principal at that school).
2. **A-03 / A-04:** make the assigner check honour `isActive`/expiry; forbid self-mutation; check target seniority; restrict overrides to TenantAdmin; add unit tests for each.
3. **A-07:** have the provisioner refuse an existing user from another tenant, and have the deprovisioner delete only users whose `custom:tenantId` matches. Consider an operator runbook check for colliding emails.
4. **A-06:** in `assignSchoolRole`, append to `roles[]` instead of replacing it, and clear overrides on reactivation.
5. **A-13 / A-14:** revoke sessions on disable; add last-admin protection to delete and disable; shorten ID-token lifetime; use `verifyDynamoRole` (or a status/epoch check) on admin-sensitive routes.
6. **A-09:** fix the frontend payload to `{ globalRole: 'TenantAdmin'|'TenantUser' }` (or teach the backend to accept `StandardUser`), and send `globalRole` from the onboarding invite.
7. **A-11 / A-12 / A-10:** add a resend-invite endpoint (`MessageAction:'RESEND'`); surface Cognito `UserStatus`; move `pending` to `active` on first authenticated call; add compensation or idempotent repair to `createUser`; add per-recipient SES events if delivery visibility is wanted.
8. **A-15 / A-19:** use the Amplify client APIs (access token) for change-password and MFA, or remove the backend endpoints; set pool MFA (at least optional TOTP, required for TenantAdmin as a policy choice); disable implicit grant; consider threat protection; set explicit token lifetimes; drop the fake `phone_number`.
9. **A-16 / A-17:** flip the issuer check to `enforce`; run the claim-check rollout (warn, backfill, enforce).
10. **A-21:** write durable audit rows for every user and role-assignment mutation (actor, before/after, reason), reusing `AuditedWriteService`.
11. **A-25, A-24, A-26, A-22, A-23, A-27, A-28:** as described above.
