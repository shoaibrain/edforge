# E — Cross-module authorization and tenant/school isolation (Core ⇄ Academics ⇄ Finance)

**Type:** read-only security audit. No file changed, no git mutation, no call to a deployed system.
**Tree:** backend `main` at `7f5cbe0` (merge of #908, 2026-11-16); frontend `main` at `751f501`.
**Caveat:** both clones are **shallow**. The backend graft roots include `a1c586f` and `18caa9f`, so
commits for several Sprint H and Sprint 1 items predate the visible history. Where no SHA is visible,
evidence is the code on `main` plus the PR numbers recorded in `docs/operations/finance-go-live-checklist.md`.

Path abbreviations: `ID/` = `server/application/microservices/identity/src/`, `AC/` = `.../academics/src/`,
`FN/` = `.../finance/src/`, `LIB/` = `server/application/libs/`.

---

## 1. Executive summary

Finance has become the best-defended module. Every school-wide read and every write sits behind an
allowlist guard (`FinanceStaffGuard`). Family reads check ownership through a paginated "linked
students" scope. Finance entity keys include `schoolId`, and its GSI keys include the tenant. The
Finance plan's identity and access items (Sprint H and Sprint 1) are all merged. Only the enforcement
phase of the JWT tenant-claim check (FIN-1.8) is not switched on.

The weaknesses sit in **Core (identity)** and **Academics**, which Finance depends on but which the
plan scoped only narrowly (FIN-1.15). Of the issues below, **nine are confirmed defects of High or
Medium-High severity**:

1. **Identity role delegation ignores `isActive` and `expiresAt`.** A deactivated Principal can
   re-activate their own assignment (`PATCH /users/<self>/roles/<school> {isActive:true}`). A
   Principal can also grant any permission override, which gets around the seniority-based
   escalation check.
2. **The internal service key can be computed from public data**:
   `sha256("edforge-internal-api-key:" + tenantName)`, where `tenantName` defaults to `basic`. The
   `/internal/*` routes are routed through the public API-B behind the ordinary tenant authorizer, so
   any signed-in tenant user who knows the key can call the finance webhooks *as TenantAdmin*. For
   example, `student-withdrawn` cancels every draft invoice of any student, with no check that the
   student exists at the school.
3. **IEMIS reporting snapshots** (`GET /reporting/snapshots…`, including `/download`) have no
   authorization. A Parent or Student can list any school's snapshots and mint a presigned URL for the
   Flash I CSV: names, date of birth, gender, caste/ethnicity, mother tongue and disability for the
   whole school.
4. **Academics student writes are not bound to the school.** `PATCH`/`DELETE /academics/students/:id`,
   `/descriptors` and `/link-guardian` never compare the student's school with the school the guard
   checked. Create, import and the POST duplicate check trust `body.schoolId`, while the guard prefers
   `?schoolId`. A Principal or VP of school A can therefore change, deactivate or re-link guardians
   for students of school B, or create students at school B.
5. **Academics per-student reads work across schools.** For every school-scope role (Principal, VP,
   Accountant, Staff, Counselor, Nurse), `DataScopeService.isStudentInScope` returns `true` for *any*
   studentId. Grades, attendance, enrollment history and SSA reads never filter by school, so staff of
   school A read any tenant student's academic record. FIN-1.15 fixed only `GET /students/:id`.
6. **Some academics routes have no data scope at all.** `GET /students/:id/timeline` and
   `GET /students/:id/sections` answer any role, Parent and Student included, for any studentId. The
   timeline reads the bare-`studentId` GSI2 key, which also makes it a cross-tenant read path for a
   known UUID. `GET …/enrollments/export` gives a Parent or Student the whole school's enrollment CSV.
   The families routes give any `students:view` holder every family's primary-contact phone and email.

The rest of this report gives the plan cross-reference (§2), how authorization works today (§3), the
findings (§4–5), answers to the brief's questions (§6), route coverage (§7) and recommended fixes (§8).

---

## 2. Finance plan cross-reference (FIN-H.1, FIN-H.2, FIN-1.0 … FIN-1.16)

Deploy status comes from `docs/operations/finance-go-live-checklist.md:9-15`, written 2026-11-14:
"In production (main == prod) are Sprint H and Sprints 0–6". `docs/deploys/INDEX.md` has **no entry
after 2026-09-22** (`INDEX.md:32`). The checklist says each deploy PR is the record and that a
sanitised summary belongs in INDEX.md (`checklist:23-25`), but none was added for Sprints H to 11. That
is a documentation gap, not a code gap. The FIN-10.3 security verification report
(`docs/operations/finance-security-verification-report.md`) is still an **unfilled template**: every
field reads `____`.

| Item | Status | Evidence |
|---|---|---|
| FIN-H.1 Remove auth claims from client write attributes | **Merged + deployed** (2026-11-13 per checklist) | `server/lib/tenant-template/identity-provider.ts:209-210` (`writeAttributes` = email only), `:219` (custom attributes read-only); self sign-up off `:67` (FIN-H.5 `bfcf656`); deploy merge `c14218f` (#714); checklist row 1.1 cites #712 |
| FIN-H.2 Forensic check of the user pool | **Merged (script); outcome not committed** | `scripts/operations/identity-claims-forensics.ts` + spec (added in the #714 diff); follow-ups `1307731`, `5842b13`, `3c47440`. Checklist `:33,:73`: "forensics outcome is recorded by the owner", not in the repo |
| FIN-1.0 Multi-role spike | **Merged** | `docs/finance/spikes/fin-1.0-multi-role-access.md`; `FN/__tests__/multi-role-access.spec.ts:7`; `FN/common/guards/finance-staff.guard.spec.ts:43-47` (Teacher+Parent refused) |
| FIN-1.1 `FinanceStaffGuard` allowlist | **Merged** | `FN/common/guards/finance-staff.guard.ts:16-49`; `FN/common/auth/finance-access.ts:14` (Principal, VicePrincipal, Accountant); `assertStaff` has 0 hits in finance src; `FN/__tests__/module-wiring.spec.ts:80,248-251`; checklist #695 |
| FIN-1.2 Guard parent-reachable writes | **Merged** | All discount-rule, fee-structure, credit-note and refund writes carry `PermissionGuard, FinanceStaffGuard` (`scripts/audit/finance-access-matrix.txt:17-50`); `086269e`; checklist #696 |
| FIN-1.3 Guard school-wide reads | **Merged** | `FN/student-accounts/student-accounts.controller.ts:36-37,70-71`; `FN/invoices/invoices.controller.ts:688-689` (export); `FN/dashboard/dashboard.controller.ts:21-22`; credit-notes and refunds lists (matrix `:52-70`) |
| FIN-1.4 Gate audit export | **Merged** | `FN/audit/audit.controller.ts:38-40`; non-admins must send `?schoolId` (PermissionGuard 400, FinanceStaffGuard checks that school) |
| FIN-1.5 authz-coverage role column | **Merged; CI not running** | `scripts/audit/finance-access-matrix.txt`; `scripts/audit/authz-coverage.ts:55`; `.github/workflows/authz-coverage.yml`; `0d91000` (family-tier ownership check). Checklist `:75`: GitHub Actions blocked by account billing |
| FIN-1.6 JWT tenant-claim check (warn) | **Merged, flag off** | `LIB/auth/src/jwt.strategy.ts:34-59,124-138`; `AUTH_CLAIM_CHECK` unset, so `off` (checklist `:88`) |
| FIN-1.7 Backfill tenant-group membership | **Merged (script); run not evidenced** | `scripts/operations/identity-backfill-tenant-groups.ts` (+spec); `7adff21` |
| FIN-1.8 JWT claim check (enforce) | **Partial**: code merged, enforcement not enabled | Same code path (`jwt.strategy.ts:134-136`); depends on FIN-1.7 and 7 days of zero metric |
| FIN-1.9 Remove `billing:create` from Parent | **Merged** | `ID/common/entities/role-assignment.entity.ts:249-263` (comment `:260`); `5c213a6`; override check `scripts/operations/identity-parent-billing-overrides.ts` |
| FIN-1.10 FE parent portal without `billing:create` | **Merged (FE)** | frontend `70f8619`; `apps/shell/src/pages/parent-portal/FeePaymentPage.tsx:10-15` |
| FIN-1.11 FE: no finance admin surface for Parent/Student/Staff | **Merged (FE)** | frontend `65e0c64` (router gate plus rbac-sidebar URL rows) |
| FIN-1.12 Refuse another school's student (single and preview) | **Merged** | `FN/common/utils/student-school.ts:10-36`; `FN/invoices/invoices.service.ts:2649` (generate), `:2823` (previewInvoice), `:2877` (getBillableFees) |
| FIN-1.13 … bulk generation | **Merged** | `18caa9f`; `FN/invoices/invoices.service.ts:6119` (generateForBulkWorker); `FN/invoices/bulk-generate-result.ts:37-44`; `83b63ca` (bulk preview) |
| FIN-1.14 … webhook and credit notes | **Merged** | `9f7a2d7`, `02e19dd`; `FN/credit-notes/credit-notes.service.ts:60`; `FN/webhooks/enrollment-billing.service.ts:81`. The **student-withdrawn** webhook is *not* covered (F-02 below) |
| FIN-1.15 Academics honours `schoolId` on student lookup | **Merged (narrow)** | `853bb52`; `AC/students/students.service.ts:344-353`. Covers `GET /students/:id` only; sibling per-student routes are not covered (F-05, F-06) |
| FIN-1.16 Reconciliation `ACCOUNT_SCHOOL_MISMATCH` | **Merged** | `e5277eb`, `b196c7c`; `server/lib/finance-reconciliation/reconcile.ts:36,116,300-305`; dispositions FIN-9.7 `91f7af6` |

---

## 3. How authorization works today

**Tenant.** `JwtStrategy.validate` (`LIB/auth/src/jwt.strategy.ts:112-156`) checks signature, issuer,
audience and RS256, then builds `TenantContext`. `tenantId` comes from `custom:tenantId` and
`globalRole` from `custom:userRole` (`:140-151`). Since FIN-H.1 users cannot write these attributes,
and `createUser` sets them from the caller's own context (`ID/users/users.service.ts:144-145`).

Data access uses the Token Vending Machine. It *decodes* the same bearer token without verifying it
(`LIB/auth/src/token-vending-machine.ts:152`) and assumes the ABAC role, tagged
`tenant = custom:tenantId` (`server/lib/tenant-template/tenant-template-stack.ts:799`). Base-table
calls are bound by `dynamodb:LeadingKeys`; **GSI queries are not bound at all**
(`server/lib/tenant-template/ecs-dynamodb.ts:341-363`). In every HTTP handler I read, the partition
key comes from the token. The exceptions are internal controllers (`x-tenant-id` header), the finance
webhooks (body), `GET /tenants/:tenantId` (path) and the bare-key GSIs (§5, R-01 and R-06).

**Role.** `TenantAdmin` is a JWT claim and bypasses every guard. School roles live in identity
`ROLE_ASSIGNMENT` rows (`USER#{uid}#ROLE#{schoolId}`), with `role`, `roles[]`, `isActive`,
`expiresAt` and `permissionOverrides`. The default permission matrix is in
`ID/common/entities/role-assignment.entity.ts:155-265`.

**How academics and finance consult identity.** Neither reads the identity table. Each calls identity
over HTTP with the caller's JWT:
- `PermissionGuard` (academics `AC/common/guards/permission.guard.ts`, finance
  `FN/common/guards/permission.guard.ts`) calls `POST /users/:id/roles/permissions/check`.
  `RolesService.checkPermission` (`ID/roles/roles.service.ts:546-612`) evaluates the caller's row at
  that school, with the `isActive` and expiry checks, deny-wins overrides and the union of `roles[]`.
  The decision is cached for 5 minutes per Lambda instance.
- Finance `FinanceStaffGuard` and the family classification call `GET /users/:id/roles/:schoolId`
  through `getSchoolRoles`, which **does** check `isActive` and `expiresAt`
  (`FN/common/services/identity-client.service.ts:627-650`; role cache 5 minutes, `:24`).
- Academics `DataScopeService` calls the same endpoint through `IdentityClientService.getUserRole`
  (`AC/common/services/identity-client.service.ts:735-806`), which **does not** check `isActive` or
  `expiresAt`, and then derives school, section or student scope (`AC/common/services/data-scope.service.ts:49-56,88-182`).

**School.** The guards take `schoolId` from `params || query || body`, in that order
(`AC/common/guards/permission.guard.ts:84-88`, `FN/common/guards/permission.guard.ts:116-120`;
`FinanceStaffGuard` uses `params ?? query`, `finance-staff.guard.ts:29`). The guard proves only "the
caller holds permission P at school S". Whether the *record* belongs to S is left to each service.
Finance answers that structurally: entity keys include the school (for example
`EntityKeyBuilder.payment(schoolId, paymentId)`, `FN/payments/payments.service.ts:1255,1289`).
Academics answers it only in some places, and that gap is the root of most findings below.

**Ownership.** A Parent is linked when `student.guardians[].userId === sub`. A Student is linked by
`portalUserId`, with a verified-email fallback (FIN-H.4). Finance asks academics
`GET /academics/students?linked=true` (`identity-client.service.ts:879-906`), which runs a paginated
roster read, `resolveLinkedScope` (`data-scope.service.ts:193-230`).

---

## 4. Findings

Severity is impact × reach. Confidence: H = traced end to end in code, M = traced with one
assumption. "Plan" says whether the Finance plan already covers the item.

| ID | Finding | Class | Module | Sev | Conf | Plan |
|---|---|---|---|---|---|---|
| F-01 | Role delegation ignores `isActive`/expiry; self-reactivation; overrides get around the seniority check | Confirmed defect | Core | **High** | H | No |
| F-02 | Internal API key derived from a public formula; `/internal/*` on public API-B; webhooks run as TenantAdmin | Confirmed defect | Core/Shared + Finance | **High** | H (code), M (deployed name) | No |
| F-03 | IEMIS reporting snapshots list/read/download open to any tenant user | Confirmed defect | Core | **High** | H | No |
| F-04 | Academics student writes not bound to school; query/body `schoolId` split | Confirmed defect | Academics | **High** | H | Partly (FIN-1.15 is reads only) |
| F-05 | School-scope roles read any tenant student's grades, attendance and enrollments | Confirmed defect | Academics | **Med-High** | H | No |
| F-06 | Timeline and student-sections routes have no data scope (any role, any student) | Confirmed defect | Academics | **High** | H | No |
| F-07 | Enrollment CSV export has no scope: Parent/Student get the whole school | Confirmed defect | Academics | **High** | H | No |
| F-08 | Families routes: every family's contacts and members to any `students:view` holder | Confirmed defect | Academics | **Med-High** | H | No |
| F-09 | `GET check-duplicate` returns the full student DTO (guardians, medical); POST allows cross-school probing | Confirmed defect | Academics | Medium | H | No |
| F-10 | Academics data scope and `GET /schools/:id/users` honour deactivated or expired roles | Confirmed defect | Core + Academics | Medium | H | No |
| F-11 | `POST /roles/backfill-from-staff` is open to any user (decorator without guard) | Confirmed defect | Core | Medium | H | No |
| F-12 | Dashboard overview cache key ignores the caller; no role check | Confirmed defect | Academics | Low | H | No |
| F-13 | Any user can read any user's role assignments and overrides | Confirmed defect | Core | Low | H | No |
| R-01 | GSI isolation by uniqueness (bare `studentId`, `exam#`, `enrollment#`); no IAM backstop | Risk (known, R2.2 open) | Shared/Academics | Medium | H | FIN-10.3 excludes GSIs |
| R-02 | Staff HR/PII readable tenant-wide by any staff-type role | Policy decision | Core | Medium | H | No |
| R-03 | After a transfer: old school keeps full current PII; parents lose old-school finance view | Policy decision / Risk | Academics + Finance | Medium | H | Partly (FIN-1.15) |
| R-04 | Parent and Student scope reads one GSI page: fails closed at larger schools | Risk (availability) | Academics | Low-Med | M | No |
| R-05 | Revocation lag: 5-minute caches, no invalidation consumer, JWT `globalRole` until expiry | Risk | Shared | Low | H | Partly (FIN-1.8) |
| R-06 | Tenant taken from header, body or path (internal controllers, webhooks, `/tenants/:id`); only IAM backs it | Risk | Shared | Low | H | No |
| R-07 | Bulk and IEMIS jobs carry the operator JWT in SQS; TVM decodes without verifying | Risk | Finance/Academics | Low | H | FIN-2.25 (U-8) |
| R-08 | The authz-coverage gate cannot see row scope, guard-less decorators or "reference-read" mistakes | Risk (tooling) | Shared | Medium | H | FIN-1.5 (finance only) |
| P-01 | School scope includes Accountant, Staff and Nurse: medical info and guardian contacts | Policy decision | Academics | Medium | H | No |
| P-02 | Parent/Student read classmates' rosters (`scheduling:view`) | Policy decision | Academics | Low-Med | H | No |

---

## 5. Finding details

### F-01 — Role delegation ignores `isActive`/expiry; self-reactivation; overrides get around the seniority check (High, Core)

- `assignRole`, `updateRole`, `changeRole` and `deactivateRole` authorise a non-admin by reading the
  caller's own row at the school. They check only `assignerRole.role !== 'Principal'`, with no
  `isActive` or `expiresAt` check (`ID/roles/roles.service.ts:75-81`, `:309-315`, `:429-435`,
  `:515-521`).
- `updateRole` accepts `isActive`, `permissionOverrides` and `expiresAt` (`:355-367`; schema
  `packages/shared-types/src/schemas/identity/role.schema.ts:73-79`). It never checks that the target
  user is not the caller, and the seniority check runs only when `role` changes (`:318-327`).
- **Effect 1:** after a TenantAdmin deactivates a Principal's assignment (`deactivateRole` sets
  `isActive=false`, `:526-537`), that user can still call
  `PATCH /users/<own id>/roles/<school> {"isActive":true}`. Their inactive row still says
  `role: 'Principal'`, so the check passes and they are restored in full.
  `POST /users/<self>/roles {role:'VicePrincipal'}` does the same through the reactivation path
  (`:146-180`).
- **Effect 2:** an active Principal can grant any user at the school, themselves included, overrides
  such as `{resource:'*', action:'view', effect:'allow'}`. `matchesPermission` treats a `*` resource
  as matching everything (`ID/common/utils/permission-matcher.ts:31`). Overrides are evaluated first
  (`roles.service.ts:587-597`). This gets around the "cannot grant at or above own seniority" rule,
  and a Parent can be given `students:edit`.
- Identity routes that need only a JWT and do not hit this check are listed in the allowlist under
  "verified in roles.service" (`scripts/audit/authz-allowlist.txt:59-70`). The verification missed the
  `isActive` gap.
- **Fix:** require an active, unexpired assigner row (reuse `effectiveSchoolRoles` plus the
  `checkPermission` checks). Forbid self-targeted role mutations unless the caller is TenantAdmin.
  Restrict `permissionOverrides` writes to TenantAdmin, or cap them at the assigner's own effective
  permissions.

### F-02 — Internal API key can be computed from public data; webhooks run as TenantAdmin (High, Core/Shared + Finance)

- The key is `sha256("edforge-internal-api-key:" + props.tenantName)`
  (`server/lib/tenant-template/tenant-template-stack.ts:145-150`).
- `tenantName` defaults to `basic` (`server/bin/ecs-saas-ref-template.ts:56-61`;
  `server/.env.example:14`; CI also uses `basic` in `scripts/ci/assert-tenant-ddb-retain.sh:56`).
  The repo is published as open source (CLAUDE.md, header).
- `InternalApiKeyGuard` compares only that header (`AC/common/guards/internal-api-key.guard.ts:22-38`).
  Its comment still says the routes are "Service Connect mesh only" (`:5-6`). Since cost-redesign
  Sprint 6 they are API-B routes behind the ordinary tenant authorizer, which accepts any valid pool
  token: `server/lib/tenant-api-lambda.json:24850, 24930, 25022, 25126, 25190`.
- `POST /internal/webhooks/student-withdrawn` builds its context from the body with
  **`role: 'TenantAdmin'`** (`FN/webhooks/enrollment-webhook.controller.ts:138-171`, role at `:159`).
  `handleWithdrawal` then cancels every draft invoice of the named student at the named school
  (`FN/webhooks/enrollment-billing.service.ts:324-360`), with no student confirmation (FIN-1.14
  covered only `handleEnrollment`, `:73-81`).
- `enrollment-completed` also runs as TenantAdmin (`:106`). It is now partly contained, because the
  strict academics lookup runs under the caller's JWT and therefore the caller's data scope.
- The academics and identity `/internal/*` reads (enrollment types per student, academic years) skip
  every role check.
- **Exploit path:** any signed-in user (a Parent) computes the key and sends `x-internal-api-key` plus
  their own bearer token. Base-table writes stay inside the caller's tenant, because IAM binds them to
  the JWT tenant. Inside that tenant, finance staff checks are skipped.
- **Unverified:** the deployed `CDK_PARAM_TENANT_NAME`.
- **Fix:** a random key held in Secrets Manager and rotated; drop `/internal/*` from API-B, or give it
  a resource policy or IAM auth; tie the webhook tenant to the JWT tenant; confirm the student in
  `handleWithdrawal`.

### F-03 — IEMIS reporting snapshots readable by anyone in the tenant (High, Core)

- `GET /reporting/snapshots`, `GET /reporting/snapshots/:snapshotId` and
  `GET /reporting/snapshots/:snapshotId/download` carry only the class-level `JwtAuthGuard`
  (`ID/external-reporting/reporting-snapshot.controller.ts:56-57,108,129,150`). Create, preflight and
  transition are TenantAdmin-only (`:63-64,86-87,168-169`).
- The service reads any school's partition and signs a URL with no role or school check
  (`ID/external-reporting/reporting-snapshot.service.ts:330-372,379-424,564-582`).
- The Flash I template carries `first_name`, `last_name`, `dob_bs`, `gender`, `caste_ethnicity`,
  `mother_tongue` and `disability_type`
  (`packages/shared-types/src/external-reporting/templates/IEMIS_NPL_CEHRD_FLASH_I.ts:85-127`).
- These routes are allowlisted as "authenticated tenant-scoped reference reads"
  (`scripts/audit/authz-allowlist.txt:115-117`). That is the same category error the allowlist's own
  #484 caution describes (`:76-84`).
- **Fix:** `@RequireGlobalRole('TenantAdmin')` plus `GlobalRoleGuard`, or Principal at the school, on
  all three reads.

### F-04 — Academics student writes not bound to school (High, Academics)

- `PATCH /academics/students/:id` (`AC/students/students.controller.ts:647-660`),
  `PATCH /:id/descriptors` (`:672-690`), `DELETE /:id` (`:692-705`) and
  `POST /:id/link-guardian` (`:625-645`) admit the caller on `students:edit`/`delete` at `?schoolId`.
  They pass only `studentId` to the service.
- The service loads the student tenant-wide and writes, without comparing `primarySchoolId` to the
  guard's school or resolving data scope: `updateStudent` `AC/students/students.service.ts:598-758`,
  `updateStudentDescriptors` `:779-878`, `deleteStudent` `:879-930`, `linkGuardianToUser`
  `:1921-1978`.
- `linkGuardianToUser` sets `guardians[i].userId` to **any** supplied `userId`. That changes who owns
  the child in both academics (`resolveParentScope`) and finance (`getLinkedStudentIds`).
- Query/body split: `createStudent` (`controller:83-94` → `service:126-152`, which uses
  `createStudentDto.schoolId`), `POST import` (`controller:231-247`, `body.schoolId`),
  `POST import/iemis` and `POST check-duplicate` (`controller:186-210`). In all of them the guard
  takes `?schoolId` first (`AC/common/guards/permission.guard.ts:84-88`) while the service uses
  `body.schoolId`. Calling with `?schoolId=A` and body `schoolId=B` writes into or reads school B.
- No global interceptor checks that the two agree (`AC/app-setup.ts:24-31`).
- Attendance and grade writes are safe against the split: they re-resolve scope at the body school
  (`AC/attendance/attendance.service.ts:362-364`, `AC/grades/grades.service.ts:211-218`).
- **Fix:** in every student write, require `student.primarySchoolId === schoolId`, or resolve scope at
  `student.primarySchoolId`. Reject a request whose query and body `schoolId` differ, or make
  `PermissionGuard` read the source the handler uses.

### F-05 — Per-student academic reads across schools for school-scope roles (Med-High, Academics)

- `isStudentInScope` returns `true` for `scope.type === 'school'` whatever the student
  (`AC/common/services/data-scope.service.ts:426-431`).
- These reads resolve scope at the guard's `schoolId` but query by `studentId` alone, with no
  `record.schoolId === schoolId` filter:
  - `getStudentGrades`: `AC/grades/grades.service.ts:640-659`, GSI2 bare `studentId`.
  - `getStudentEnrollmentHistory`: `AC/enrollment/enrollment.service.ts:653-684`. Used by
    `/students/:id/enrollments`, `/students/:studentId/enrollment` and
    `/students/:studentId/student-school-associations` (`AC/enrollment/student-school-association.controller.ts:93-125`).
  - `getStudentAttendance`: `AC/attendance/attendance.service.ts:938-987`, tenant-wide `SCH_ATTEND#`.
  - `getStudentAttendanceSummary`: `:1337-1360`.
  - `getStudentSectionAttendance`: `AC/section-attendance/section-attendance.service.ts:574-622`.
- **Effect:** a Nurse, Staff member, Accountant or Principal at school A reads the grades, GPA,
  attendance and enrollment history of any student at school B.
- Teachers and Parents are unaffected: their scope holds explicit studentIds.
- **Fix:** make `isStudentInScope` school-aware (load `primarySchoolId`, or accept prior enrollment
  per R-03), or filter records by `schoolId`.

### F-06 — Timeline and student-sections routes have no data scope (High, Academics)

- `GET /academics/students/:studentId/timeline` (`AC/students/student-timeline.controller.ts:46-71`)
  calls `getTimeline`. It queries GSI2 with the bare `studentId` and applies no scope and no school
  filter (`AC/students/student-timeline.service.ts:63-126`).
- The response is every enrollment across schools: `studentName`, `transferReason`, `notes`, exit
  descriptors, `tenantId` (`AC/common/mappers/enrollment.mapper.ts:36-70`).
- `GET /academics/students/:id/sections` (`controller:552-565`) drops `schoolId`, and
  `getStudentSections` has no scope (`AC/sections/section-enrollment.service.ts:391-440`). It returns
  course, teacher name and room, which is safety-relevant.
- `students:view` and `scheduling:view` are held by Parent, Student, Teacher, Staff, Counselor and
  Nurse (`role-assignment.entity.ts:155-265`).
- studentIds are not secret. Section rosters return them to any `scheduling:view` holder
  (`section-enrollment.service.ts:366-374`), and so do F-07 and F-08.
- GSI2 has no tenant segment and no IAM bound (R-01), so the timeline is also a cross-tenant read for
  anyone who knows a foreign student UUID.
- **Fix:** apply `getStudent`-style school and scope checks to both routes.

### F-07 — Enrollment export with no scope (High, Academics)

- `GET /academics/schools/:schoolId/years/:yearId/enrollments/export` requires `enrollment:view`
  (`AC/enrollment/enrollment.controller.ts:274-291`).
- `exportEnrollments` dumps the school year's GSI1 enrollments: `studentName`, grade, status, exit
  date and type, `notes` (`AC/enrollment/enrollment.service.ts:1394-1430`). It applies no scope.
  `listEnrollments` on the same data does resolve scope (`:542`).
- Parent and Student hold `enrollment:view`, while Teacher and Staff do not, so the export goes to
  families and not to staff.
- **Fix:** gate it on school-scope roles, or filter by scope.

### F-08 — Families routes leak contacts and membership (Med-High, Academics)

- `GET /academics/schools/:schoolId/families`, `/:familyId`, `/:familyId/members` and
  `GET /academics/students/:studentId/family` require only `students:view`
  (`AC/families/families.controller.ts:97-160,252-270`).
- The service applies no data scope (`AC/families/families.service.ts:111-165,420-491`).
- Responses include `primaryContact {name, phone, email}` and `notes`
  (`packages/shared-types/src/schemas/academics/family.schema.ts:31-58`), plus sibling names, grades
  and status.
- The feature flag is on: `FAMILY_GROUPS_ENABLED: "true"` (`server/service-info.txt:178`).
- **Fix:** limit lists to school-scope roles, and allow a family's own linked users for their own
  family.

### F-09 — Duplicate-check endpoints (Medium, Academics)

- `GET /academics/students/check-duplicate` returns full `StudentResponseDto`s (`controller:165-180`;
  `service:1218-1233`). The mapper includes `guardians`, address, phone and `medicalInfo`
  (`AC/common/mappers/student.mapper.ts:56-69`).
- Matches cover exact name plus DOB, or fuzzy name plus DOB (`service:1241-1300`), and any
  `students:view` holder can call it.
- `POST` returns names and DOB for "low" matches (same last name plus DOB), and has the F-04
  query/body split, which allows enumeration by DOB at another school.
- **Fix:** gate on `students:create`, return only IDs or masks, and bind to the guard's school.

### F-10 — Deactivated or expired roles still grant data scope and the school user list (Medium, Core + Academics)

- Identity `getRole` returns inactive rows (`ID/roles/roles.service.ts:266-287`). Its own
  `SchoolsService` comment says so and avoids it (`ID/schools/schools.service.ts:173-176`).
- Academics `getUserRole` uses that endpoint and never reads `isActive` or `expiresAt`
  (`AC/common/services/identity-client.service.ts:756-766`). `resolveScope` therefore grants an
  inactive Principal school scope.
- The guard still blocks this wherever the guard school equals the scope school, because
  `checkPermission` checks `isActive`. It does not block where they differ.
  Example: `getStudentProfile` resolves scope at the student's `primarySchoolId`, because the
  controller drops `schoolId` (`AC/students/students.controller.ts:466`; `service:953-960`). A user
  active at A and deactivated at B reads B's full student profiles.
- `GET /schools/:schoolId/users` authorises on `getRole(...).role` (`ID/schools/school-users.controller.ts:52-63`),
  so a deactivated Principal or VP still lists the school's users.
- **Fix:** filter `isActive` and expiry in `getRole`, or in every consumer.

### F-11 — `POST /roles/backfill-from-staff` open to any user (Medium, Core)

- `RolesAdminController` uses only `JwtAuthGuard` (`ID/roles/roles.controller.ts:177-179`). Its
  `@RequireGlobalRole('TenantAdmin')` (`:188`) has no `GlobalRoleGuard`, and no global guard reads it
  (`ID/identity.module.ts:87` registers only `SessionRevokedGuard`).
- `backfillFromStaff` (`ID/roles/role-sync.service.ts:344-394`) reactivates inactive assignments
  (`:89-120`) and rewrites roles for every Staff row with an open school assignment.
- A deprovisioned staff member whose staff record was not end-dated can restore their own access.
- The route is exposed on API-B (`server/lib/tenant-api-lambda.json:13203`).
- `scripts/audit/authz-coverage.ts:152-168` classifies any `RequireGlobalRole` as `authz` even with
  no guard, which is why the gate missed this.

### F-12, F-13 (Low)

- **F-12:** the dashboard overview has no `PermissionGuard` (`AC/dashboard/dashboard.controller.ts:40-63`).
  Its in-memory cache key is `tenant:school:year:date` (`AC/dashboard/dashboard.service.ts:43-50`),
  read at `:80` and written at `:110`. Aggregates computed under one caller's scope are served to
  others, including users with no role at the school.
- **F-13:** `GET /users/:id/roles` and `/users/:id/roles/:schoolId` (`ID/roles/roles.controller.ts:63-86`)
  return any user's assignments and overrides to any user.

### Risks and policy decisions

- **R-01 (GSI isolation by uniqueness).**
  - Academics GSI2 keys are bare `studentId` (`AC/common/entities/family.entity.ts:68,152`,
    `AC/common/entities/grade.entity.ts:80`), plus `exam#`/`enrollment#` on GSI2/GSI3
    (`AC/results/result-cards.service.ts:136-162`) and `prior-enrollment#` on GSI10
    (`AC/common/entities/enrollment.entity.ts:139-141`).
  - `queryGSI` adds no tenant filter (`AC/common/services/dynamodb-client.service.ts:252-305`), and
    IAM does not bound indexes. This is already documented
    (`docs/alpha-launch/gsi-tenant-isolation-audit.md`, F5; R2.2 is open).
  - New here: F-06 and F-05 accept an *attacker-chosen* studentId on these keys. Also, the FIN-10.3
    report states "isolation there depends on the service building every key from the token's
    tenant" (`docs/operations/finance-security-verification-report.md`), which is false for academics.
    Finance GSIs are tenant-prefixed (`FN/common/entities/*.entity.ts`, for example
    `billing-account.entity.ts:108-110`).
- **R-02 (staff PII, policy decision).** `StaffReadGuard` admits any staff-type role at *any* school
  (`ID/common/guards/staff-read.guard.ts:28-36,58-80`) to tenant-wide staff lists and records. Those
  include `birthDate`, addresses, telephones and emergency contacts
  (`packages/shared-types/src/schemas/identity/staff.schema.ts:220-248`), plus leave, credentials and
  employment history. A Teacher at school A reads the HR file of every staff member in the tenant.
- **R-03 (history after a transfer).**
  - Old school: `GET /students/:id?schoolId=OLD` still resolves through any enrollment there
    (`AC/students/students.service.ts:344-353`), and school scope at OLD admits it (`:356-361`). It
    returns the full *current* record (guardians, address, medical) with no time limit, which is
    broader than FIN-1.15's "statements and receipts".
  - New school: it sees every prior school's grades, attendance and enrollments (GSI2 by studentId).
  - Families: `resolveLinkedScope` reads the *current* roster (`data-scope.service.ts:193-230`), which
    now follows the transfer (`e6fb289`). A parent therefore loses
    `enforceStudentOwnership` at the old school (`FN/common/services/identity-client.service.ts:1253-1270`),
    including receipts and any outstanding dues there. Staff keep access.
  - An owner decision is needed on each of these.
- **R-04 (availability).** `resolveParentScope` and `resolveStudentScope` read one GSI page (limit
  1000, at most 1 MB) with no cursor (`data-scope.service.ts:317-345,367-385`). Parents of students
  beyond the first page get an empty scope. Finance's linked scope paginates.
- **R-05 (revocation lag).**
  - Permission caches last 5 minutes (`AC/common/guards/permission.guard.ts:41`,
    `FN/common/guards/permission.guard.ts:73`), and so do role and scope caches. No role-change
    events are consumed; the `invalidate*` helpers have no caller.
  - A demoted TenantAdmin stays TenantAdmin in academics and finance until the ID token expires.
    `SessionRevokedGuard` exists in identity only
    (`ID/common/guards/session-revoked.guard.ts`, header comment).
  - `AUTH_CLAIM_CHECK` is off, and `CDK_PARAM_AUTHORIZER_ISSUER_CHECK` is set to `warn`
    (checklist `:88-89`).
- **R-06 (tenant from header, body or path).**
  - `x-tenant-id` in `AC/enrollment/enrollment-types.internal.controller.ts:62-70` and
    `ID/academic-years/academic-years.internal.controller.ts:67-70`.
  - Body `tenantId` in `FN/webhooks/enrollment-webhook.controller.ts:100-107`.
  - Path `tenantId` in `ID/tenants/tenants.service.ts:50-56`.
  - Only base-table IAM backs these (a mismatch surfaces as a 500), and any GSI read is not backed
    at all.
- **R-07 (job identity).**
  - Bulk and IEMIS jobs act as the submitting operator: the context and JWT travel in the SQS
    message (`FN/bulk-ops/jobs-dispatcher.service.ts:76-86`; `FN/worker.ts:76`; `AC/worker.ts:36`).
  - The TVM decodes without verifying, so a job keeps working after the token expires or the operator
    is revoked, and bearer tokens rest in SQS and the DLQ.
  - Scheduled jobs use the function role and take the tenant from each row they read
    (`FN/common/services/recurring-billing.service.ts:183-234`). That is acceptable.
- **R-08 (tooling).** `authz-coverage` keys on decorator presence. It cannot see row scope (F-05 to
  F-09 all show as `authz`), and it misses decorators that have no guard (F-11). The generated map is
  stale (`docs/alpha-launch/authz-coverage.generated.md`: 374 routes; 414 today). CI is not running
  (checklist `:75`).
- **P-01 (policy decision).** `SCHOOL_SCOPE_ROLES` includes Accountant, Staff and Nurse
  (`data-scope.service.ts:49-56`). They receive full student DTOs with guardians and `medicalInfo`
  through `GET /students/:id`. A need-to-know decision is required.
- **P-02 (policy decision).** Section rosters, with studentIds and names, are readable by Parent and
  Student (`section-enrollment.service.ts:334-385`).

---

## 6. Answers to the brief's questions

1. **Plan status** — see §2. Every identity and access item is merged. FIN-1.8 enforcement and the
   FIN-1.7 run are pending. The FIN-10.3 report is blank.
2. **Primitives.**
   - `tenantId`, `userId` and `globalRole` come from the verified JWT. School roles always come from
     identity DDB over HTTP and are never taken from claims.
   - Finance uses `PermissionGuard` plus `FinanceStaffGuard`, deciding on all of the caller's roles
     with `isActive` and expiry checks, and its own family classification.
   - Academics uses `PermissionGuard` plus `DataScopeService` (primary role only, no `isActive`
     check). It has no academics-specific staff guard.
   - `schoolId` comes from params, then query, then body.
3. **Academics isolation.**
   - Student by id: enforced (FIN-1.15). Siblings: no (F-05, F-06, F-10).
   - Teachers: section-scoped where scope is applied. Holes are F-06, F-07 (Teacher lacks
     `enrollment:view`) and F-08.
   - Parents: linked through `guardians[].userId` at the school. Holes are F-06, F-07, F-08 and F-09.
   - Students: `portalUserId`, else a verified email (FIN-H.4).
   - Cross-tenant: tenant from the token on the base table. Gaps are the bare GSI keys (R-01, F-06).
4. **Finance.** Guardians see invoices, statements and receipts through `enforceStudentOwnership`
   (`FN/common/services/identity-client.service.ts:1253-1270`); multi-target receipts require every
   target. Billing lookups use strict `getStudentInfo` plus `assertStudentConfirmedInSchool`. Staff are
   checked by `FinanceStaffGuard` at the URL school. No finance cross-school read path was found.
5. **Transfers** — R-03.
6. **Jobs, webhooks, scheduled tasks** — R-07; the webhooks are F-02.
7. **Coverage** — §7.
8. **Sensitive exposure** — F-03 (special-category student data), F-07, F-08, F-09, R-02, P-01,
   F-10 (user list).

---

## 7. Route-level coverage spot review

Coverage was extracted with a regex AST pass (scratch script, not committed). Totals: identity 200,
academics 133, finance 81 routes.

Routes with **no resource or role guard beyond authentication** (allowlisted):
- **Identity:** `/schools/:schoolId/users` (handler check, F-10); `/users/:id/roles` (GET, POST,
  PATCH, DELETE) and `/users/:id/roles/:schoolId` (service checks, F-01, F-13);
  `/reporting/snapshots` ×3 (**none**, F-03); `/users/:id`, `/users/:id/assignments`,
  `/users/:id/preferences` (self or admin, OK); `/users/:id/display-name` (any user, name only);
  `/security/*` and `/sessions/*` (self checks); `/education-organizations/*`, `/school-years*`,
  `/calendar-blocks*`, `/holiday-seeds`, `/archetype-defaults`, `/tenants/:tenantId` (R-06),
  `/tenants/my/settings`.
- **Academics:** `/academics/dashboard/overview` (F-12).
- **Finance:** `/finance/jobs/:jobId` (resource lookup then authz, OK); `/finance/payments/verify/:sessionId`
  (gateway off).
- **Decorator without guard:** `POST /roles/backfill-from-staff` (F-11, the only one).

Routes that are guarded but **PII-bearing and unscoped**, which the tool reports as `authz`:
- **Academics:** `GET /students/:studentId/timeline`, `GET /students/:id/sections`, `GET /students/:id/grades`,
  `GET /students/:id/attendance[/summary]`, `GET /attendance/student/:studentId[/summary]`,
  `GET /section-attendance/student/:studentId`, `GET /students/:id/enrollments`,
  `GET /students/:studentId/enrollment`, `GET /students/:studentId/student-school-associations`,
  `GET …/enrollments/export`, the families routes ×4, `GET|POST /students/check-duplicate`,
  `GET /students/import/iemis/jobs/:jobId` (job by id, not school-bound), `GET /sections/:id/students`.
- **Academics writes:** `PATCH|DELETE /students/:id`, `/descriptors`, `/link-guardian`, plus create
  and import (body `schoolId`).

---

## 8. Recommended fixes, in priority order

1. **F-02:** rotate to a random key held in Secrets Manager; take `/internal/*` off API-B or give it
   IAM or resource-policy auth; tie the webhook tenant to the JWT; confirm the student on withdrawal.
2. **F-01, F-11:** require an active assigner row, block self-mutation, make overrides TenantAdmin-only,
   and add `GlobalRoleGuard` to backfill. Make authz-coverage fail on a decorator that has no guard.
3. **F-03:** add a TenantAdmin (or Principal) guard to the snapshot reads, and remove them from the
   allowlist.
4. **F-04 to F-09:** one academics helper, `assertStudentAtSchool(studentId, schoolId)` plus
   school-aware `isStudentInScope`, called by every per-student read and write; reject a
   query/body `schoolId` mismatch; scope or gate export, families, timeline, sections and
   duplicate-check. These are natural FIN-1.15 follow-ups: extend FIN-10.3's cross-school check to
   academics.
5. **F-10:** honour `isActive`/expiry in `getRole` or in its consumers.
6. **Policy decisions R-02, R-03, P-01, P-02** — record each in `finance-policy-v1` or an identity ADR.
7. **R-01:** carry on with R2.2 (tenant-prefixed GSI2 keys or a `tenantId` post-filter), and correct
   the FIN-10.3 report text.
8. **Operations:** fill in the FIN-10.3 report; record the FIN-H.2 and FIN-1.7 outcomes; add the
   Sprint H to 11 deploy summaries to `docs/deploys/INDEX.md`; restore CI (authz-coverage,
   finance-tests).
