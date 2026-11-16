# B — Staff, Employment & Staff Directory audit

Scope: backend `identity/src/staff/*`, `identity/src/roles/role-sync.service.ts`, `identity/src/users/*`, shared-types staff schema; frontend `apps/people` (People Overview, Staff Directory, staff profile, add-staff wizard). Read-only static audit; nothing executed against a deployed system. All line numbers verified with `grep -n` / `sed -n`.

Paths abbreviated:
- `ID/` = `/home/user/edforge/server/application/microservices/identity/src/`
- `ST/` = `/home/user/edforge/packages/shared-types/src/`
- `FE/` = `/home/user/edforge-saas-frontend/apps/people/src/`
- `I18N` = `/home/user/edforge-saas-frontend/packages/i18n/src/locales/en/people.json`

---

## 0. Executive summary

The owner's screenshots (summary "7 … active", Terminated rows, several Terminated rows with System Access = Active, an unexplained "need attention" pill) are all explained by the code, and they are symptoms of real defects, not just display bugs:

1. **The Staff Directory's "Total Staff · all active" counts every row the first page returns, with no status filter.** "all active" is a hard-coded i18n tag. Terminated and "deleted" staff are counted, and only the first 20 rows are ever counted.
2. **"System Access = Active" means only "staff.userId is set".** Nothing in any termination path disables the Cognito user, flips `User.status`, revokes sessions, or demotes `globalRole`. So for those rows the chip is *accidentally accurate*: the terminated person can still sign in, and keeps full access if they are a TenantAdmin.
3. **The UI's two ways of ending employment both skip access revocation:**
   - **Delete** (`DELETE /staff/:id`) only sets `employmentStatus='terminated', status='inactive'`. It does not touch role assignments. The row then comes back as "Terminated", even though the dialog promised "permanently delete … remove all their data and access".
   - **Edit Staff → Employment Status** (`PATCH /staff/:id`) writes `employmentStatus` directly, with no history and no role revocation.
   - The one path that does deactivate role assignments (`PATCH /staff/:id/employment-status`) can't be reached from the UI. The frontend calls it with **POST**, and the API spec has only PATCH.
4. The "need attention" pill counts *signals* (at most 2), not staff. Its "no system access" signal counts terminated staff too, and it tells the admin to "create their user accounts from the directory". No such action exists for an existing staff member.

Further serious issues:
- The staff+user wizard path throws away most of what the operator typed (Ed-Fi staffUniqueId becomes the Cognito UUID, hireDate becomes today, and more).
- `/roles/backfill-from-staff` is open to any authenticated user, and it re-activates the role assignments of terminated staff.
- Termination wipes a dual-role person's Parent access.

---

## 1. Staff entity shape (backend)

`ID/common/entities/staff.entity.ts`

| Concern | Field / type | Line |
|---|---|---|
| Operational role ("position") | `StaffRole` = teacher, principal, vice_principal, counselor, librarian, nurse, admin_staff, support_staff, it_staff, substitute, contractor | 25-36 |
| Employment lifecycle | `EmploymentStatus` = active, on_leave, suspended, terminated, retired, resigned | 38-44 |
| Employment type | `EmploymentType` = full_time, part_time, contract, temporary, volunteer | 46-51 |
| Record status (2nd axis) | `StaffStatus` = active, inactive, pending | 53, field at 170 |
| Identity | `staffId`, `staffUniqueId` (Ed-Fi employee no.), `userId?` ("Linked Cognito user ID (User-to-Staff bridge)") | 128-130 |
| School membership | `primarySchoolId`, `schoolAssignments: StaffSchoolAssignment[]` (embedded copy; `{schoolId, role, isPrimary, beginDate, endDate?, positionTitle, fullTimeEquivalency, departmentId}`) | 95-106, 154-155 |
| Role, dates | `role`, `employmentType`, `employmentStatus`, `hireDate`, `terminationDate?`, `terminationReason?`, `departmentId`, `title` | 156-164 |
| Keys | PK tenant, SK `STAFF#{staffId}`; GSI1 `TENANT#{tid}#SCHOOL#{primarySchoolId}`; GSI2 `EMAIL#{email}` | 200-216, 222-239 |

Staff has **no `isActive` field**. Deletion is expressed as `status:'inactive'` + `employmentStatus:'terminated'` (see §2), so "deleted" and "terminated" look the same. This goes against the repo's own `status` vs `isActive` convention (CLAUDE.md "Two orthogonal axes"). The frontend never reads `staff.status` at all (grep of `FE/` finds no `staff.status` use).

First-class satellites:
- `STAFF_ASSIGNMENT` (`ID/common/entities/staff-assignment.entity.ts:26-58`; SK `STAFF#{id}#ASSIGN#{aid}`, `assignmentStatus: active|ended|pending`, `role: string`).
- `STAFF_EMPLOYMENT_HISTORY` (`…/staff-employment-history.entity.ts:18-35`; status transitions only, with `previousStatus/newStatus/effectiveDate/reason/notes`).

Platform account link: `Staff.userId` ↔ `User.staffId` (`ID/common/entities/user.entity.ts:48`). The `User` row carries `status: UserStatus` (active/inactive/pending/suspended/locked, `base.entity.ts`) and `globalRole` (TenantAdmin/TenantUser). Cognito "enabled" lives only in Cognito. No `hasSystemAccess` field exists anywhere; "system access" is never stored or computed server-side.

Authorization roles live in `ROLE_ASSIGNMENT` rows, keyed **one row per (user, school)**: `USER#{userId}#ROLE#{schoolId}` (`ID/common/entities/base.entity.ts:142`; `role-assignment.entity.ts:1-11`). Multi-role at one school is carried in `roles[]` (`role-assignment.entity.ts:22-46`). `effectiveSchoolRoles()` trusts `roles[]` only when it contains `role` (`role-assignment.entity.ts:105`).

---

## 2. Lifecycle transitions

### 2.1 Create — `StaffService.createStaff` (`ID/staff/staff.service.ts:114-274`)
- Forces `employmentStatus:'active'` (184) and `status:'active'` (190).
- Materialises the primary `STAFF_ASSIGNMENT`, best-effort; failure is only logged (217-232).
- If `createDto.userId` is given, calls `roleSyncService.syncRoleAssignment` (235-242).
- **Risk:** `userId` is accepted with no existence check, and no check that it isn't already linked to another staff record. No back-link `User.staffId` is written on this path. A TenantAdmin can link a staff row to any user and thereby grant that user a school role.

### 2.2 Update — `updateStaff` (`staff.service.ts:428-547`)
- The whitelist `simpleFields` (449-457) **does not include `role`, `email`, `employmentType`, `hireDate`, or `userId`**. `updateStaffSchema` allows them (`ST/schemas/identity/staff.schema.ts:274-282`, `createStaffSchema.partial()`), so such PATCHes pass validation and are **silently ignored**.
- It *does* accept `status` (494-498), `employmentStatus` (500-503), `terminationDate`, and `terminationReason`, and writes them raw. **No employment history, no role-assignment deactivation, no event.** That makes this endpoint a bypass of the status-change workflow.
- No optimistic-concurrency condition (version is incremented but never checked).

### 2.3 Employment status change — `updateEmploymentStatus` (`staff.service.ts:553-648`; route `PATCH /staff/:staffId/employment-status`, `staff.controller.ts:237`)
- For terminated, retired, or resigned: sets `terminationDate` = `effectiveDate`, `terminationReason`, and `status:'inactive'` (588-601).
- Calls `roleSyncService.deactivateAllRoleAssignments(userId, 'employment_<status>')` (615-622), wrapped in `.catch` → log only.
- Records employment history, non-blocking (624-634), and publishes `StaffStatusChanged` (637-645). That event **has no consumer** anywhere in `server/` (grep), so e.g. academics section ownership is not cascaded (Unverified impact).
- **Not done on termination:**
  - Cognito `AdminDisableUser`.
  - `User.status` flip.
  - `AdminUserGlobalSignOut` / session revoke. These exist in `auth.service.ts:820` and `sessions.service.ts:83` but aren't called here.
  - `globalRole` demotion.
  - Ending `STAFF_ASSIGNMENT` rows (they stay `assignmentStatus:'active'`).
  - Setting `endDate` on embedded `schoolAssignments`.
- `effectiveDate` is ignored for access purposes: a *future-dated* termination revokes roles immediately.
- `suspended` and `on_leave` change nothing about access.

### 2.4 Rehire (status back to `active`)
Same method. The only branch is the terminal-status branch, so rehire **leaves `status:'inactive'`**, **does not clear `terminationDate/terminationReason`**, and **does not reactivate role assignments**. A rehired staff member with a user account has no school roles until someone re-saves an assignment.

### 2.5 Transfer school / add membership
- `StaffAssignmentService.createAssignment` (`ID/staff/staff-assignment.service.ts:58-192`):
  - **Does not check `employmentStatus`.** Assigning a terminated staff member to a school calls `syncRoleAssignment` (147-154), which *reactivates* an inactive role row (`role-sync.service.ts:89-120`). The terminated person regains access.
  - With `isPrimary`, it updates `primarySchoolId`/`gsi1pk` (130-142) but **does not demote the previous primary** assignment, and does not update the embedded `schoolAssignments` or `staff.role`.
- `StaffService.assignToSchool` (654-759) is a second, embedded-array implementation. **No controller calls it** (grep): dead code that diverges from the first-class path.
- `endAssignment` (`staff-assignment.service.ts:416-501`) sets `ended` + `endDate` and deactivates that school's role row (454-465). Correct.

### 2.6 Role change
- Via Edit Staff modal → `PATCH /staff/:id` `role` → **ignored** (see 2.2) while the UI shows a success toast.
- Via assignment edit, `updateAssignment` (291-410) syncs the ABAC role when `role` changes (373-386). It **never updates `Staff.role`**, which is the field the directory "Role" column, the role presets/filter, and the stats read. Role history is not kept (only `previousRole` on the role row).
- Updating `role` on an *ended* assignment still calls `syncRoleAssignment`, which re-activates the role row. That is a second access-resurrection path.

### 2.7 Delete — `deleteStaff` (`staff.service.ts:765-795`, `DELETE /staff/:id`)
```ts
'SET #status = :status, employmentStatus = :employmentStatus, updatedAt = :updatedAt',
{ ':status': 'inactive', ':employmentStatus': 'terminated', ':updatedAt': ... }
```
(784-789). There is **no** role-assignment deactivation, no history, no event, no `updatedBy`/version, and no Cognito or session action. List endpoints do not filter on `status`, so a "deleted" staff member reappears as an ordinary **Terminated** row, with `userId` intact (hence "System Access: Active") and with every school role still active. **Confirmed defect — High (security), confidence high.**

### 2.8 Can a terminated staff keep access? Yes, in all of these cases:
- **(a)** Terminated via Delete or via Edit modal: roles stay active and Cognito stays enabled. Full staff access remains.
- **(b)** Terminated via the proper endpoint: Cognito stays enabled and sessions stay valid. If the person is a **TenantAdmin**, every guard short-circuits on `globalRole` (e.g. `ID/common/guards/staff-read.guard.ts:52-54`, `GlobalRoleGuard`), so access is **completely unaffected**.
- **(c)** After termination, any later `createAssignment`, role edit, or `/roles/backfill-from-staff` run re-activates roles (see §5).

Conversely, a terminated staff member who is **also a parent loses parent access**: `deactivateAllRoleAssignments` queries every `USER#{uid}#ROLE#` row with `isActive=true` and no role filter (`role-sync.service.ts:297-303`), and deactivates them all, Parent rows included. Where Parent and Teacher share one (user, school) row, that single row is deactivated.

**System Access is not derived from Cognito or the User record anywhere.** It is purely `!!staff.userId` in the UI (§6).

---

## 3. Staff → user account ("grant system access")

### 3.1 At creation: `POST /staff/with-user` (`ID/staff/staff.controller.ts:88-149`)
- `createUserAccount:false` → plain `createStaff`.
- Otherwise it calls `UsersService.createUser` (107-119) with **only** `email, firstName, lastName, globalRole, temporaryPassword, schoolId, staffRole, departmentId`.
- `createUser` (`ID/users/users.service.ts:103-293`) does the following:
  - Creates the Cognito user (`AdminCreateUser`, invite email), adds it to the tenant group, and writes `User{status:'pending'}` (187).
  - **Auto-creates the staff row itself** with `staffUniqueId: userId` (211), `employmentType: 'full_time'` (216), and `hireDate: now` (217).
  - Calls `syncRoleAssignment` (236-242).
- The controller then returns `getStaffByEmail(...)` (122), i.e. the *auto-created* row.

**Confirmed defect — High.** In the happy path, everything else the wizard collected is discarded:
- the operator-entered **staffUniqueId** (Ed-Fi employee number), **hireDate**, employmentType, title, phone, gender, birthDate, addresses, telephones, emergency contacts, prior-experience fields, and IEMIS fields.

Both mistakes are permanent through the product: `updateStaffSchema` omits `staffUniqueId` ("Cannot change unique ID", schema 275), and `updateStaff` ignores `hireDate`. Ironically, the *fallback* branch (133-136, used only if auto-create failed) would preserve the full DTO.

The wizard reaches this path whenever the "Create user account" toggle is on (`FE/components/staff/wizard/StaffWizard.tsx:162-164`; DTO built at `staff-wizard.utils.ts:194-236`; default `createUserAccount:false` at 151).

Failure handling:
- Every error, including `ConflictException` for a duplicate email, is re-thrown as **500** `InternalServerErrorException("Failed to create staff with user account: …")` (143-148). Duplicates should be 409.
- There is no compensation. If Cognito succeeded and a later step failed, the Cognito user is orphaned.
- If the staff auto-create inside `createUser` fails, it is only logged (243-248). The fallback then runs `createStaff`, which can fail again with 500 after the account already exists.

### 3.2 After creation: no endpoint exists
- There is no endpoint to link an existing staff record to a new or existing user (grep finds no `SET userId` in identity; `updateStaff` ignores `userId`).
- `POST /users` with an existing staff member's email creates an *unlinked* user. With `schoolId+staffRole` it also tries to create a duplicate staff row, which fails on the email check and is swallowed.

**Confirmed gap — High (product):** a staff member created without an account can never be given one that shows as linked.

### 3.3 Revoking access
No staff-side revoke action exists. Revocation is done in the separate users screen (`/settings/access`, shell `router.tsx:555-559` → `pages/settings/people.tsx`):
- `PATCH /users/:id {status}` disables or enables Cognito (`users.service.ts:384-400`) but does **not** deactivate role assignments.
- `DELETE /users/:id` disables Cognito and cascades role deactivation (565-650). Neither revokes sessions.
- None of these update the staff record.

---

## 4. Summary / stats and "need attention"

**There is no backend summary endpoint.** The staff routes in `server/lib/tenant-api-prod.json` are list/get/patch/delete/with-user/by-email/search/assignments/employment-*. All counts are computed client-side from `GET /staff` rows. Nothing counts by `employmentStatus`, `status`, `isActive`, or account status. Details in §6.

---

## 5. Role sync: operational role vs authorization role

`ID/roles/role-sync.service.ts` is a **one-way, best-effort bridge** from Staff (via `staffRoleToSchoolRole`, `ID/common/utils/role-mapper.ts:13-29`) to `ROLE_ASSIGNMENT`:
- principal→Principal, vice_principal→VicePrincipal, teacher and substitute→Teacher, counselor→Counselor, nurse→Nurse, every other role→Staff.
- No staff role maps to `Accountant`.

What syncs, and what doesn't:
- **Synced on:** create with userId, `createAssignment`, `updateAssignment` (role), `endAssignment` (deactivate one school), and `updateEmploymentStatus` terminal (deactivate all).
- **Not synced on:** `deleteStaff`, `PATCH /staff` `employmentStatus`/`role`, rehire, primary switch.
- **Reverse direction:** RBAC role changes made in `/settings/security-policies` (`RolesService`) never update `Staff.role`. The two drift both ways.
- **Errors are swallowed:** each method catches and logs (`role-sync.service.ts:132-137`, 228-233, 277-282, 330-335), and callers add another `.catch`. A failed revocation is silent: no 5xx, no retry, no alert.
- **`roles[]` is ignored.** `syncRoleAssignment` updates `role` in place but never `roles[]` (66-87). An active `Parent` row at that school becomes `role:'Teacher'` while `roles:['Parent']`. `effectiveSchoolRoles` then distrusts `roles[]` and returns `['Teacher']`, so the **Parent role is silently lost**. `RolesService` maintains `roles[]` correctly (`roles.service.ts:110-161`); RoleSyncService predates that model.
- **`backfillFromStaff`** (344-393) loops every staff row with a userId and re-syncs every embedded assignment without an `endDate`, **regardless of `employmentStatus`**. Termination never sets `endDate`, so a backfill **re-activates every terminated staff member's roles**.
- **The backfill route is unguarded.** `POST /roles/backfill-from-staff` (`ID/roles/roles.controller.ts:177-203`) carries `@RequireGlobalRole('TenantAdmin')` but **no `@UseGuards(GlobalRoleGuard)`**. The decorator is only `SetMetadata` (`common/decorators/require-global-role.decorator.ts`), and `GlobalRoleGuard` is not an APP_GUARD (`identity.module.ts:87` registers only `SessionRevokedGuard`). **Any authenticated tenant user, including a Parent, can trigger it. Confirmed — High.**

---

## 6. Frontend: route trace and how each number and chip is computed

### 6.1 Route trace
- Shell `apps/shell/src/router.tsx:708-717`: `/people/$` → lazy `people/PeopleModule` (no `RequirePermission` wrapper, unlike finance).
- People `FE/router.tsx`:
  - `/` → `Overview` (`routes/overview.tsx`), lines 35-39.
  - `/staff` → `StaffPage` (`routes/staff.tsx`), 42-46.
  - `/staff/new` → `StaffNewPage` → `<StaffWizard>` (`routes/staff/new.tsx`), 49-53.
  - `/staff/$staffId` → `StaffDetailPage` (`routes/staff/detail.tsx`), 56-60.
  - `/new` → `NewPersonPage` (`routes/new.tsx`), 63-67.
- `PeopleLayout` requires an active school, so every list call carries `schoolId`.

### 6.2 Staff Directory summary (StatBand) — `FE/routes/staff.tsx`
- Data: `useStaffList({schoolId})` (196-198) → `usePaginatedQuery` with **limit 20** (`FE/hooks/useStaff.ts:71-88`). `items` is the flattened *loaded* pages only (`FE/hooks/usePaginatedQuery.ts:63-66`), and the stats code never calls `loadMore`, so **every KPI is computed over at most the first 20 rows**.
- Computation (240-254):
```ts
const teachers = allStaff.filter((s) => s.role === 'teacher').length
const withAccess = allStaff.filter((s) => !!s.userId).length
return { total: allStaff.length, ..., noAccess: allStaff.length - withAccess,
         unassigned: allStaff.filter((s) => !s.departmentName).length }
```
- Rendered (283-313):
  - **"Total Staff" = `stats.total` with sub `t('stats.tags.allActive')` = "all active"** (`I18N:150`).
  - "Teachers" sub "active".
  - "System Access" = count of rows with `userId`.
- **Confirmed defect (Medium, high confidence).** The "7 … all active" figure is a raw row count that includes Terminated, Retired, Resigned, and "deleted" rows. The "active" wording is a hard-coded label with no `employmentStatus` check. The academics Teachers page does it correctly (`apps/academics/src/routes/teachers/index.tsx:82-84`, `employmentStatus === 'active'`), so "active" means different things in two modules.
- Server side, `listStaff` (`staff.service.ts:347-389`) filters only on optional `schoolId` (matched against **`primarySchoolId`**, 360-363), `role`, and `employmentStatus`. `departmentId` from `staffFilterSchema` (schema 359-367) is **silently ignored**, and no default excludes terminated/inactive rows.

### 6.3 Table columns — `FE/components/staff/StaffTable.tsx`
- **"Status"** (header `tableHeaders.status`="Status", not "Employment Status") = `row.employmentStatus`. Tone is success if active, **neutral for every other value**, so On Leave, Suspended, and Terminated look identical apart from the text (152-165). This contradicts `StaffStatusBadge`, used on the drawer and profile, which maps terminated→danger and on_leave/suspended→warning (`FE/components/staff/StaffStatusBadge.tsx:22-29`).
- **"System Access"** = `<AccessChip hasAccess={!!row.original.userId} />` (189-196). `AccessChip` hard-codes the English strings "Active"/"No Access" (`FE/components/staff/AccessChip.tsx:10-19`), so it isn't translated in the `ne` locale. The same word "Active" is used for employment status and for access, which is why rows read "Terminated … Active".
- **Verdict on the screenshot:** "Terminated + System Access Active" is produced by (i) the chip being derived only from link presence, plus (ii) termination never unlinking, disabling, or revoking. Since Cognito is genuinely still enabled, the defect sits in both layers. The chip should reflect real account state (User.status / Cognito enabled / active role rows), and termination must actually revoke.

### 6.4 "need attention" pill
- Signals in `staff.tsx:259-280` (same ids as Overview `overview.tsx:139-162`):
  - `people.unassignedDepartment` (warn) when any loaded row lacks `departmentName`.
  - `people.noSystemAccess` (info) when any loaded row lacks `userId`.
  Neither excludes terminated staff, so a terminated person without an account raises "N staff have no system access … Create their user accounts from the directory" (`I18N:57`).
- The pill (`packages/ui/src/components/header-zone/AttentionCorner.tsx:141-146, 223-237`) shows **per-severity counts of signals** (so "1 · 1 need attention") with `aria-hidden` colour dots. The number is *not* the number of staff. Severity is conveyed by colour only, and a screen reader hears "1 1 need attention".
- The directory deliberately omits the `fix` link ("this page IS the fixing surface"), yet the page offers no department facet (commented out at 505-506), no "no access" filter, and no grant-access action. **UX gap / defect: the signal can't be acted on.**
- If the roster query errors, `rosterLoading` is false with `allStaff=[]`, so the pill shows "All clear" and the KPIs show 0 (Risk: false reassurance).

### 6.5 People Overview — `FE/routes/overview.tsx`
- The same first-page `useStaffList` (61-63).
- **The "Employment type" breakdown is computed from `employmentStatus` (Confirmed defect, Medium):**
```ts
const fullTime = staff.filter((s) => s.employmentStatus === 'active').length   // labelled "Full-time"
const contract = staff.filter((s) => s.employmentStatus === 'on_leave').length // labelled "Contract"
const partTime = staff.length - fullTime - contract                            // labelled "Part-time" (includes Terminated!)
```
  (83-86, rendered 290-292).
- "Total Staff" sub is `t('overview.stats.thisMonth', { count: 1 })` → **hard-coded "1 this month"** (172).
- "Active Teachers" (175) counts `role==='teacher'` regardless of status, with a hard-coded sub "full-time / contract".
- The "Recent activity" feed is synthesised from `createdAt` and `userId` (112-133), not real events.
- The roster dot (400-403) is colour-only, inside a `<div title>`.
- **The Overview's primary "Add Staff Member" opens `CreateUserModal`** (230-235, 372). That modal is "Quick Add User — Create user account only" (`I18N quickAdd`) and posts `/users` with `email/firstName/lastName/phone/globalRole` only (`FE/components/staff/CreateUserModal.tsx:80-82`). It creates **no staff record and no role**. The directory's identically-labelled button goes to the full wizard (`staff.tsx:471-476`). **Confirmed UX defect — Medium.**

### 6.6 Delete UI
- `DeleteConfirmDialog` copy (`I18N:432`): "You are about to **permanently delete** the staff record … This will **remove all their data and access**."
- Bulk copy (`I18N:119`): "This removes their staff records from the roster."
- Both are false (§2.7). The optimistic update (`staff.tsx:201-232`) hides the row, and the `onSettled` refetch brings it back as Terminated. **Confirmed — High (misleading on a security-relevant action).**

### 6.7 Employment status change UI
- Profile → History tab → "Update status" (`FE/components/staff/EmploymentHistory.tsx:285-292`) → `useUpdateEmploymentStatus` → `staffService.updateEmploymentStatus`:
```ts
return apiPost<StaffResponseDto>(`/staff/${staffId}/employment-status`, data)   // FE/services/staff.service.ts:213
```
  The backend is `@Patch` (`staff.controller.ts:237`), and both `tenant-api-prod.json` and generated `tenant-api-lambda.json` list only `['patch','options']` for that path. **Every submission fails** (API GW 403 "Missing Authentication Token" class). No MSW or e2e test mocks this route (grep). **Confirmed defect — High.**
- So the only working path is **Edit Staff modal → Employment Status select** (`FE/components/staff/EditStaffModal.tsx:239-248`, submitted via `PATCH /staff/:id` at 141-145). As shown in §2.2, that path skips history, role revocation, `terminationDate`, and `status`. This explains why terminated rows keep access *and* why the History tab is likely empty for them (Unverified against live data).
- Secondary issues:
  - `useUpdateEmploymentStatus` invalidates `['staff','detail',id]` and `['staff','list']` (`FE/hooks/useStaff.ts:265-269`), but the profile reads `['staff', staffId]` (`detail.tsx:1521`) and the directory table reads `['staff', schoolId, …]` (`staff.tsx:179`). Neither matches by prefix, so they stay stale once the method is fixed (latent, Low).
  - The "Update status" button has no permission gate.
  - The timeline colour for `suspended` is a malformed class `'bg-[rgb(var(--state-danger-bg))]0'` (`EmploymentHistory.tsx:41`).
  - The modal gives no warning about what termination does to access.
- **Edit modal role select** (`EditStaffModal.tsx:233-238`): the change is silently dropped server-side while a success toast shows (Confirmed, Medium).
- **Risk (not executed):** the form resets `departmentId: ''` (118) through the Controller-based `SelectField`, whose `emptyValue` defaults to `''` (`packages/forms/src/fields/SelectField.tsx:67,102`). `updateStaffSchema.departmentId` is `z.string().uuid().optional()`, which rejects `''`. Editing a staff member with no department (exactly the population the "unassigned" signal flags) likely fails validation until a department is picked.

### 6.8 Staff profile (`/staff/$staffId`, `FE/routes/staff/detail.tsx`)
- Tabs (142-151): Overview, Profile, Assignments, Credentials, Trainings, History, Leave, Security. Security is hidden when there's no `userId` (1653).
- **Historical roles:** none. Assignments show current and ended assignments by `endDate` (~1056-1120), but role edits overwrite. History shows employment-status transitions only (no role, school, or access events; no initial "hired" entry), oldest-first (`staff-employment-history.service.ts:88-96`).
- **School memberships:** the Assignments tab (first-class rows) plus "Primary School" on the Profile tab.
- **Account status:** "Platform Access: Active/No Account", based on `userId` only (630-655, hard-coded English). The Security summary shows MFA, sessions, and last login (669-708). It never shows `User.status`, Cognito enabled/disabled, globalRole, or the person's active role assignments.
- **Actions:**
  - The header ⋮ menu offers only "Assign to School" (219-260). There is no Edit, Terminate, Grant/Revoke access, Suspend, or "View user account".
  - Security tab: "Terminate all sessions", gated on `delete:staff` (1565-1578).
  - No link to `/settings/access` (users) or `/settings/security-policies` (role assignments), and nothing links back from there.
- **States:**
  - Loading skeleton (1581).
  - Any fetch error renders **"Staff not found"** (`if (!staff)` at 1585), so a 403 or 500 is shown as not-found.
  - The History tab has no error state (an error renders the empty state).
- **a11y:** the ⋮ trigger has only `title`, with no `aria-label`, `aria-haspopup`, `aria-expanded`, or `type` (237-243). The menu has no `role="menu"` and no Escape handling. The avatar status dot is colour-only (1608-1610, 1630), though a text badge is present.

### 6.9 Other UI notes
- **Directory scope is primary-school only.** `listStaff` filters `primarySchoolId`, so staff with a secondary assignment at the active school don't appear there. A TenantAdmin cannot see a tenant-wide directory because the layout forces a school (Risk / Policy).
- **No employment-status filter control** even though `StaffFilters.employmentStatus` exists (`staff.tsx:76-79`). Terminated rows can't be hidden. Search matches name and email only (`staffMatchesSearch`, `staff.service.ts:933-944`); employee number is not searchable in the directory (the legacy `/staff/search/:term` does include it, 823-828).
- **Frontend and backend authorization disagree.** ABAC grants Principal `staff: ['view','create','edit','manage']` (`packages/abac/src/permissions.ts:158`), so "Add Staff" and Edit are shown. Every staff write requires `globalRole: TenantAdmin` server-side (`staff.controller.ts:73,90,221,238,271`), so a Principal hits 403 (Risk, Medium).
- **`/people/new`** (`FE/routes/new.tsx:83-95`) is an unlinked legacy wizard whose submit `console.log`s the person's data and simulates success. Reachable by URL: data loss plus PII in the console (Low-Medium).
- `EditUserModal.tsx` is orphaned (not imported anywhere).
- **Terminology drift:**
  - "Status" (table) vs "Employment Status" (profile).
  - "System Access" vs "Platform Access" vs "Linked User Account".
  - "No Access" vs "No Account" vs "No user account linked".
  - "Active" used for both employment and access.
  - "Delete" for what is actually terminate.
  - "Add Staff Member" for two different flows.
  - Profile/Security copy hard-coded in English.

---

## 7. Search / filter backend (item 5)
- `GET /staff` and `GET /schools/:id/staff` support `role`, `employmentStatus`, `search` (name/email, normalised, read-until-filled with `partial` budget), and cursor (`staff.service.ts:302-422`).
- `departmentId` is accepted by the schema but ignored.
- Nothing filters by account status / has-access.
- `schoolId` on `/staff` means primary school only.
- Legacy `GET /staff/search/:term` reads a single 100-item page and filters in memory (801-836). Results are incomplete for large tenants.

---

## 8. Read authorization (Policy)
`StaffReadGuard` (`ID/common/guards/staff-read.guard.ts:28-81`) allows any caller holding *any* staff-type role (including `Staff`, i.e. librarians and support staff) to read the whole tenant's staff records:
- list, profile, birthDate, home addresses, phone;
- employment history with reasons and notes;
- leave and credentials.

Whether teachers and support staff should see colleagues' HR data and termination notes is a **policy decision needed**.

---

## 9. Findings register

| # | Finding | Class | Sev | Conf | Evidence |
|---|---|---|---|---|---|
| 1 | Termination never disables Cognito, revokes sessions, flips User.status, or demotes TenantAdmin; terminated TenantAdmin keeps full access | Confirmed defect | Critical | High | staff.service.ts:553-648; guards short-circuit on globalRole (staff-read.guard.ts:52-54) |
| 2 | `DELETE /staff/:id` = soft-terminate with no role deactivation; deleted staff keep all school roles and reappear as Terminated | Confirmed defect | High | High | staff.service.ts:765-795 |
| 3 | UI "Update status" uses POST; route is PATCH-only, so it always fails | Confirmed defect | High | High | FE/services/staff.service.ts:213; staff.controller.ts:237; tenant-api-prod.json |
| 4 | Generic `PATCH /staff/:id` writes employmentStatus/status with no history or revocation; the Edit modal exposes it as the de-facto terminate path | Confirmed defect | High | High | staff.service.ts:494-513; EditStaffModal.tsx:239-248 |
| 5 | Delete dialogs promise permanent deletion and access removal; neither happens | Confirmed defect | High | High | I18N:432, 119 |
| 6 | Staff+user creation discards wizard data (staffUniqueId→Cognito UUID, hireDate→today, type, title, demographics, IEMIS); uneditable afterwards | Confirmed defect | High | High | staff.controller.ts:107-122; users.service.ts:205-249 |
| 7 | `/roles/backfill-from-staff` lacks GlobalRoleGuard (any user can call it) and reactivates terminated staff's roles | Confirmed defect | High | High | roles.controller.ts:177-203; role-sync.service.ts:344-393 |
| 8 | No way to grant system access to an existing staff member; "no system access" signal can't be acted on | UX gap / defect | High | High | no linking endpoint; updateStaff ignores userId |
| 9 | Termination deactivates Parent roles; staff sync overwrites Parent role (roles[] ignored) | Confirmed defect | Medium-High | High | role-sync.service.ts:60-87, 297-303 |
| 10 | Directory KPIs: "Total Staff · all active" = raw row count incl. terminated; first 20 rows only; System Access = userId presence | Confirmed defect | Medium | High | staff.tsx:240-313; useStaff.ts:71-88 |
| 11 | Overview "Employment type" built from employmentStatus; hard-coded "1 this month"; "Active Teachers" ignores status | Confirmed defect | Medium | High | overview.tsx:83-86, 172-180 |
| 12 | Overview "Add Staff Member" creates an unlinked user only, no staff record | Confirmed UX defect | Medium | High | overview.tsx:230-235; CreateUserModal.tsx:80-82 |
| 13 | Rehire leaves status inactive, termination fields set, roles off | Confirmed defect | Medium | High | staff.service.ts:587-622 |
| 14 | Assignments can be created or edited for terminated staff, reactivating access; primary switch doesn't demote; Staff.role never updated | Confirmed defect | Medium | High | staff-assignment.service.ts:58-154, 357-386 |
| 15 | Role edit in Edit modal silently ignored | Confirmed defect | Medium | High | staff.service.ts:449-457 |
| 16 | Role-sync failures swallowed silently (revocation can fail unnoticed) | Risk | Medium | High | role-sync.service.ts catch blocks; staff.service.ts:621 |
| 17 | "need attention" counts signals not staff; colour-only severity; includes terminated | UX gap / a11y | Medium | High | AttentionCorner.tsx:141-146, 223-237 |
| 18 | Error states shown as empty / "All clear" / "Staff not found" | UX defect | Medium | High | staff.tsx:261; overview.tsx:61-63; detail.tsx:1585 |
| 19 | `/with-user` maps conflicts to 500; no Cognito compensation | Confirmed defect | Medium | High | staff.controller.ts:143-148 |
| 20 | Directory limited to primary school; departmentId filter ignored; no status filter | UX gap / Risk | Medium | High | staff.service.ts:360-363; staff.tsx:76-79 |
| 21 | Principal shown create/edit staff UI that backend rejects (TenantAdmin-only) | Risk | Medium | High | permissions.ts:158; staff.controller.ts:73-271 |
| 22 | Edit modal blocked for staff without department (`''` fails uuid) | Risk | Medium | Medium (not executed) | EditStaffModal.tsx:118; SelectField.tsx:67 |
| 23 | Future-dated terminations revoke immediately; suspended/on_leave keep access | Policy decision needed | Medium | High | staff.service.ts:588-622 |
| 24 | Staff "deleted" vs "terminated" indistinguishable; no isActive; `status` unused by UI | Policy / Risk | Medium | High | staff.entity.ts:53,170 |
| 25 | Any staff-type role can read all staff HR data incl. termination notes | Policy decision needed | Medium | High | staff-read.guard.ts:28-81 |
| 26 | createStaff accepts unvalidated userId (can grant roles to an arbitrary user) | Risk | Medium | Medium | staff.service.ts:163, 235-242 |
| 27 | StaffStatusChanged has no consumer (sections still owned by terminated teacher) | Unverified | Medium | Medium | grep server/ |
| 28 | Table status tone collapses all non-active to neutral; AccessChip/profile strings not i18n; actions menu lacks ARIA | a11y / UX | Low-Medium | High | StaffTable.tsx:156-163; AccessChip.tsx; detail.tsx:237-243 |
| 29 | Query invalidation keys don't match profile/table keys | Latent defect | Low | High | useStaff.ts:265-269 vs detail.tsx:1521 |
| 30 | `/people/new` fake submit logs PII; EditUserModal orphan; dead `assignToSchool` | Risk / cleanup | Low | High | new.tsx:83-95; staff.service.ts:654 |
| 31 | Suspended timeline colour class typo | Defect | Low | High | EmploymentHistory.tsx:41 |

---

## 10. Recommended direction (for the synthesis author)
1. **One server-side lifecycle command** (terminate/suspend/rehire/delete). It should be transactional or outbox-backed and should:
   - end assignments;
   - deactivate only staff-derived roles (keeping Parent via `roles[]`);
   - disable Cognito or set `User.status` per policy;
   - `AdminUserGlobalSignOut`;
   - handle `globalRole`;
   - record history;
   - honour `effectiveDate` (scheduled).

   Remove `employmentStatus/status` from the generic PATCH and fix the POST/PATCH mismatch.
2. Make `/with-user` keep the operator's DTO: create the staff row from the full DTO, then the user, then link. Add a "Grant access" endpoint for existing staff.
3. Guard `/roles/backfill-from-staff` and make it skip non-active staff.
4. Return an `accessStatus` (none / pending / active / disabled) computed from User + Cognito + active roles in `StaffResponseDto`. Drive the chip from it.
5. Add a server-side `/staff/summary` counting by `employmentStatus` and `accessStatus` for the tenant or school. Default the directory to active staff, with a status filter.
6. Fix the copy (Delete → Terminate / Archive), the Overview breakdown, the hard-coded tags, and the error states.
