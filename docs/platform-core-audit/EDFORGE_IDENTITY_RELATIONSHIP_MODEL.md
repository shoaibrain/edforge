# EdForge Identity & Relationship Model

**Status:** audit artifact, read-only. Describes the **current implementation** at backend `7f5cbe0` / frontend `751f501` (both `main`, 2026-11-16). Section 7 is clearly marked as a **proposal** and is not implemented.

Companion documents: [Current State](EDFORGE_CORE_CURRENT_STATE.md) · [IAM & People Audit](EDFORGE_IAM_PEOPLE_AUDIT.md) · [Readiness Plan](EDFORGE_CORE_PRODUCTION_READINESS_PLAN.md).

Paths: `ID/` = `server/application/microservices/identity/src/`, `AC/` = `server/application/microservices/academics/src/`, `FE/` = `edforge-saas-frontend/`.

---

## 1. The stores and who owns what

| Store | Owns | Notes |
|---|---|---|
| **Cognito user pool (one, shared by every BASIC tenant)** | Credentials, `sub`, username (= lower-cased email), `email`, `email_verified`, `custom:tenantId`, `custom:userRole` (global role), `custom:tenantTier`, `custom:tenantName`; group membership (one group per tenant id); `Enabled`; `UserStatus` | `server/lib/tenant-template/identity-provider.ts:60-253`. Client may write `email` only (`:206-210`, FIN-H.1 fixed). One username ⇒ one person can belong to **one tenant only**. |
| **Identity table `edforge-identity-<tier>`** | USER, USER_PREFERENCES, ROLE_ASSIGNMENT, SESSION, LOGIN_HISTORY, TENANT METADATA, WORKSPACE_SETTINGS, SCHOOL (+CONFIG, DEPT), STAFF, STAFF_ASSIGNMENT, STAFF_EMPLOYMENT_HISTORY, AUDIT_LOG (school/config only) | PK `tenantId` = bare tenant UUID; SK `entityKey`. |
| **Academics table `edforge-academics-<tier>`** | STUDENT (with **embedded** `guardians[]` and `emergencyContacts[]`), ENROLLMENT, SECTION_ENROLLMENT, FAMILY, FAMILY_MEMBER | Same key convention. |
| **Finance table** | Student accounts, invoices, agreements… | Reads guardian/parent ownership via academics `linked=true` scope. |

Tenant isolation on the base table is enforced by STS session policy `dynamodb:LeadingKeys = tenantId` (`server/application/libs/auth/src/policies.json`); **GSI queries are not LeadingKeys-restricted** (`server/lib/tenant-template/ecs-dynamodb.ts:362`), so index isolation is application code (GSI values carry a `TENANT#{tid}` prefix where tenant-scoped; identity GSI1 `EMAIL#` and staff GSI2 `EMAIL#` partitions are cross-tenant and filtered in code).

## 2. Concept → representation map

The audit brief asked whether Person, User Identity, Staff Profile, Employment, School Membership, Role Assignment, Guardian Relationship and Student are separate, combined or derived. The answer today:

| Concept | Representation today | Separate / combined / derived | Key evidence |
|---|---|---|---|
| **Person** | **No Person entity.** A human appears as a Cognito user, a USER row, a STAFF row, one guardian object per child, and/or a STUDENT row — linked only by ids where links exist. | Absent | — |
| **User identity (platform account)** | Cognito user + `USER#{userId}` row, `userId == sub` | Separate | `ID/common/entities/user.entity.ts`; `ID/users/users.service.ts:150` |
| **Global role** | `custom:userRole` claim, mirrored to `USER.globalRole`: `TenantAdmin` \| `TenantUser` | Attribute of identity | `packages/shared-types/src/schemas/identity/user.schema.ts:22`; JWT read at `libs/auth/src/jwt.strategy.ts:173-182` |
| **School membership** | Existence of an **active ROLE_ASSIGNMENT row** at that school. There is no separate membership record. | Derived from role rows | `ID/common/entities/role-assignment.entity.ts:30-75`; SK `USER#{uid}#ROLE#{schoolId}` |
| **Role assignment** | One row per (user, school): `role` (primary), `roles[]` (multi-role), `permissionOverrides[]`, `isActive`, `expiresAt`, `previousRole` | Separate, but **one row per school conflates all grants** (staff, parent, admin-assigned) | `role-assignment.entity.ts:105-108` (`effectiveSchoolRoles` trusts `roles[]` only if it contains `role`) |
| **Staff profile** | `STAFF#{staffId}` with demographics, `role` (HR job role, 11 snake_case values), `employmentStatus`, `status`, `userId?` | Separate | `ID/common/entities/staff.entity.ts:25-239` |
| **Employment** | Fields on STAFF (`employmentStatus`, `hireDate`, `terminationDate`, `terminationReason`) + `STAFF_EMPLOYMENT_HISTORY` rows (status transitions only) | Combined into STAFF + history | `staff.entity.ts:156-164`; `staff-employment-history.entity.ts` |
| **Staff ↔ school** | **Two parallel sources:** embedded `STAFF.schoolAssignments[]` and first-class `STAFF_ASSIGNMENT` rows. Neither is the authorization record; role-sync derives ROLE rows from them. | Duplicated | `staff.service.ts:654-760` (embedded, no caller) vs `staff-assignment.service.ts:58-195` |
| **Student** | `STUDENT#{studentId}` in academics; `status` = `pending` until first enrollment, then `active`; soft delete = `status:'inactive'`; `portalUserId` links a Student login | Separate | `AC/common/entities/student.entity.ts`; `students.service.ts:282`; `enrollment.service.ts:219-223` |
| **Guardian** | **Embedded object in `STUDENT.guardians[]`**, new `guardianId` per child. Fields: relationship (5-value enum), names, email, phone, `isPrimary`, `hasPortalAccess`, `canPickup`, `userId?` | **Duplicated per student**; no guardian identity across siblings except a linked `userId` | `student.entity.ts:70-71, 186-202` |
| **Guardian ↔ platform account** | `guardians[i].userId == sub` (written by `linkGuardianToUser`) **plus** a separate Parent ROLE row at the school | Two independent writes; nothing enforces both | `students.service.ts:1921-1981`; `ID/users/users.service.ts:1164-1235` |
| **Emergency contact** | Separate `emergencyContacts[]` on STUDENT (name/relationship/phone/priority), unlinked to guardians | Separate, unlinked | `student.entity.ts:80-81, 207-214` |
| **Authorized pickup** | `guardian.canPickup` (default true) | Attribute | `student.entity.ts:197` |
| **Legal guardian / financially responsible / lives-with / custody restriction / effective dates** | **Not modelled** (legal guardian only as `relationship:'guardian'`) | Absent | — |
| **Household / family** | `FAMILY` + `FAMILY_MEMBER` (academics): operator-curated, single-school, used for billing; `primaryContact` is a by-value snapshot, "NOT a foreign key" | Separate, unlinked to guardians | `AC/common/entities/family.entity.ts:12-119`; flag `FAMILY_GROUPS_ENABLED=true` (`server/service-info.txt:178`) |
| **Sibling** | Only via shared FAMILY membership (`GET /academics/students/:id/family`). Not derived from shared guardians. For parents, "my children" is implicitly every student at the active school whose guardian copy carries their `userId`. | Derived (two unrelated ways) | `AC/families/families.service.ts:420-468`; `AC/common/services/data-scope.service.ts:317-356` |
| **Portal access (parent)** | Three different things share the name: (1) `guardian.hasPortalAccess` flag — client intent on create, never cleared; (2) `guardian.userId` link — never returned to the UI; (3) Parent ROLE row at the school | Three unsynchronised facts | `students.service.ts:222-228`; `student.mapper.ts:326-358`; `role-sync.service.ts:144-234` |
| **"System access" (staff)** | Not stored or computed server-side. UI shows `!!staff.userId`. | Derived in UI only | `FE/apps/people/src/components/staff/StaffTable.tsx:189-196`, `AccessChip.tsx:10-19` |

## 3. Relationship diagram (current)

```
                ┌──────────────────────────── Cognito (shared BASIC pool) ────────────────────────────┐
                │  user: sub, username=email, custom:tenantId, custom:userRole, Enabled, UserStatus     │
                │  group: <tenantId>                                                                     │
                └───────────────┬───────────────────────────────────────────────────────────────────────┘
                                │ sub == userId
                                ▼
IDENTITY   USER#{userId} (globalRole, status, staffId?) ◄── staffId ──┐
             │                                                         │  (back-link written only by createUser)
             │ 1..n per school                                         │
             ▼                                                         │
           USER#{userId}#ROLE#{schoolId}                               │
             role, roles[], permissionOverrides[],          STAFF#{staffId} (role=HR job, employmentStatus,
             isActive, expiresAt                              status, userId?, primarySchoolId,
             ▲         ▲            ▲                         schoolAssignments[] ◄─ duplicated ─► STAFF#…#ASSIGN#…)
             │         │            │                                 │
   RolesService   RoleSyncService   RoleSyncService                   │ role-mapper (one-way, best-effort)
   (admin UI)     (staff create/    (parent/student account)          └──────────────► writes ROLE row
                   assign/terminate)
                                                   ▲
ACADEMICS  STUDENT#{studentId}                     │ Parent ROLE must exist separately
             status (pending→active→inactive)     │
             portalUserId ─────────────────────────┤ (Student ROLE must exist separately)
             guardians[]: {guardianId, email, hasPortalAccess, userId?} ──┘
             emergencyContacts[]
           FAMILY#{fid} (schoolId, primaryContact snapshot) ── FAMILY_MEMBER#{fid}#{sid}
           ENROLLMENT#{school}#{year}#{sid}
```

**By-reference links, none enforced by the store:** `USER.staffId`, `STAFF.userId`, `ROLE.userId/schoolId`, `STAFF_ASSIGNMENT.staffId/schoolId`, `guardian.userId`, `STUDENT.portalUserId`, `FAMILY_MEMBER.studentId`, `ENROLLMENT.studentId/schoolId`.

**By-value copies never re-synced:** names and email across Cognito ↔ USER ↔ STAFF ↔ STAFF_ASSIGNMENT.staffName ↔ guardian copies ↔ FAMILY_MEMBER.studentName ↔ ENROLLMENT.studentName.

## 4. Authorization derivation (how "effective access" is computed today)

```
request ─► API GW TOKEN authorizer (ID token only, issuer check = warn) ─► service Lambda
        ─► JwtAuthGuard (passport-jwt pinned to BASIC pool issuer + client)
             TenantContext ← JWT only: tenantId, userId(sub), email, globalRole
        ─► SessionRevokedGuard (identity only; DDB token-hash lookup, fail-open, 30 s cache)
        ─► GlobalRoleGuard (if attached) — JWT globalRole
        ─► PermissionGuard (if @RequirePermission present; NO-OP without it)
             TenantAdmin (JWT) → allow
             else schoolId from route/query/body → identity checkPermission:
                 ROLE row missing / !isActive / expired → deny
                 override deny → deny; override allow → allow
                 union DEFAULT_ROLE_PERMISSIONS over effectiveSchoolRoles
             academics/finance cache the decision 5 min per warm instance
        ─► Service-layer row scope (academics DataScopeService) — only where the service calls it:
             TenantAdmin → whole tenant; Principal/VP/Staff → school;
             Teacher → own sections (via USER.staffId); Parent → students whose guardian.userId == sub
             (first GSI1 page only); Student → portalUserId == sub (or verified-email fallback)
             role comes from identity GET /users/:id/roles/:schoolId — which ignores isActive/expiry
```

Facts that matter for "effective access":
- **TenantAdmin is decided by the JWT claim only.** `verifyDynamoRole` exists (`ID/common/guards/permission.guard.ts:101-117`) but no route uses it. A demoted or disabled TenantAdmin keeps the claim until the ID token expires (Cognito default 60 min).
- **User `status` is never consulted by any guard.** Disabling in Cognito stops sign-in and refresh; existing ID tokens keep working.
- **School membership is re-read per request in identity**, cached 5 min in academics/finance.
- **Row-level scope is opt-in per service method.** Routes that rely only on `PermissionGuard` with `students:view` expose whole-school data to Parent and Student roles (families, sections, timeline — see audit SEC-05/06).
- The frontend computes permissions from its **own static matrix** (`FE/packages/abac/src/permissions.ts:130-402`); the backend's `/users/me/permissions` is never called.

## 5. Role vocabularies (three, orthogonal)

| Dimension | Values | Stored | Shown as |
|---|---|---|---|
| Global role | `TenantAdmin`, `TenantUser` (frontend calls it `StandardUser`) | Cognito claim + USER | "Tenant Admin" / "Standard User" / "Admin" / "User" / "Tenant User" (six spellings) |
| School role (authorization) | Principal, VicePrincipal, Teacher, Accountant, Staff, Counselor, Nurse, Student, Parent | ROLE rows | Security Policies role rail; Assign User modal (offers 6 of 9) |
| HR job role | teacher, principal, vice_principal, counselor, librarian, nurse, admin_staff, support_staff, it_staff, substitute, contractor | STAFF.role | Staff Directory "Principal"/"Teacher" |

Mapping HR → school role is one-way and best-effort (`ID/common/utils/role-mapper.ts:13-29`); nothing maps to Accountant; RBAC changes never flow back to `STAFF.role`.

## 6. Lifecycles as implemented

### 6.1 Platform account
| State (conceptual) | Where it lives | Observable to operators? |
|---|---|---|
| Identity created | Cognito user | No (Cognito `UserStatus` is never stored or shown) |
| Invitation sent | Cognito invite email at `AdminCreateUser` | No |
| Provider accepted / delivered / bounced | SES aggregate CloudWatch metrics only | **No per-recipient record** |
| Invitation expired | Cognito temp-password 7-day default | No; user is stuck (ForgotPassword refused in FORCE_CHANGE_PASSWORD; no resend endpoint) |
| Activated / first sign-in | Cognito CONFIRMED; `USER.lastLoginAt` | Partially (last login). `USER.status` stays `pending` forever. |
| Suspended / deactivated | Cognito `Enabled=false` + USER.status | Yes (User Accounts page, which is unlinked in the nav) |
| Access revoked (school) | ROLE row `isActive=false` | No per-user role view in the UI |
| Sessions invalidated | Only on global-role change and explicit revoke-all | — |
| Deleted | Soft: Cognito disabled + roles deactivated + status inactive | Shown as inactive |

### 6.2 Staff employment
Create → `employmentStatus:active`, `status:active`. Terminate via **three paths with different effects**:
1. `PATCH /staff/:id/employment-status` — sets terminal status, `status:inactive`, deactivates **all** role rows (including Parent), writes history. **Unreachable from the UI** (UI uses POST).
2. `PATCH /staff/:id` (Edit modal) — writes `employmentStatus` raw: no history, no role change.
3. `DELETE /staff/:id` — sets `terminated/inactive`: no role change, no history.
None disables Cognito, flips USER.status, revokes sessions or demotes TenantAdmin. Rehire leaves `status:inactive` and restores no roles. Creating or editing an assignment for a terminated person **reactivates** their role row.

### 6.3 Guardian / portal
Create student with `hasPortalAccess:true` → flag persisted immediately → fire-and-forget provisioning (identity `POST /users/parent-accounts` (TenantAdmin-only) → Parent role via role-sync (overwrites any staff role at that school) → academics `link-guardian` writes `userId`). Grant from Family tab → two browser-driven calls with no compensation. Remove guardian → link disappears with the array element; account and Parent role remain. Transfer → student moves school; Parent/Student roles and family stay at the old school. Withdraw/graduate → links remain; parent keeps seeing the child.

## 7. Proposed target model (PROPOSAL — not implemented; requires owner decisions)

This is the **smallest** set of changes that would make the model coherent. It reuses existing tables and keys; nothing here requires a new service.

1. **Guardian link index, not a Guardian rewrite (phase 1).** Keep `guardians[]` on STUDENT for compatibility, but add sparse link rows in academics: `GUARDIAN_LINK#{userId}#{studentId}` (or a sparse GSI on a `guardianUserIds` attribute) written in the same `TransactWriteItems` as the guardian update. Parent scope reads these rows (paginated by construction) instead of scanning a school partition. Expose `linkStatus: none | pending | linked | broken` on `GuardianDto`; derive `hasPortalAccess` from it.
2. **Person-level guardian identity (phase 2, owner decision).** A `GUARDIAN#{guardianPersonId}` record (names, contacts, optional `userId`) referenced by `STUDENT_GUARDIAN#{studentId}#{guardianPersonId}` association rows carrying relationship, `isLegalGuardian`, `isFinanciallyResponsible`, `livesWith`, `canPickup`, `isEmergencyContact`, `portalAuthorized`, `restrictions`, `effectiveFrom/To`. This gives dedupe, a guardian directory and derived siblings in one home.
3. **Grant-source on role rows.** Keep one ROLE row per (user, school), but record `grants: [{role, source: 'staff'|'guardian'|'student'|'admin', sourceId, grantedBy, grantedAt}]` and compute `roles[]` from active grants. Role-sync then adds/removes its own grant without overwriting others (fixes teacher-who-is-parent demotion and termination removing Parent).
4. **Explicit account-state projection.** A server-computed `accessStatus` on USER and STAFF responses: `none | invited | invite_expired | active | disabled` derived from Cognito `UserStatus`/`Enabled` + USER + active grants; and an `INVITE#` history row per send/resend with SES message id and, if SES event destinations are enabled, delivery/bounce outcome.
5. **One lifecycle command per transition** (terminate, suspend, rehire, revoke-portal) that applies the owner-approved policy across STAFF, ROLE grants, Cognito, sessions and audit — idempotent, outbox-backed for the cross-service parts.
6. **Durable audit rows** for every USER/ROLE/STAFF/guardian-link mutation (actor, before/after, reason), extending the existing `AuditedWriteService`.

Decisions required before (2)–(5): see the Readiness Plan, Sprint 0.
