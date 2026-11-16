# F — Data-integrity audit: identity / people / relationship data

Read-only audit of `/home/user/edforge` (backend) as of 2026-11-16. Nothing was modified; no deployed system was called. Every file:line reference below was checked with `grep -n` / `sed -n` against the working tree. Classification key: **Confirmed defect** (code path demonstrably produces bad state), **Risk** (bad state is possible under plausible conditions), **Working-as-designed**, **Policy decision** (a product/owner choice with integrity consequences), **Unverified** (needs runtime evidence).

---

## 0. Headline

The people model has **two physical homes and no transactional seam between them**: identity owns users, role rows, staff, schools and tenant METADATA (`edforge-identity-<tier>`); academics owns students, *embedded* guardians, enrollments and families (`edforge-academics-<tier>`); Cognito (one shared BASIC pool) owns credentials and the `custom:tenantId` claim. Every cross-store write is a multi-step sequence of single-item `PutItem`/`UpdateItem` calls, most with **no condition expression**, and most follow-on steps are **best-effort with swallowed errors**. `TransactWriteItems` is not used anywhere on an identity/people write path. The `IdempotencyService` exists but no endpoint uses it.

The most serious findings:

1. **Cross-tenant user deletion via the tenant lifecycle functions** (F-01, High): the provisioner treats an existing Cognito username as success and adds that user to the new tenant's group; the deprovisioner deletes every user in the group without checking `custom:tenantId`.
2. **Role-sync silently demotes multi-role users** (F-02, High): `assignSchoolRole` / `syncRoleAssignment` overwrite `role` without updating `roles[]`, so a teacher who is made a parent at the same school becomes *only* a Parent.
3. **Terminated / deleted staff keep a working login** (F-03, High/Medium), and two of the three "terminate" paths skip even role deactivation.
4. **Inactive role rows still produce academics data scopes** (F-04, Medium): `GET /users/:id/roles/:schoolId` ignores `isActive`/`expiresAt` and academics trusts it.
5. **Guardian `hasPortalAccess=true` without an account is produced routinely** (F-06, Medium): every student created by a non-TenantAdmin with portal-enabled guardians.
6. **Audit trail for identity changes is thin and short-lived** (F-17): role/permission-override changes are mostly unaudited, and identity CloudWatch logs (where the audit lines go) are kept 1 month.

---

## 1. Entity catalogue

All tables: PK attribute `tenantId` holding the **bare tenant UUID** (factory functions pass `context.tenantId` straight through, e.g. `createUserEntity` `user.entity.ts:131-145`; header comments saying `TENANT#{tid}` are logical notation only, as CLAUDE.md warns). SK attribute `entityKey`. GSI *values* do carry a `TENANT#{tid}` prefix where tenant-scoped. Table construct: `server/lib/tenant-template/ecs-dynamodb.ts:21-41` (RETAIN, PITR, TTL attr `ttl`). The ABAC policy restricts base-table access by `dynamodb:LeadingKeys` (`ecs-dynamodb.ts:354`) but allows **unrestricted `Query` on every GSI** (`ecs-dynamodb.ts:362`) — GSI tenant isolation is application-level.

### 1.1 Identity table (`edforge-identity-<tier>`)

| Entity | SK (verified in factory/service) | GSIs | Key link fields |
|---|---|---|---|
| USER | `USER#{userId}` (`base.entity.ts` `EntityKeyBuilder.user`) | GSI1: `gsi1pk=EMAIL#{lower(email)}`, `gsi1sk=TENANT#{tid}` (`users.service.ts:188-189`) — **cross-tenant partition** | `userId` (= Cognito `sub`, `users.service.ts:150`), `cognitoUsername` (= lower-cased email), `cognitoSub`, `email`, `staffId` (optional bridge), `globalRole`, `status` |
| USER_PREFERENCES | `USER#{userId}#PREFS` | — | `userId` |
| ROLE_ASSIGNMENT (+ embedded permission overrides) | `USER#{userId}#ROLE#{schoolId}` — **one row per (user, school)** (`role-assignment.entity.ts:113-149`) | GSI3: `TENANT#{tid}#SCHOOL#{schoolId}` / `ROLE#{primaryRole}#USER#{userId}` | `userId`, `schoolId`, `role` (primary), `roles[]`, `permissionOverrides[]`, `isActive`, `expiresAt`, `deactivationReason` |
| SESSION | `SESSION#{sessionId}` | GSI2: `TOKEN#{sha256(accessToken)}` / expiry | `userId`; TTL `ttl` |
| LOGIN_HISTORY | `USER#{userId}#LOGIN#{ts}` (`security.service.ts:67`; post-auth trigger `post-auth/handler.ts:206`) | — | TTL 180 d (`security.service.ts:98`) |
| LOGIN_SEEN | `USER#{userId}#LOGINSEEN#{jti}` (`security.service.ts:1092`) | — | TTL |
| TENANT (METADATA) | `METADATA` (seeder `tenant-seeder-lambda.ts:290`) | GSI1: `SUBDOMAIN#{lower(name)}` / `TENANT` | `tenantTag`, `archetype`, `cognitoUserPoolId`, `alertTopicArn`, `contactEmail` |
| WORKSPACE_SETTINGS | `SETTINGS#WORKSPACE` | — | — |
| SCHOOL / CONFIG / DEPARTMENT | `SCHOOL#{id}`, `SCHOOL#{id}#CONFIG`, `SCHOOL#{id}#DEPT#{deptId}` | GSI8 (sparse `emisSchoolCode`, cross-tenant) | `schoolId` |
| STAFF | `STAFF#{staffId}` (`staff.entity.ts:222-239`) | GSI1: `TENANT#{tid}#SCHOOL#{primarySchoolId}` / `STAFF#{id}`; GSI2: `EMAIL#{lower(email)}` / `STAFF#{id}` — **GSI2 not tenant-scoped**, filtered by `tenantId` in code (`staff.service.ts:848-863`) | `userId` (optional), `staffUniqueId`, `email` (stored un-normalised), `primarySchoolId`, embedded `schoolAssignments[]`, `employmentStatus`, `status` |
| STAFF_ASSIGNMENT | `STAFF#{staffId}#ASSIGN#{assignmentId}` (`staff-assignment.entity.ts:81-96`) | GSI1: `TENANT#{tid}#SCHOOL#{schoolId}` / `ASSIGN#{id}` | `staffId`, `schoolId`, `role`, `isPrimary`, `assignmentStatus`, denormalised `staffName`, `schoolName` |
| STAFF_EMPLOYMENT_HISTORY | `STAFF#{staffId}#EMPHIST#{ts}` (`staff-employment-history.entity.ts:50`) | — | `staffId` |
| AUDIT_LOG | `SCHOOL#{schoolId}#AUDIT#{ts}#{auditId}` (`audit.entity.ts`) | — | `targetEntity` excludes all people entities (`audit.entity.ts:30-38`) |
| IDEMPOTENCY_KEY | defined, unused by any endpoint (`identity.module.ts:80` "rollout deferred") | — | — |

Note the SK prefix `USER#` holds USER, PREFS, ROLE, LOGIN_HISTORY and LOGIN_SEEN rows, and `STAFF#` holds STAFF, ASSIGN and EMPHIST rows; this matters for every single-page "query the prefix and filter" pattern (F-19).

### 1.2 Academics table (`edforge-academics-<tier>`)

| Entity | SK | GSIs | Key link fields |
|---|---|---|---|
| STUDENT (+ **embedded** `guardians[]`) | `STUDENT#{studentId}` (`student.entity.ts:234-255`) | GSI1: `TENANT#{tid}#SCHOOL#{primarySchoolId}` / `STUDENT#{LAST}#{FIRST}`; GSI7 (sparse) `TENANT#{tid}#EMIS#{emisStudentId}` | `primarySchoolId`, `portalUserId` (identity userId), `email`; each guardian: `guardianId` (uuid per student), `userId`, `email`, `hasPortalAccess` (`student.entity.ts:186-202`) |
| ENROLLMENT | `ENROLLMENT#{schoolId}#{yearId}#{studentId}` | GSI1 school scope; GSI2 `{studentId}` (bare, cross-tenant) / `ENROLLMENT#{yearId}` | `studentId`, `schoolId`, `studentName` (copy) |
| SECTION_ENROLLMENT | `SEC_ENROLL#{schoolId}#{sectionId}#{studentId}` | GSI1, GSI2 `{studentId}` / `SEC_ENROLL#…` | `isActive` |
| FAMILY | `FAMILY#{familyId}` (`family.entity.ts:89-119`) | GSI1 school scope | `schoolId`, `primaryContact` (snapshot, "NOT a foreign key") |
| FAMILY_MEMBER | `FAMILY_MEMBER#{familyId}#{studentId}` | GSI2 `{studentId}` / `FAMILY#{familyId}` | `studentId`, `studentName` (copy) |

There is **no Guardian/Parent entity**: a parent with three children exists as three independent embedded objects with three different `guardianId`s; the only cross-student identity is `guardian.userId` once a portal account is linked.

### 1.3 Cognito (one pool for all BASIC tenants)

Username = lower-cased email (`sbt-lifecycle.ts:133-136`, `users.service.ts:136`). Attributes `custom:tenantId`, `custom:userRole`, `custom:tenantTier`, `custom:tenantName` (all mutable, `identity-provider.ts:90-107`). Group named by tenant id. Email is client-writable (`identity-provider.ts:209-210`, verified-change via `keepOriginal` at :75).

---

## 2. Relationship map

```
Cognito user (sub, username=email, custom:tenantId, custom:userRole, group=<tid>)
   │ sub == userId (JWT sub)                       by-value copies: email, given/family name, globalRole
   ▼
USER#{userId} ──staffId──▶ STAFF#{staffId} ──userId──▶ (back to USER; not enforced, many-to-one possible)
   │                         ├─ embedded schoolAssignments[] (schoolId, role)     ┐ two sources of truth
   │                         └─ STAFF#{id}#ASSIGN#{aid} (schoolId, role)          ┘ for "staff at school"
   │
   └─ USER#{userId}#ROLE#{schoolId}  (role, roles[], overrides)  ──schoolId──▶ SCHOOL#{schoolId}
          ▲  written by: RolesService (admin), RoleSyncService (staff create/assign/end/terminate,
          │  parent/student account creation), deleteUser cascade
          │
academics STUDENT#{sid}.guardians[i].userId ─────────────┘ (Parent role must exist separately)
academics STUDENT#{sid}.portalUserId ────────────────────┘ (Student role must exist separately)
academics FAMILY_MEMBER#{fid}#{sid} ──▶ STUDENT#{sid}; FAMILY.schoolId must equal STUDENT.primarySchoolId (checked only at link)
academics ENROLLMENT#{school}#{year}#{sid} ──▶ STUDENT, SCHOOL (identity, HTTP-validated at create only)
```

**By-reference links, none enforced by the store:** `User.staffId`, `Staff.userId`, `RoleAssignment.userId/schoolId`, `StaffAssignment.staffId/schoolId`, `Guardian.userId`, `Student.portalUserId`, `FamilyMember.studentId`, `Enrollment.studentId/schoolId`.

**By-value copies that are never re-synced:** user first/last name in Cognito ↔ USER (synced only by `updateUser`, `users.service.ts:415-428`) ↔ STAFF (`firstName`/`lastSurname`) ↔ `STAFF_ASSIGNMENT.staffName` ↔ `Student.guardians[].firstName/lastName/email` ↔ `FamilyMember.studentName` ↔ `Enrollment.studentName`; email in Cognito ↔ USER.email/gsi1pk ↔ STAFF.email/gsi2pk ↔ guardian.email; `Tenant.userCount/schoolCount/studentCount` and `School.studentCount` are read into DTOs but **never written anywhere** (`tenants.service.ts:575-577`, `schools.service.ts:122`).

---

## 3. Write paths

| Flow | Steps (in order) | Atomic? | Uniqueness / conditions | Partial-failure outcome |
|---|---|---|---|---|
| **Create user** `users.service.ts:103-291` | GSI1 email pre-check (112-121, eventually consistent) → Cognito `AdminCreateUser` (134) → Get/Create group → `AdminAddUserToGroup` (167-171) → `PutItem` USER, no condition (197) → `PutItem` PREFS → optional `createStaff` + `SET staffId` + role sync, **all inside a swallowed try** (204-248) → events | No | Real lock is the Cognito username (pool-wide, not per tenant). No `attribute_not_exists` on USER put. | Cognito user with no USER row → retry returns 409 "exists in Cognito" (283); self-heals only on first `/users/me` (JIT). User without staff/role if step 6 fails — 201 returned regardless. |
| **JIT user** `auth.service.ts:637-683` (and `login` 121-157) | Cognito `AdminGetUser` → GetItem USER → if missing `PutItem` USER `status:'active'` + PREFS | No | None | Row created `active` even when Cognito `Enabled=false` (`enabled` computed at 635, never used). No group membership, staff, or role. |
| **Assign school role** `roles.service.ts:65-220` | auth check → GetItem existing → append to `roles[]` / reactivate / `PutItem` new | Single item | Deterministic SK prevents duplicate rows; no check that `userId` exists or `schoolId` exists | Row for a non-existent user/school can be written. |
| **Role sync** (staff/parent/student) `role-sync.service.ts:44-234` | GetItem → in-place `SET #role` / reactivate / `PutItem` | Single item; errors swallowed (132-137, 228-233) | — | Caller always sees success. **Overwrites primary role, leaves `roles[]` stale** (F-02). |
| **Deactivate role** `roles.service.ts:505-540` | unconditional `UpdateItem` (526) | — | none | Upserts a phantom row if none exists (F-05). |
| **Change global role** `users.service.ts:1033-1150` | last-admin count (single-page query) → Cognito attr → DDB → revoke sessions | No (Cognito-first by design) | last-admin check not atomic | DDB failure after Cognito leaves `ROLE_MISMATCH` (forensics script detects). |
| **Delete user** `users.service.ts:565-660` | Cognito disable → cascade deactivate roles (swallowed) → `SET status=inactive` | No | — | No session revocation; linked STAFF untouched. |
| **Create staff** `staff.service.ts:114-278` | GSI2 email pre-check + `firstMatch` staffUniqueId pre-check → `PutItem` STAFF (206) → `createAssignment` (`.catch` log, 217-232) → role sync (`.catch`) | No | Pre-checks only (no lock) | STAFF without STAFF_ASSIGNMENT ("until backfill runs" — script does not exist, F-10); STAFF without role row. `User.staffId` not set. |
| **Create staff + user** `staff.controller.ts:88-152` | `createUser` (auto-creates a *reduced* staff) → `getStaffByEmail` (GSI2, eventually consistent) → if null, `createStaff` again | No — comment at :106 claims "atomically" | — | Operator-supplied staff fields dropped; duplicate STAFF possible (F-09). |
| **Terminate staff** `staff.service.ts:553-650` | `UpdateItem` STAFF → deactivate all roles (`.catch`) → employment history (`.catch`) → event | No | — | Cognito stays enabled, USER stays active, sessions live (F-03). |
| **Create student** `students.service.ts:126-319` | identity `getSchool` (HTTP) → GSI7 emis pre-check → `PutItem` STUDENT incl. guardians with `hasPortalAccess` (292) → fire-and-forget `provisionPortalAccounts` (309) | No | emisStudentId pre-check only; generated studentNumber uses an atomic counter (`student-id.service.ts:40-41`) | Guardian flagged with portal access but no user (F-06). |
| **Portal grant** `students.service.ts:1995-2085` → identity `createParentAccount` `users.service.ts:1164-1231` → `linkGuardianToUser` `students.service.ts:1921-1981` | create/lookup user → assign Parent role (swallowed) → read-modify-write whole `guardians[]` (no version condition) | No, spans two services | — | 403 (non-admin caller) / 409 (email elsewhere) → orphan flag; role failure → linked guardian without Parent role (F-07); concurrent edit → lost `userId`. |
| **Guardian edit/"merge"** `students.service.ts:676-698` | SET whole `guardians[]`, carrying stored `userId`/`hasPortalAccess` forward by `guardianId` | Single item, no version condition | — | Dropped guardian keeps Parent role + account; new guardian's `hasPortalAccess:true` persisted but never provisioned. |
| **Transfer** `enrollment.service.ts:902-1047` | close source enrollment → cascade section enrollments (best-effort) → `PutItem` destination enrollment **no condition** (998) → move STUDENT GSI1 (1001-1014) | No | — | Student with no active enrollment if step 3 fails; overwrites an existing destination row (F-13). |
| **Family link** `families.service.ts:313-375` | GSI2 pre-check → `PutItem` member `attribute_not_exists(entityKey)` | Single item | Condition only protects same family | Accepted residual race to two families (documented 298-312). |
| **Tenant provision** `provisioner.ts:151-222` → seeder | Cognito user (create-or-"exists") → group → membership → SNS → event → seeder `PutItem METADATA` / `SETTINGS` with `attribute_not_exists` | Idempotent per step | Seeder conditional puts | "exists" may be another tenant's user (F-01); SETTINGS failure swallowed and never retried (F-22). |

---

## 4. Findings

### F-01 — Provisioner adopts another tenant's user; deprovisioner then deletes it
**Confirmed defect · High · Confidence high (code), trigger requires email reuse.**
`ensureUser` returns `'exists'` on `UsernameExistsException` (`provisioner.ts:110-111`) and the handler then calls `AdminAddUserToGroup` for that username into the new tenant's group (`provisioner.ts:180-182`) and emits `provisionSuccess`. Because the BASIC pool is shared and the username is the lower-cased email (`sbt-lifecycle.ts:133-136`), onboarding a tenant whose admin email already belongs to a user of tenant A: (a) creates no admin for the new tenant (the adopted user's `custom:tenantId` still names A, so the new tenant has no one who can sign into it), and (b) makes A's user a member of two tenant groups. On offboarding the new tenant, `deleteUsersAndGroup` calls `AdminDeleteUser` on **every** member of the group (`deprovisioner.ts:97-110`) with no `custom:tenantId` check — A's user is permanently deleted. The default-deny gate does not help: an `internal-dev` tag on the new tenant lets AdminWeb delete it. Existing detection: `identity-claims-forensics.ts` reports `IN_OTHER_TENANT_GROUP`. Fix direction: provisioner should `AdminGetUser` on "exists" and fail permanently if `custom:tenantId` differs; deprovisioner should skip (and alert on) users whose `custom:tenantId` is not the tenant being removed.

### F-02 — Role sync overwrites the primary role and silently drops the old one
**Confirmed defect · High · Confidence high.**
`RoleSyncService.syncRoleAssignment` and `assignSchoolRole` handle "active row with a different role" by `SET #role = :role, previousRole = …` (`role-sync.service.ts:66-86`, `165-184`) without touching `roles[]`. `effectiveSchoolRoles` trusts `roles[]` only when it contains `role` (`role-assignment.entity.ts:105-108`), so the result is `[newRole]` only. Concrete trigger: a Teacher at school X is entered as a guardian with portal access for a student at X → `createParentAccount` finds the existing user (`users.service.ts:1183-1196`) → `assignSchoolRole(…,'Parent')` (`:1203`) → the row becomes Parent-only and the person loses Teacher permissions and teacher data scope. The reverse (a parent later hired as staff at the same school, `staff.service.ts:236-241`, `staff-assignment.service.ts:146-153`) wipes Parent. Contrast `RolesService.assignRole`, which appends to `roles[]` correctly (`roles.service.ts:108-143`). The rows this produces are exactly what `scripts/operations/identity-roles-consistency.ts` reports, so that script will keep finding new ones until role-sync is fixed. Additionally, `DataScopeService` resolves scope from the single primary `role` returned by identity (`data-scope.service.ts:132-155`), so even correct multi-role rows get the scope of only one role.

### F-03 — Terminated or deleted staff keep a working account
**Confirmed defect · High (TenantAdmin staff) / Medium (others) · Confidence high.**
`updateEmploymentStatus` (`staff.service.ts:553-650`) on `terminated|retired|resigned` sets STAFF `status=inactive` and calls `deactivateAllRoleAssignments` (`:617`, errors swallowed), but does **not** disable the Cognito user, flip `USER.status`, or revoke sessions. A terminated staff member with `globalRole: TenantAdmin` keeps full tenant access (TenantAdmin bypasses role rows, `roles.service.ts:551-553`). Two further paths skip even the role cascade:
- `PATCH /staff/:id` accepts `employmentStatus`, `status`, `terminationDate` (`staff.schema.ts:278-281`) and writes them directly (`staff.service.ts:495-513`) — no role deactivation, no employment-history row, no event.
- `DELETE /staff/:id` (`staff.service.ts:765-797`) sets `terminated/inactive` with no role cascade, no history, no event, no assignment end-dating, no `updatedBy`.
Likewise `PATCH …/assignments/:id` with `assignmentStatus:'ended'`/`endDate` (`staff-assignment.service.ts:313-325`) bypasses the role deactivation that `endAssignment` performs (`:459`). Re-activation (`employmentStatus: active`) restores nothing.

### F-04 — Academics data scope is built from inactive / expired role rows
**Confirmed defect (contract) · Medium · Confidence high on code; impact mitigated by PermissionGuard.**
`RolesService.getRole` returns the row whenever it exists (`roles.service.ts:266-284`) — no `isActive` or `expiresAt` filter. Academics `getUserRole` reads `response.data.role` (`identity-client.service.ts:762-766`) without looking at `isActive`, and `DataScopeService.resolveScope` maps it to a school/section/student scope (`data-scope.service.ts:122-155`), cached 3–5 min (`identity-client.service.ts:218`, `data-scope.service.ts:62`). Endpoints that also run `PermissionGuard` → identity `checkPermission` are protected because that path does check `isActive`/`expiresAt` (`roles.service.ts:572-585`); any route relying on data scope alone would honour revoked roles. Fix direction: filter in `getRole` or in the client.

### F-05 — `deactivateRole` upserts phantom role rows
**Confirmed defect · Low-Medium · Confidence high.**
`deactivateRole` issues `UpdateItem` with no `ConditionExpression` (`roles.service.ts:526-536`; wrapper adds none, `dynamodb-client.service.ts:350-372`). `DELETE /users/:id/roles/:schoolId` for a pair with no row creates an item at `USER#{id}#ROLE#{schoolId}` with only `isActive=false`, `deactivated*`, `updatedAt` — no `entityType`, `userId`, `schoolId` or `role`. Such rows break any reader that assumes the shape (e.g. `cleanupExpiredRoles` filters on `entityType`, so they are invisible there; `GET …/roles/:schoolId` returns a DTO with undefined `role`). No event or audit line is emitted for deactivation.

### F-06 — Guardians flagged `hasPortalAccess` with no account
**Confirmed defect · Medium · Confidence high.**
Three generators:
1. `createStudent` persists `hasPortalAccess` from the request (`students.service.ts:222-228`, put at `:292`) **before** provisioning runs fire-and-forget (`:309-317`). `POST /users/parent-accounts` and `/student-accounts` require `TenantAdmin` (`users.controller.ts:81-83`, `99-101`) and academics forwards the caller's JWT, so when a Principal/VicePrincipal (who hold `students:*` / `students:create` by default) creates the student, provisioning gets 403, is logged (`students.service.ts:2042-2045`) and the flag stays. This is the normal school-office path, so the orphan rate is probably high.
2. A 409 from identity (email already in Cognito under another tenant, or a Cognito-only user) makes the client return `null` (`identity-client.service.ts:1047-1049`), leaving the flag.
3. `updateStudent` keeps the client's `hasPortalAccess` for a guardian with no stored match (`students.service.ts:695`) but never provisions.
There is also no revoke path: removing a guardian from the array drops the link but leaves the Parent role and the Cognito account.

### F-07 — `createParentAccount` reports success without the Parent role; republishes UserCreated
**Confirmed defect · Medium / Low · Confidence high.**
Role assignment failure is caught and logged (`users.service.ts:1201-1215`) and the method returns 200, so academics links `guardian.userId` to a user who has no Parent role at that school (parent sees nothing; `resolveScope` 403s). The method also emits `UserCreated` for pre-existing users (`:1218-1223`; same in `createStudentAccount` `:1292-1297`), inflating `identity.user.created` metrics.

### F-08 — User creation spans Cognito and DDB with no compensation
**Confirmed defect · Medium · Confidence high.**
See §3. If `PutItem USER` (`users.service.ts:197`) or `AdminAddUserToGroup` fails after `AdminCreateUser`, the caller gets 500, the Cognito user remains, and every retry gets 409. `createParentAccount`'s fallback then throws "exists but could not be looked up" (`:1190-1193`). The orphan heals only if the person signs in (`auth.service.ts:637-683`), and the healed row has `status:'active'` regardless of Cognito enabled state (`:635` unused, `:669`), no staff link, no role, and — if the group step failed — no group membership (refused once `AUTH_CLAIM_CHECK=enforce`, `libs/auth/src/jwt.strategy.ts:34-48`). The pre-check itself reads an eventually consistent GSI (`users.service.ts:112-121`).

### F-09 — User ↔ Staff bridge is one-directional and can duplicate staff
**Confirmed defect · Medium · Confidence high.**
`User.staffId` is written only inside `createUser` (`users.service.ts:225-233`). `POST /staff` with `userId`, `POST /schools/:id/staff`, the `with-user` fallback (`staff.controller.ts:132-137`) and `backfillFromStaff` never set it, yet academics resolves Teacher scope from `User.staffId` (`identity-client.service.ts:605-616`) → Teacher with empty scope unless the email fallback is on. Nothing prevents two STAFF rows with the same `userId`. The `with-user` flow is not atomic despite the comment (`staff.controller.ts:106`): `createUser` auto-creates a reduced staff record with `staffUniqueId: userId` (`users.service.ts:207-221`), dropping the operator's `staffUniqueId`, IEMIS fields, gender, addresses, etc.; the controller then looks the staff up via GSI2 (`:122`), and if the index has not caught up it calls `createStaff` again, whose own GSI2 duplicate check can also miss → two STAFF rows for one person.

### F-10 — Two sources of truth for staff-school assignments; referenced repair script missing
**Confirmed defect · Medium · Confidence high.**
`assignToSchool` (`staff.service.ts:654-760`) updates only the embedded `schoolAssignments[]`; `createAssignment` (`staff-assignment.service.ts:58-195`) writes only a STAFF_ASSIGNMENT row; `backfillFromStaff` reads only the embedded array (`role-sync.service.ts:369-388`). `createAssignment`/`updateAssignment` with `isPrimary` repoint `Staff.primarySchoolId` (`:131-142`, `:357-368`) without clearing `isPrimary` on sibling rows → several "primary" assignments. `createStaff` tolerates a failed primary-assignment write "until backfill runs" pointing to `scripts/backfill-staff-primary-assignments.ts` (`staff.service.ts:215-216`), which **does not exist** in the repo. Neither path verifies that `schoolId` exists (`createAssignment` reads the school only to denormalise its name, `:85-89`).

### F-11 — One role row per (user, school) conflates independent grants
**Risk / design · Medium · Confidence high.**
Staff assignment, guardian status and admin grants all write the same `USER#{u}#ROLE#{school}` row without recording *why* each role is held. `endAssignment` deactivates the whole row (`staff-assignment.service.ts:459-464`), revoking Parent access too for a staff member who is also a parent; `deleteUser` → `updateUser(status:active)` restores only rows whose reason is `'User deactivated'` (`users.service.ts:512-560`), which is fine, but staff-ended rows are never restored when an assignment is re-opened unless role-sync runs again.

### F-12 — User deactivation leaves sessions and roles live
**Confirmed defect · Low-Medium · Confidence high.**
`deleteUser` (`users.service.ts:565-660`) never calls `invalidateAllUserSessions`, although its doc says it is "used when … user is deactivated" (`auth.service.ts:777`); DDB session rows stay `active`, so `SessionRevokedGuard` does not block them. `updateUser` with `status: inactive|suspended` disables Cognito (`:385-400`) but does not deactivate roles or sessions. The linked STAFF record keeps `employmentStatus: active`. Whether a Cognito-disabled user's existing access token is still accepted by the API Gateway authorizer is **Unverified**.

### F-13 — Student transfer is multi-step, overwrites, and strands relationships
**Confirmed defect · Medium · Confidence high.**
`transferStudent` (`enrollment.service.ts:902-1047`): (a) four separate writes, so a failure after closing the source enrollment leaves an `active` student with no enrollment; (b) the destination enrollment is written with an unconditional `PutItem` (`:998`) on a deterministic SK, so transferring a student back to a school they left earlier in the same year **overwrites** that historical row (contrast `createEnrollment`, which refuses, `:102-125`); (c) the destination `toSchoolId` is not validated; (d) Parent/Student role rows are not created at the new school, so linked parents lose visibility of the child (Parent scope requires a Parent role at that school); (e) FAMILY_MEMBER rows stay in the old school's family, violating the "same-school family" invariant that is checked only at link time (`families.service.ts:335-339`).

### F-14 — `deleteStudent` cascade guard can be bypassed
**Confirmed defect · Medium · Confidence high.**
The active-section-enrollment guard queries GSI2 with `Limit: 1` and `FilterExpression isActive = :true` (`students.service.ts:897-907`). DynamoDB applies `Limit` before the filter, so if the first `SEC_ENROLL#` row is inactive the query returns zero and the student is deactivated with active section enrollments — the exact pitfall the same file warns about (`:1194-1196`) and `staff.service.ts:852-855` avoids. Deactivation also leaves the student's portal account, Student role, guardian Parent roles and family membership untouched, and emits no `StudentDeleted` event although the metric map expects one (`event-metric-map.ts:69`).

### F-15 — One account per person across all BASIC tenants
**Policy decision · High impact · Confidence high.**
Shared pool + username = email means a person can belong to exactly one tenant. A parent with children at schools in two tenants, or a teacher at tenant A who is a parent at tenant B, cannot be provisioned in the second tenant: `createUser` → 409 (`users.service.ts:282-284`), `createParentAccount` → 409 (`:1190-1193`), academics → `null` → orphan flag (F-06). This needs an explicit owner decision (federated identity, a per-person account with multi-tenant membership, or documented exclusivity).

### F-16 — Deprovisioning residue, and residue that resurrects a deleted tenant
**Risk · Medium · Confidence high on code; resurrection needs a residual user.**
The deprovisioner removes: Cognito users *in the tenant group*, the group, all items under the tenant PK in identity/academics/finance, and the alert topic (`deprovisioner.ts:197-204`). Not removed:
- Cognito users carrying `custom:tenantId=<tid>` who are **not in the group** (F-08 partial creates; users predating the FIN-1.7 group backfill, `identity-backfill-tenant-groups.ts`). They can still sign in; the post-auth trigger writes `LOGIN_HISTORY` under the deleted tenant's PK (`post-auth/handler.ts:189-216`, tenant from the claim at `:298`) and `/users/me` JIT re-creates a USER row there (`auth.service.ts:637-683`) — a deprovisioned tenant's partition comes back.
- Analytics tables (raw landing events, 90-day TTL `aggregator/handler.ts:160`; per-user session events incl. IP, 13-month TTL `:165`; metric rows). `scripts/cleanup-orphans/README.md` already notes "the analytics tables that SBT doesn't touch at all"; the new function did not close that gap.
- PDF/branding objects under `tenants/<tid>/` in the pdf-assets bucket (identity role grants Put/Get only).
- Paging `ListUsersInGroup` with `NextToken` while deleting members of the same group (`deprovisioner.ts:94-112`) may skip users — **Unverified**; skipped users would lose their group when it is deleted and fall into the first bullet.
`scripts/smoke-tests/tenant-lifecycle-lambda.ts` (`EXPECT=deprovisioned`) checks only group, topic and the three partitions, so none of the above is detected.

### F-17 — Audit trail for identity/people changes
**Confirmed gap · Medium · Confidence high.**
- No durable DDB audit rows for people: `AuditLogEntry.targetEntity` covers SCHOOL/CONFIG/ACADEMIC_YEAR/… only (`audit.entity.ts:30-38`).
- Roles: only a brand-new assignment logs a structured `AUDIT` line (`roles.service.ts:203-216`). The multi-role append (`:108-143`), reactivation (`:146-182`), `updateRole` — including **permission-override grants** (`:355-358`) — and `deactivateRole` (`:505-540`) log nothing auditable and emit no event. `publishRoleAssigned`/`publishRoleRevoked` are defined (`identity-events.service.ts:478`, `:497`) and never called; `AuditLoggerService.logRoleAssigned/logRoleRevoked` (`libs/logger/src/audit-logger.service.ts:303`, `:321`) are never called. Role-sync writes are unaudited.
- Users: `AuditLoggerService` lines for create/update/delete and the GlobalRoleChanged event exist (`users.service.ts:261`, `468`, `646`, `1137`).
- Staff: employment-history rows only via the employment-status endpoint; IEMIS audit events for assignment create/edit/end; nothing for PATCH /staff, DELETE /staff.
- Guardians/portal: plain log lines only.
- Retention: identity Lambda logs are kept **one month** (`lambda-service.ts:71-73`), so the CloudWatch audit lines (and the P0.15 role line that "parent-data-dispute triage relies on") disappear after 30 days; analytics raw events last 90 days. After that only row-level `updatedBy`/`assignedBy`/`deactivatedBy` survive, and those are overwritten by each later change (no versioning).
- ARCHITECTURE.md overstates: "all identity-domain writes emit … events" (`ARCHITECTURE.md:153-155`), "`identity.user.created` triggers a tenant-seeder Lambda" and "every audit event lands in an immutable log GSI partition" (`:256-259`). The only consumer of identity domain events is the analytics aggregator rule (`analytics-stack.ts:306-324`) plus WorkspaceSettingsUpdated (`:636-650`); the seeder fires on `sbt_aws_provisionSuccess` only (`tenant-seeder-lambda.ts:80-91`). The comment that academics links `guardian.userId` from the UserCreated event (`users.service.ts:1162`, `:1217`) has no consumer behind it.

### F-18 — `USER.status` never leaves `pending`
**Confirmed defect · Low · Confidence high.** Admin-created users start `pending` (`users.service.ts:187`) and no code moves them to `active` on first sign-in (JIT only creates missing rows). The last-admin guard filters `status = active` in DynamoDB (`:1073-1077`), so pending admins are not counted (fail-safe direction, but confusing). `status` is therefore not a usable "has activated" signal for reconciliation.

### F-19 — Single-page reads treated as complete
**Confirmed defect · Low-Medium · Confidence high.** `DynamoDBClientService.query` returns one page (`dynamodb-client.service.ts:161-219`). Used as "all rows" in: last-admin count over the whole `USER#` prefix (`users.service.ts:1073-1083`), `cleanupExpiredRoles` over `USER#` (`roles.service.ts:690-696`; the prefix also holds PREFS/LOGIN_HISTORY/LOGIN_SEEN rows, so large tenants will truncate and leave expired roles active), `backfillFromStaff` with `Limit 1000` applied before the `entityType` filter over a prefix that includes ASSIGN/EMPHIST rows (`role-sync.service.ts:353-361`), and Parent/Student scope resolution capped at 1000 students per school with no paging (`data-scope.service.ts:326-336`, `:375-385`).

### F-20 — School removal leaves people references
**Risk / Policy · Low-Medium.** Hard delete of a `setup` school removes only `SCHOOL#` and `#CONFIG` (`schools.service.ts:1437-1457`); role rows, STAFF `primarySchoolId`, STAFF_ASSIGNMENT rows and departments remain. Inactive/closed schools keep active role rows and `checkPermission` does not consider school status (policy: probably intended for read-only history, but undocumented).

### F-21 — No optimistic concurrency on people rows
**Confirmed · Low-Medium.** `version` is incremented but never used in a condition on user, role, staff or student updates (e.g. `users.service.ts:432-440`, `staff.service.ts:525-533`, `students.service.ts:737-745`). `linkGuardianToUser` rewrites the whole `guardians[]` array unconditionally (`students.service.ts:1960-1977`) while provisioning runs fire-and-forget after create, so an operator edit landing in between can erase a just-written `userId` (or vice versa). Only `deleteSchool` (`schools.service.ts:1472`) and families use version conditions.

### F-22 — Tenant SETTINGS can be permanently missing
**Confirmed defect · Low · Confidence high.** The seeder swallows a non-conditional SETTINGS write failure as "Non-critical" and returns 200 (`tenant-seeder-lambda.ts:365-378`); a retry hits the METADATA conditional and returns "skipped" (`:392-401`), so SETTINGS is never written. The lifecycle smoke check does test for SETTINGS.

### F-23 — Duplicate and normalisation weaknesses
- **Users:** per-tenant pre-check on GSI1; the effective uniqueness is the pool-wide Cognito username. Duplicate USER rows for one email arise only if a Cognito user is deleted and re-created (new `sub`) while the old row survives; `findUserByEmail` then returns an arbitrary `items[0]` (`users.service.ts:1310-1323`) and a guardian may be linked to the stale id. **Risk · Low.**
- **Staff:** email and `staffUniqueId` uniqueness are pre-checks without a lock (`staff.service.ts:901-920`); terminated staff still occupy the email, so rehiring must reuse the old record. `staff.email` is stored as typed (only `gsi2pk` is lower-cased, `staff.entity.ts:236`). **Risk · Low.**
- **Students:** `emisStudentId` uniqueness is a GSI7 pre-check only; `createStudent` does not call the existing `checkDuplicate*` helpers. **Risk · Low-Medium.**
- **Guardians:** no canonical entity, so duplicates across siblings are structural (Working-as-designed for V1, but every reconciliation must key on `userId` or normalised email).
- **Email case:** users lower-cased at write; the provisioner writes the Cognito `email` attribute as typed (`provisioner.ts:97`) and `/users/me` JIT copies that raw value into `USER.email` (`auth.service.ts:630`, `:663`). Cognito email is user-changeable (`identity-provider.ts:209-210`) and is never propagated to USER/STAFF/guardian copies (the forensics script reports `CLIENT_EMAIL_CHANGE`). **Low.**
- Admin-created users get `email_verified=true` without verification (`users.service.ts:141`), which the FIN-H.4 email fallback scopes treat as proof. **Risk · Low** (fallback is flag-gated).

### F-24 — `link-guardian` accepts unvalidated identifiers
**Risk · Medium · Confidence medium.** `POST /academics/students/:id/link-guardian` takes an untyped body (`students.controller.ts:628-634`); `userId` is never checked to exist, be in the tenant, or hold a Parent role, and the `schoolId` used by `PermissionGuard` is not compared with `student.primarySchoolId` in the service (`students.service.ts:1921-1981`), so a Principal of school A may be able to edit a guardian link on a school-B student. Whether another layer blocks this is unverified.

### Working-as-designed / accepted
- Family single-family invariant residual race, documented and owner-accepted (`families.service.ts:298-312`).
- Cognito-first ordering for global role changes (`users.service.ts:1087-1099`), with drift detectable by `ROLE_MISMATCH`.
- Seeder METADATA create-once conditional (`tenant-seeder-lambda.ts:334-338`); provisioner per-step create-if-missing (apart from F-01).
- `getStaffByEmail` tenant filter without `Limit` (`staff.service.ts:848-863`) — correct.

### Unverified / side notes
- `AuthService.login` uses `ADMIN_USER_PASSWORD_AUTH` (`auth.service.ts:80`) while the tenant app client sets `adminUserPassword: false` (`identity-provider.ts:234`); if `COGNITO_CLIENT_ID` is that client, `/auth/login` (and its JIT) cannot succeed and `/users/me` is the only live JIT path.
- `scripts/cleanup-orphans/README.md:44-58` embeds a real AWS account id, and `:21` a production tenant identifier, contrary to the CLAUDE.md deploy-evidence hygiene rule (values deliberately not repeated here). Policy item.

---

## 5. Existing reconciliation / forensic tooling

| Script | Mode | What it checks |
|---|---|---|
| `scripts/operations/identity-claims-forensics.ts` | read-only | Cognito ↔ identity: `MISSING_TENANT_ATTRIBUTE`, `NOT_IN_TENANT_GROUP`, `IN_OTHER_TENANT_GROUP`, `NO_IDENTITY_USER`, `IDENTITY_TENANT_MISMATCH`, `IDENTITY_ROWS_MULTI_TENANT`, `IDENTITY_ROW_NOT_IN_POOL`, `LOGIN_HISTORY_OTHER_TENANT`, `ROLE_MISMATCH`, `TENANT_METADATA_MISMATCH`, CloudTrail client-attribute writes. The closest thing to a Cognito ↔ app-user reconciler. Does not look at role rows, staff or guardians. |
| `scripts/operations/identity-roles-consistency.ts` | read-only | ROLE_ASSIGNMENT rows where `roles[]` lacks `role` (the F-02 signature). |
| `scripts/operations/identity-parent-billing-overrides.ts` | read-only | Active Parent/Student rows whose overrides allow `billing:create`. |
| `scripts/operations/identity-backfill-tenant-groups.ts` | dry-run / `--apply` / `--undo` | Adds missing tenant-group memberships, cross-checked against a USER row. |
| `scripts/operations/academics-student-roster-backfill.ts` | dry-run default | Repairs student GSI1 roster vs `primarySchoolId`. |
| `scripts/smoke-tests/tenant-lifecycle-lambda.ts` | read-only | Provisioned: group with ≥1 user, topic, METADATA `tenantTag`/`alertTopicArn`, SETTINGS. Deprovisioned: group/topic gone, 3 partitions empty. |
| `scripts/smoke-tests/sprint4-portal-access.ts`, `parent-portal-smoke.ts`, `student-portal-smoke.ts`, `rbac-smoke-test.ts`, `identity-service-flow.ts` | live API, token-driven | Functional checks of parent/student account creation, linking, scopes and RBAC; not data reconciliation. |
| `scripts/cleanup-orphans/*` | mixed, throwaway (Sprint 0.5) | `sweep-tenant-rows.ts` (5 tables incl. analytics, whitelisted tenants), `verify-sbt-state.ts` (SBT rows inactive), `orphan-school-configs.ts` (CONFIG without SCHOOL). |

Gaps: nothing reconciles role rows ↔ users ↔ schools, staff ↔ users ↔ Cognito state, guardian portal flags ↔ accounts, STAFF embedded assignments ↔ STAFF_ASSIGNMENT rows, or post-deprovision Cognito residue.

**Events on people changes** (source `edforge.identity-service` unless noted; all fire-and-forget via `EventServiceBase.publishEvent`, `libs/events/src/event-service.base.ts:156-195`): UserCreated / UserUpdated / UserDeleted, GlobalRoleChanged, SchoolRoleChanged (only from `changeRole`), StaffCreated, StaffStatusChanged, StaffAssigned, StaffAssignmentEnded; academics StudentCreated / StudentUpdated / StudentTransferred; analytics-native (`edforge.analytics`) UserCreated/UserUpdated/UserDisabled/AuditLogged/Login*/Session*. **Not emitted:** RoleAssigned, RoleRevoked, staff PATCH/DELETE, guardian link/unlink, portal grant, student delete, family changes (deliberately, `families.service.ts:16-19`). **Consumers:** only the analytics aggregator (`analytics-stack.ts:306-324`) — metrics plus a 90-day raw landing copy. No service consumes identity events to keep academics in step.

---

## 6. Proposed read-only reconciliation checks (not implemented)

All checks run per tenant: `Query` the tenant partition (`tenantId = :t`), never `Scan` the pooled table, fully paginated with `LastEvaluatedKey`, `ConsistentRead` where offered. Output CSV to `$EDFORGE_DEPLOY_LOG_DIR` (ids only), exit 0 clean / 2 findings / 1 error, matching the existing scripts' contract. Cognito via `ListUsers` (filter `"custom:tenantId" = …` is not supported for custom attributes, so page the pool once, index by `sub` and `custom:tenantId`) plus `ListUsersInGroup(<tid>)`.

**Load step (identity table, one pass per tenant):** bucket rows by `entityType` / SK shape: USER (`USER#x` with no further `#`), ROLE (`USER#x#ROLE#s`), PREFS, SESSION, STAFF (`STAFF#x`), STAFF_ASSIGNMENT, SCHOOL, METADATA. Treat any `USER#…#ROLE#…` row lacking `entityType` as a phantom (F-05). **Academics table:** STUDENT rows (with `guardians[]`), FAMILY, FAMILY_MEMBER, ENROLLMENT.

| ID | Check | Logic | Finding codes |
|---|---|---|---|
| R1 | Users without role rows | USER with `globalRole = TenantUser`, `status ≠ inactive`, and zero ROLE rows with `isActive = true` and (`expiresAt` absent or future). Split by whether a STAFF row has `userId = user` (staff whose role sync failed) or a guardian/`portalUserId` link exists (portal user whose role assignment failed). | `USER_NO_ACTIVE_ROLE`, `STAFF_USER_NO_ROLE`, `PORTAL_USER_NO_ROLE` |
| R2 | Role rows without user / school | ROLE row whose `userId` has no USER row; ROLE whose `schoolId` has no SCHOOL row; ROLE active while SCHOOL `status ∈ {inactive, closed}`; ROLE lacking `entityType`/`role`; ROLE where `roles[]` lacks `role` (reuse `findStaleRoles`); `isActive=true` but `expiresAt` past. | `ROLE_ORPHAN_USER`, `ROLE_ORPHAN_SCHOOL`, `ROLE_ON_CLOSED_SCHOOL`, `ROLE_PHANTOM`, `ROLE_STALE_SET`, `ROLE_EXPIRED_ACTIVE` |
| R3 | Role rows on deactivated users | USER `status ∈ {inactive, suspended}` with any active ROLE row; USER inactive with DDB SESSION `status = active` and refresh expiry in future. | `INACTIVE_USER_ACTIVE_ROLE`, `INACTIVE_USER_LIVE_SESSION` |
| R4 | Cognito ↔ app users | For Cognito users with `custom:tenantId = t`: no USER row with `userId = sub` (excluding `FORCE_CHANGE_PASSWORD`), `Enabled = false` while USER `status = active`, `Enabled = true` while USER `inactive`, not in group `t`, member of any other tenant group, `custom:userRole ≠ globalRole`, Cognito `email` ≠ USER.email (case-insensitive). For USER rows: `sub` not in pool. Largely extends `identity-claims-forensics.ts`; add the enabled/status and email comparisons. | `COGNITO_NO_APP_USER`, `ENABLED_MISMATCH`, `APP_USER_NO_COGNITO`, `IN_OTHER_TENANT_GROUP`, `EMAIL_DRIFT` |
| R5 | Guardians with portal flag vs account | For each STUDENT guardian: `hasPortalAccess = true` and no `userId` → orphan flag; `userId` set but no USER row, or USER inactive, or Cognito user missing/disabled; `userId` set but no active ROLE at `student.primarySchoolId` containing `Parent` in effective roles; guardian `email` ≠ linked USER.email (case-insensitive). Same for `portalUserId` with `Student`. Inverse: active ROLE containing `Parent` whose user is not `guardian.userId` on any non-inactive student at that school (residual access after guardian removal/transfer). | `GUARDIAN_FLAG_NO_ACCOUNT`, `GUARDIAN_LINK_DANGLING`, `GUARDIAN_LINK_DISABLED`, `GUARDIAN_NO_PARENT_ROLE`, `GUARDIAN_EMAIL_DRIFT`, `PARENT_ROLE_NO_CHILD`, `STUDENT_PORTAL_*` |
| R6 | Terminated staff with access | STAFF `employmentStatus ∈ {terminated, retired, resigned}` or `status = inactive`, with `userId` set and any of: active ROLE row; USER `status = active`; Cognito `Enabled = true`; USER `globalRole = TenantAdmin`; active DDB session. Also STAFF active with USER inactive (contradiction the other way). | `TERMINATED_STAFF_ACTIVE_ROLE`, `TERMINATED_STAFF_ENABLED_LOGIN`, `TERMINATED_STAFF_TENANT_ADMIN`, `ACTIVE_STAFF_INACTIVE_USER` |
| R7 | Staff ↔ user bridge | STAFF with `userId` but USER missing; USER.staffId ≠ the STAFF whose `userId` points back; more than one STAFF per `userId`; USER.staffId set but no STAFF row. | `STAFF_USER_DANGLING`, `BRIDGE_MISMATCH`, `MULTI_STAFF_PER_USER` |
| R8 | Staff assignment consistency | Embedded `schoolAssignments[]` entries without `endDate` vs STAFF_ASSIGNMENT rows `assignmentStatus = active` — set difference by `schoolId`; >1 active `isPrimary` row per staff; `Staff.primarySchoolId` not among active assignments; active STAFF_ASSIGNMENT with `userId` staff and no active ROLE at that school; assignment `schoolId` with no SCHOOL. | `ASSIGN_EMBEDDED_ONLY`, `ASSIGN_ROW_ONLY`, `MULTI_PRIMARY`, `PRIMARY_NOT_ASSIGNED`, `ASSIGN_NO_ROLE`, `ASSIGN_ORPHAN_SCHOOL` |
| R9 | Duplicate emails | Identity: group USER rows by `lower(trim(email))` within tenant → >1 row; across tenants via GSI1 `EMAIL#…` partitions with >1 distinct `gsi1sk`. STAFF: group by `lower(trim(email))` within tenant (include terminated, flag separately). Guardians: group by normalised email across students → distinct `userId`s > 1 (same parent linked to different accounts) or mix of linked/unlinked (sibling missing link). Students: duplicate `emisStudentId`; same (normalised name, DOB, school). | `DUP_USER_EMAIL`, `DUP_STAFF_EMAIL`, `GUARDIAN_SPLIT_IDENTITY`, `DUP_EMIS_STUDENT_ID`, `PROBABLE_DUP_STUDENT` |
| R10 | Transfer / family residue | FAMILY_MEMBER whose student's `primarySchoolId` ≠ `FAMILY.schoolId`; student with >1 live family; `status = active` student with no `enrolled` ENROLLMENT in the current year; ENROLLMENT `transferred` row overwritten (detect: destination row with `entrySource = transfer` whose `previousSchoolId` equals its own school). | `FAMILY_CROSS_SCHOOL`, `MULTI_FAMILY`, `ACTIVE_NO_ENROLLMENT` |
| R11 | Post-deprovision residue | For a deprovisioned tenant id: any Cognito user with that `custom:tenantId`; any item under that PK in identity/academics/finance (catches JIT/post-auth resurrection); analytics landing/user-session/metrics rows; S3 `tenants/<tid>/` objects. Add to `tenant-lifecycle-lambda.ts EXPECT=deprovisioned`. | `RESIDUAL_COGNITO_USER`, `PARTITION_RESURRECTED`, `ANALYTICS_RESIDUE`, `S3_RESIDUE` |
| R12 | Tenant metadata | METADATA present but SETTINGS missing; `cognitoUserPoolId` ≠ current pool output; tenant group has 0 users with `custom:userRole = TenantAdmin` whose `custom:tenantId` = tenant (catches F-01 "no admin" tenants). | `SETTINGS_MISSING`, `POOL_MISMATCH`, `NO_TENANT_ADMIN` |

Suggested order of value: R6, R5, R2/R3, R4 (extend forensics), R12, R11, then R7–R10.

---

## 7. Suggested remediation priorities (for the owner; not implemented)

1. F-01: refuse adopting a user whose `custom:tenantId` differs; deprovisioner skips/alerts on such users.
2. F-02: make role-sync use the same `roles[]` append/replace logic as `RolesService`; record grant source per role.
3. F-03 / F-12: one "revoke access" routine (roles + Cognito disable + `invalidateAllUserSessions` + USER status) called from terminate, DELETE staff, PATCH staff status, DELETE user; strip `employmentStatus`/`status` from the generic PATCH.
4. F-04 / F-05: filter inactive/expired in `getRole`; add `attribute_exists(entityKey)` to deactivation updates.
5. F-06 / F-07: persist `hasPortalAccess` only after a link succeeds (or store a `portalProvisioningStatus`), let school-level roles provision via an internal call, and fail the parent-account call when the role write fails.
6. F-17: durable people audit rows (or raise identity log retention), wire RoleAssigned/RoleRevoked including override changes.
7. F-13 / F-14: conditional put on transfer destination; fix `Limit:1` guard; cascade portal/role/family consequences of transfer and deactivation.
