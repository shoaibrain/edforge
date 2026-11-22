# D — Frontend IAM, People Administration and Authorization Audit (read-only)

**Scope:** the tenant frontend (`FE = /home/user/edforge-saas-frontend`) screens for people, staff, user accounts, roles, security policies, tenant and school settings, invitations and platform access, the student Family tab, and the parent and student portals. These are cross-checked against the backend identity and academics services (`BE-id = /home/user/edforge/server/application/microservices/identity`, `BE-ac = …/microservices/academics`) and the API Gateway source spec (`/home/user/edforge/server/lib/tenant-api-prod.json`).

**Method:** static reading only. I did not modify any file, ran no git mutations, made no calls to deployed systems and did not start a dev server. Every route was traced URL → `apps/shell/src/router.tsx` → `apps/<mfe>/src/router.tsx` → tab conditional → JSX tag in the parent. I checked line numbers with `grep -n`/`sed -n`. Runtime behaviour, such as the API Gateway status code or Tailwind JIT output, is inferred from code and marked as such.

**Classification key:** CD = Confirmed defect · R = Risk · UX = UX gap · MC = Missing capability · WAD = Working-as-designed · PD = Policy decision. Severity runs H/M/L. Confidence (conf.) runs H/M/L.

---

## 0. Executive summary

The People and IAM area has three overlapping role vocabularies:
- a **global role** (`TenantAdmin` / `TenantUser`, which the frontend renames `StandardUser`);
- an **ABAC school role** (9 PascalCase values);
- an **HR job role** (11 snake_case `StaffRole` values).

The frontend treats its own static copy of the permission matrix as truth. The backend enforces something much narrower: almost every identity write is `@RequireGlobalRole('TenantAdmin')`. That split causes most of the defects below.

Top issues, in priority order:

1. **Global-role change is broken end to end (CD-H).** The frontend sends `PATCH /users/:id/global-role {newRole:'StandardUser'}`. The backend validates `{globalRole:'TenantAdmin'|'TenantUser'}`. Every single and bulk "Change role" fails, and the "Standard User" filter returns nothing (§2.5, F1).
2. **"Update employment status" (terminate, resign, on-leave) is broken for everyone (CD-H).** The frontend uses `POST /staff/:id/employment-status`. The controller and the API Gateway spec only define `PATCH`, so the request is expected to fail at API Gateway and show an "Access Denied" toast (F2).
3. **Deleting a staff member leaves their login and school roles active (CD-H, security).** The dialog nonetheless says it "will remove all their data and access" (F3). Combined with F2, the UI has **no working offboarding path** short of finding the orphaned User Accounts page by URL.
4. **"System Access: Active" means only that a `userId` exists (CD-M/H).** Suspended, pending or deleted accounts still show "Active" on the directory, drawer and profile (F4). The account status badge is also stale: `pending`/"Invited" never flips to `active` on a normal sign-in (F5).
5. **The UI shows many write actions the backend rejects** for Principal, Vice Principal, Teacher and other staff (add staff, quick-add user, edit, assign to school, credentials, leave, update status, grant portal access). A Principal can fill the whole staff wizard and only get a 403 at submit (F6).
6. **The admin page that actually manages users (`/settings/access`, "User Accounts") is orphaned.** No link reaches it. The reachable page ("RBAC Security" in the nav, titled "Security Policies") lists at most 100 users, shows only the global role, and offers only "Copy email" (F10, F11).
7. **The "Roles & Permissions" matrix is a client-side constant** that differs from backend enforcement in material ways (F9).
8. **Invitations and portal access give no reliable feedback.** There is no resend-invite, no Cognito or invitation state, and no revoke. "Parent portal account created" shows even when nothing was created or the Parent role silently failed. A student email typed at registration silently creates a minor's login (F15, F16, F19).
9. **Staff who are also parents at the same school cannot reach the parent portal**, because the portal and nav checks use only the primary role (F17).

---

## 1. Route map

Shell routes are children of `protectedRoute` (`FE/apps/shell/src/router.tsx:451-482`). That route only checks "authenticated + user present". The People module is mounted at `/people/$` (`router.tsx:708-717`) with **no** permission wrapper. Compare Finance at `router.tsx:691-702`, which has `RequirePermission view billing`.

| Screen | URL | Router file:line | Component (rendered JSX) | API calls (method endpoint) | Backend handler / gate |
|---|---|---|---|---|---|
| People overview | `/people` | shell `router.tsx:708`; people `apps/people/src/router.tsx:35-39` | `routes/overview.tsx` `Overview` inside `PeopleLayout` (`layouts/PeopleLayout.tsx:18-80`, checks only for a school) | GET `/staff?schoolId` (`useStaffList`); "Add Staff Member" → `CreateUserModal` → POST `/users` (`overview.tsx:231-235, 372`) | `BE-id/src/staff/staff.controller.ts:155-156` (StaffReadGuard); `users.controller.ts:62-64` (TenantAdmin) |
| Staff Directory | `/people/staff` | people `router.tsx:42-46` | `routes/staff.tsx` → `StaffTable`, `StaffDrawer`, `CreateUserModal`, `EditStaffModal`, `DeleteConfirmDialog`, `BulkDeleteStaffModal` (`staff.tsx:491-580`) | GET `/staff` (cursor); DELETE `/staff/:id`; PATCH `/staff/:id`; POST `/users` | `staff.controller.ts:155` StaffReadGuard; `:220-222`, `:269-272` TenantAdmin |
| Staff wizard | `/people/staff/new` | people `router.tsx:49-53` | `routes/staff/new.tsx` → `StaffWizard` | POST `/staff` or POST `/staff/with-user`; POST `/staff/:id/assignments` (`StaffWizard.tsx:155-187`) | `staff.controller.ts:71-74`, `:88-91`, `:360-363`, all TenantAdmin |
| Staff profile | `/people/staff/$staffId` | people `router.tsx:56-60` | `routes/staff/detail.tsx` `StaffDetailPage` (`:1510`); tabs in local `useState` (`:1513`); Overview/Profile/Assignments/Credentials/Trainings/History/Leave/Security (`:1682-1724`) | GET `/staff/:id`, GET `/staff/:id/assignments`, GET `/academics/sections?teacherId`, GET `/users/:uid/security`, GET `/users/:uid/security/sessions`, POST `/sessions/user/:uid/revoke-all`, POST `/staff/:id/assignments`, PATCH/DELETE `/staff/:id/assignments/:aid`, **POST** `/staff/:id/employment-status`, credentials/trainings/leave CRUD | reads use StaffReadGuard; security is self-or-TenantAdmin (`security.service.ts:1163-1168`); all writes TenantAdmin (`staff.controller.ts:237-239` is **PATCH**) |
| "New Person" (fake) | `/people/new` | people `router.tsx:63-67` | `routes/new.tsx` (submit is `console.log` + `setTimeout`, `:83-95`) | none | none |
| User Accounts (orphan) | `/settings/access` | shell `router.tsx:555-559` ("Legacy route") | `pages/settings/people.tsx` `PeopleSettingsPage` (title "User Accounts", `:642-646`) | GET `/users` (infinite); PATCH `/users/:id/global-role`; PATCH `/users/:id {status}`; DELETE `/users/:id` | `users.controller.ts:115-117`, `:274-285`, `:292-321`, `:326-339`, all TenantAdmin |
| Security Policies: Roles & Permissions | `/settings/security-policies?tab=roles` | shell `router.tsx:561-568` | `pages/settings/rbac-security.tsx` → `RolesTab` (`:336-344`, `:693`) | none (static `ROLE_PERMISSIONS`) | backend matrix is `BE-id/src/common/entities/role-assignment.entity.ts:155-262` (not read by the frontend) |
| Security Policies: User Assignments | `…?tab=assignments` | same | `UsersTab` (`rbac-security.tsx:434-613`) + `AssignUserModal` | GET `/users?limit=100`; GET `/schools?tenantId`; POST `/users/:id/roles` | `users.controller.ts:115`; `roles/roles.controller.ts:48-57` → `roles.service.ts:65-99` (TenantAdmin, or Principal for lower roles) |
| Auth Debug | `/settings/auth-debug` | shell `router.tsx:570-574` | `pages/settings/auth-debug.tsx` (shows raw ID and access tokens, `:316-357`) | Amplify session | none |
| Workspace (tenant) | `/settings/workspace` | `router.tsx:549-553` | `pages/settings/workspace.tsx` (gate `view settings:tenant`, `:523-531`) | GET/PATCH `/tenants/:id/settings` | tenants controller |
| Organization / school admin | `/settings/organization`, `/settings/organization/schools/$schoolId?tab=…`, `/settings/organization/schools/new` | `router.tsx:587-617` | `organization.tsx` (no view gate, `canManage` only, `:313`); `school-detail.tsx` (gate `view settings:school` at that school, `:444-451`); `AuditLogTab` (`school-detail.tsx:733`) | `/schools/*`, education-org endpoints | schools controllers |
| Self security | `/settings/security` | `router.tsx:529-533` | `pages/settings/security.tsx` | `/users/:me/security/*` (sessions, login history, MFA, password) | `security.controller.ts:46-229` (self) |
| Student Family tab | `/academics/students/$studentId?tab=family` | academics `router.tsx:96-107` | `routes/students/$studentId.tsx:278-302` → `components/students/profile/FamilyTab.tsx` | "Grant portal access" → POST `/users/parent-accounts` then POST `/academics/students/:id/link-guardian` (`hooks/useStudents.ts:493-526`) | `users.controller.ts:81-97` (TenantAdmin) → `users.service.ts:1164-1230` |
| Registration (implicit invites) | `/academics/students/enrollment?tab=registration` | academics `router.tsx:83` | `routes/enrollment/index.tsx:45,99` → `RegistrationWizard` → `GuardianForm` (portal-access checkbox `:177-179`), `ContactInfoStep` (student email `:64-70`) | POST `/academics/students` | `BE-ac/src/students/students.service.ts:309` → `provisionPortalAccounts` (`:1995-2070`) |
| Parent portal | `/parent-portal`, `/grades`, `/attendance`, `/schedule`, `/fees` | shell `router.tsx:815-854` | `ParentPortalLayout` → `useParentChildren` (GET `/academics/students?schoolId&limit=50`, enabled only if primary role is `Parent`, `hooks/useParentChildren.ts:31-46`) | as listed | backend scoping |
| Student portal | `/student-portal`, … | `router.tsx:780-812` | `StudentPortalLayout` → `useStudentIdentity` (GET `/academics/students?limit=1`, enabled only if primary role is `Student`, `hooks/useStudentIdentity.ts:31-45`) | as listed | backend scoping |

**Navigation (`FE/apps/shell/src/config/sidebar-modules.ts`):**
- Home "People" requires `view staff` (`:121-127`).
- The People module shows only Overview and Staff Directory (`:460-491`).
- Settings shows "RBAC Security" with `manage settings` (`:341-346`) and "Auth Debug" with `manage settings` + `tenantRoles:['TenantAdmin']` (`:348-354`).
- **No nav item, link or quick action points to `/settings/access`.** A grep for `/settings/access` across `apps/` and `packages/` finds only the route definition.

---

## 2. Frontend authorization

### 2.1 How the shell derives identity, role and permissions
- **Global role comes from the Cognito ID-token claim `custom:userRole`.** `mapGlobalRole` turns anything that is not `TenantAdmin` into `StandardUser` (`FE/packages/auth/src/user-mapper.ts:15-20, 60-75`). The frontend type is `GlobalRole = 'TenantAdmin' | 'StandardUser'` (`packages/types/src/auth.ts:10`). The backend's enum is `['TenantAdmin','TenantUser']` (`/home/user/edforge/packages/shared-types/src/schemas/identity/user.schema.ts:22`).
- **School roles come from `GET /users/me` assignments.** They are merged into the auth store by `ShellProvider` (`apps/shell/src/lib/shell-context.tsx:134-193`, `stores/auth.store.ts:149-164`): `assignments[schoolId]` holds the **primary** role and `schoolRoles[schoolId]` holds every role. `/users/me` also returns `globalRole`, but the shell ignores it and never refreshes the claim-derived value.
- **Permissions come from a static matrix:** `ROLE_PERMISSIONS` (`packages/abac/src/permissions.ts:130-402`), evaluated by `can()` (`packages/abac/src/engine.ts:51-72`).
  - `TenantAdmin` short-circuits to `true` for everything (`:59-62`).
  - With no `schoolId`, a user passes if **any** school grants the permission (`:64-69`).
  - The backend's `GET /users/me/permissions` (`users.controller.ts:216-224`) and the permission catalog exist, but nothing in the frontend calls them (grep: 0 hits).
- **The user identity is persisted in a JavaScript-written cookie `edforge-auth`** containing the user, `globalRole` and assignments (`auth.store.ts:208-238`). It is set with `max-age=86400; SameSite=Lax`, **with no `Secure` attribute** (`:226`). A rehydrated `isAuthenticated:true` passes `beforeLoad` before Cognito revalidates (`router.tsx:180-186`). Editing the cookie only changes UI gating until `initializeAuth` overwrites it; the backend stays authoritative. *R-L, conf. H.*

### 2.2 Guards
- **Route level:**
  - Only `/finance/$` is permission-guarded (`router.tsx:691-702`).
  - `/people/$`, `/academics/$`, all `/settings/*` children and both portals are guarded only by authentication.
  - `/dev/design-system` has its own `import.meta.env.DEV` check (`pages/dev/design-system.tsx:190`).
- **Page level (inconsistent):**
  - Security Policies requires `manage settings` (`rbac-security.tsx:641-648`), which is effectively TenantAdmin-only and matches the backend.
  - User Accounts requires only `view staff` (`people.tsx:401-407`). Teacher, Nurse, Staff, Counselor and Accountant all hold that, but `GET /users` is TenantAdmin-only.
  - Workspace requires `view settings:tenant` (`workspace.tsx:523-531`).
  - School detail requires `view settings:school` at that school (`school-detail.tsx:444-451`).
  - Organization has **no view gate** (`organization.tsx:311-313`).
  - Auth Debug has **no gate** (`auth-debug.tsx:310`).
  - Inside People, only `staff.tsx:128-130` (create/edit/delete) and `detail.tsx:1569` (terminate sessions) consult ABAC.
- **Sidebar:** `useSecureNavGroups` filters by `permission`, `tenantRoles` and `requiresActiveSchool` (`hooks/useSecureNavItems.ts:56-94`). The home module comes from the **primary** school role (`hooks/useSidebarModule.ts:85-90`, `sidebar-modules.ts:671-682`).
- **Feature flags:** there is no flag system (grep finds no `featureFlag`/`VITE_FEATURE`). Parking is done in code (Analytics placeholder at `router.tsx:115-131`; "Re-invite" removed per the comment at `people.tsx:453-455`). *WAD.*

### 2.3 Pages reachable by URL without an adequate guard (F8 — CD, L-M, conf. H)
| URL | Who can open it | Effect |
|---|---|---|
| `/settings/auth-debug` | any signed-in user, including parents and students | Shows and copies the caller's raw ID and access tokens (`auth-debug.tsx:316-357`). The nav hides it, but the e2e test only checks the nav (`e2e/tests/shell/settings-navigation.spec.ts:66-73`). It is the caller's own tokens, so this is a debug surface in production rather than privilege escalation. |
| `/people/*` | parents and students (no `view staff`) | The MFE loads; data calls 403 at StaffReadGuard and the page shows an error state. `/people/staff/new` lets anyone fill the whole wizard before a 403. |
| `/settings/access` | anyone with `view staff` | Page renders; `GET /users` 403s; row actions are shown regardless of role (`people.tsx:323-376`). |
| `/settings/organization` | everyone (the Settings overview quick-action pill is shown to all, `SettingsPage.tsx:82`) | Hierarchy UI renders; manage actions are hidden. |
| `/people/new` | anyone | Fake wizard (F14). |

### 2.4 UI vs backend authorization parity (F6 — CD, M, conf. H)
**Shown in the UI but rejected by the backend** (every identity staff, user and portal write is `@RequireGlobalRole('TenantAdmin')`):

| UI action | Frontend gate | Visible to | Backend |
|---|---|---|---|
| Staff Directory "Add Staff Member", "Quick add user account" (`staff.tsx:464-478`) | `create staff` | Principal | `staff.controller.ts:88-91`, `users.controller.ts:62-64`: TenantAdmin |
| Overview "Add Staff Member" (`overview.tsx:231-235`) | **none** | every staff role | POST `/users`: TenantAdmin |
| Drawer "Edit" (`staff.tsx:548`) | `edit staff` | Principal | `staff.controller.ts:220-222` |
| Profile ⋮ "Assign to School" (`detail.tsx:219-259, 1648`) | **none** | all staff readers | `staff.controller.ts:360-363` |
| Assignments edit/remove (`detail.tsx:1059-1073`) | **none** | all | `staff.controller.ts:397-414` |
| Employment History "Update Status" (`EmploymentHistory.tsx:286-290`) | **none** | all | PATCH TenantAdmin (and the call is broken, F2) |
| Credentials add/edit (`CredentialsSection.tsx:155-159, 276`), Leave approve/reject (`LeaveManagement.tsx:321-324`), Trainings | **none** | all | `credentials.controller.ts:47-136`, `leave.controller.ts:52-139`, `staff-trainings.controller.ts:47-102` |
| Family tab "Grant portal access" (`$studentId.tsx:284-298`) | `edit students` | Principal, Vice Principal | `users.controller.ts:81-84`: TenantAdmin |
| User Accounts row actions (`people.tsx:323-376`) | `view staff` (page) | Teacher and others | TenantAdmin |

The global 403 interceptor turns each rejection into a generic "Access Denied" toast on writes (`apps/shell/src/lib/api.ts:92-99`, `apps/people/src/lib/api.ts:98-107`). Mutation `onError` handlers often add a second toast.

**Hidden in the UI but allowed by the backend (F7 — MC/PD, L, conf. H):**
- A Principal may assign non-Principal school roles at their own school (`roles.service.ts:73-99`) and list that school's users (`school-users.controller.ts:36-60`). The only assign UI sits behind `manage settings` plus `GET /users` (TenantAdmin).
- Backend `PATCH/DELETE /users/:id/roles/:schoolId` (change or deactivate a school role) has no UI at all.

---

## 3. The two (actually three) role dimensions

| Dimension | Values | Source of truth | Where the UI lists it | List origin |
|---|---|---|---|---|
| **Global role** (tenant-wide) | backend `TenantAdmin` / `TenantUser`; frontend renames to `StandardUser` | Cognito `custom:userRole` + DynamoDB `user.globalRole` (`users.service.ts:145, 186`) | Security Policies → User Assignments ("Tenant Admin" / "Standard User", `rbac-security.tsx:363-367, 558-581`); User Accounts filter (`people.tsx:50-53`) and badge ("Admin"/"User", `:529, 625`); wizard and quick-add ("Tenant User"/"Tenant Admin", `CreateUserModal.tsx:186-189`; `staff-wizard.utils.ts:63-66`); header avatar menu (raw `user.globalRole`, `components/layout/Header.tsx:264`); Settings overview (raw, `SettingsPage.tsx:135`) | hard-coded constants; "Standard User" is the catch-all `else` |
| **ABAC school role** (per school) | Principal, VicePrincipal, Teacher, Accountant, Staff, Counselor, Nurse, Student, Parent | `RoleAssignment` rows `USER#id#ROLE#schoolId` with `role` (primary = highest seniority) and `roles[]`; returned in `/users/me` | Security Policies → Roles & Permissions rail (`ROLE_ORDER`/`ROLE_META`, `rbac-security.tsx:57-79`); AssignUserModal (only **6** roles, `AssignUserModal.tsx:17-24`: no VicePrincipal, Counselor or Nurse); School Switcher (`SchoolSwitcher.tsx:170`) | hard-coded; matrix from static `ROLE_PERMISSIONS` |
| **HR job role** (staff record) | `teacher, principal, vice_principal, counselor, librarian, nurse, admin_staff, support_staff, it_staff, substitute, contractor` | `Staff.role`; mapped to a school role by `BE-id/src/common/utils/role-mapper.ts:13-29` when an assignment is created (librarian, admin, support, IT and contractor all become `Staff`; substitute becomes `Teacher`; **nothing maps to `Accountant`**) | Staff Directory, profile and wizard ("Principal", "Teacher" via i18n `roles.*`, `staff.tsx:65-68`) | hard-coded enum + i18n |

**What this means in practice:**
- The "Principal/Teacher" seen on staff screens is a **job classification**. It indirectly produces a school role through staff assignments.
- The "Tenant Admin/Standard User" on Security Policies is the **global** role. It is orthogonal, and for a TenantAdmin it overrides everything (`engine.ts:59-62`).
- The User Assignments tab shows neither the school role nor the job role, so an admin cannot see from the access UI who is Principal at which school.
- An Accountant (the only role that unlocks Finance besides Principal and Vice Principal) can only be created through Security Policies → Assign User. The staff wizard cannot produce one.

**Matrix drift (F9 — CD, M, conf. H):** the Roles & Permissions view says it is read-only "granted access for this role" (`rbac-security.tsx:252`) but renders the frontend constant:
- **Staff writes:** it shows Principal Staff create/edit/manage ✓ (`permissions.ts:158`), yet every staff write is TenantAdmin-only.
- **Teacher grades:** it shows Teacher grades **create** (`permissions.ts:248`); the backend Teacher grant is `grades:view,edit` (`role-assignment.entity.ts:199-206`).
- **Nurse:** the backend `health-records:*` is absent from the matrix.
- **Action columns:** only 5 of the 9 actions are shown (`MATRIX_ACTIONS`, `:48`), so `approve`, `send`, `export` and `configure` (for example Principal `branding:configure`, `grades:approve`) are invisible.
- **Coverage metric:** `MATRIX_CATEGORIES` (`:81-86`) omits the portal, special-programs, analytics and organization resources. Student and Parent therefore show "8 perms · 7%" coverage, which is misleading.
- **Overrides:** per-assignment `permissionOverrides` (allow/deny) are never reflected.

The e2e sidebar spec computes its expectations from the same frontend engine (`e2e/tests/shell/rbac-sidebar.spec.ts:4-8, 44-55`), so drift cannot fail it. The finance allowlist is the one pinned exception (`:138-143`).

---

## 4. Information architecture: every place a person gains or loses access

| # | Entry point | Action | Endpoint | Backend gate | Terminology used |
|---|---|---|---|---|---|
| 1 | `/people/staff` → "Add Staff Member" → `/people/staff/new` | create staff ± login (checkbox "Create user account…", "An email invitation will be sent", people.json:375-376) | POST `/staff` or `/staff/with-user` (+ `/staff/:id/assignments`) | TenantAdmin | "System Role: Tenant User / Tenant Admin"; review shows raw `TenantUser` (`ReviewStep.tsx:197`) |
| 2 | `/people/staff` → "Quick add user account" | create login only | POST `/users` (no school, no staff link) | TenantAdmin | "Quick Add User — Create user account only" |
| 3 | `/people` → **"Add Staff Member"** | **same as #2** (`overview.tsx:231-235, 372`) | POST `/users` | TenantAdmin | Same label as #1, different flow (**F12 CD-M**) |
| 4 | Profile ⋮ "Assign to School" | add school assignment, which syncs a school role | POST `/staff/:id/assignments` | TenantAdmin | job role (StaffRole) |
| 5 | Profile → Assignments → remove | revokes that school role (`staff-assignment.service.ts:459`) | DELETE `/staff/:id/assignments/:aid` | TenantAdmin | "Remove assignment… cannot be undone" via `window.confirm` (`detail.tsx:1060`); never says it removes access |
| 6 | Profile → Employment History → "Update Status" | terminate/resign/retire, which deactivates roles server-side (`staff.service.ts:616-621`) | **POST** (backend is PATCH) | broken | employment "Suspended" ≠ account "Suspended" |
| 7 | Directory → delete (single/bulk) | soft-deletes the staff record **only** | DELETE `/staff/:id` | TenantAdmin | single: "remove all their data and access" (false); bulk: "removes their staff records from the roster" |
| 8 | Profile → Security → "Terminate all sessions" | revokes sessions + global sign-out | POST `/sessions/user/:uid/revoke-all` | TenantAdmin (frontend gate `delete staff`, `detail.tsx:1569`) | accurate copy |
| 9 | Security Policies → User Assignments → "Assign User" | add a school role (appends to multi-role) | POST `/users/:id/roles` | TenantAdmin or Principal | "Assign User Role" |
| 10 | `/settings/access` (orphan) | change global role, activate, deactivate, suspend, delete; bulk change role and bulk suspend | PATCH `/users/:id/global-role` (**broken**), PATCH `/users/:id`, DELETE `/users/:id` | TenantAdmin | "Admin/User", "Pending" |
| 11 | Family tab → "Grant portal access" | create or find a parent login + Parent role + link guardian | POST `/users/parent-accounts` → POST `/academics/students/:id/link-guardian` | TenantAdmin | toast "Parent portal account created successfully" (hard-coded English) |
| 12 | Registration wizard | guardian "Portal Access — Can view student records"; student email ("Optional for students") | academics auto-calls identity, fire-and-forget (`students.service.ts:309, 1995-2070`) | caller's JWT, so a non-TenantAdmin registrar gets a silent 403 | no disclosure that invites are sent |
| — | `useCreateStudentAccount` (`useStudents.ts:540-570`) | — | — | — | defined, **never used**: no explicit student-login UI |

**Divergence summary:**
- There are **five** creation paths (#1, #2, #3, #11, #12) and **three** role-grant paths (#4, #9, #1's global role), each with its own vocabulary.
- The global role has six spellings: Tenant Admin/Standard User, Admin/User, Tenant Administrator/Standard User, Tenant Admin/Tenant User, raw `TenantAdmin`/`StandardUser`, raw `TenantUser`.
- There are **two "suspend" concepts**: employment and account. They are unlinked.
- There is **no path to give an existing staff record a login.** The orphaned `EditUserModal.tsx` is imported nowhere. Quick-add with the same email creates an unlinked user (`users.service.ts:205-240` links only when `schoolId` + `staffRole` are passed). Yet the Directory raises "N staff have no system access" (`staff.tsx:271-279`) with the comment "this page IS the fixing surface" (`:256-258`). **UX-M, conf. H.**
- Staff-wizard "with login" for an email that already has a Cognito account (for example a parent) hits `ConflictException`, which the controller wraps as a 500 (`staff.controller.ts:144-149`). *R-M, conf. M.*

---

## 5. Account status, invites and lifecycle

- **Displayed status** is the DynamoDB `user.status` (`pending | active | inactive | suspended | locked`; the frontend type omits `locked`, `users.service.ts:45`). It is **not** the Cognito `UserStatus` (FORCE_CHANGE_PASSWORD, CONFIRMED) or `Enabled`, and not the invitation's temporary-password expiry.
  - Security Policies maps pending → "Invited" and inactive/locked → "Inactive" (`rbac-security.tsx:350-361`).
  - User Accounts shows "Pending" (`people.tsx:59, 545`).
- **Status goes stale (F5 — CD-M, conf. M-H).** `createUser` writes `status:'pending'` (`users.service.ts:187`). The real sign-in path (Amplify-direct → `POST /security/sessions`) only updates `lastLoginAt` (`security.service.ts:503-538`). The only writer of `'active'` is the legacy `auth.service.login` path (`auth.service.ts:141`) and the explicit "Activate" action. Users therefore read "Invited" next to "Last active 2h ago", and the User Accounts "Pending" stat counts active users.
- **Resend invite:** none in the frontend (explicitly removed, `people.tsx:453-455`) and none in the backend (no `MessageAction`/`RESEND` in `BE-id/src`). Clicking "Grant portal access" again for an existing account sends **no** invite (`users.service.ts:1184-1197`). **MC-M.**
- **Feedback after invite:**
  - The wizard toast "Staff member and user account created successfully" (people.json:322) is accurate but never confirms delivery.
  - "Parent portal account created successfully" shows when an existing account was reused (no creation, no invite).
  - It also shows when the Parent role assignment failed, because that error is swallowed (`users.service.ts:1201-1215`).
  - If step 2 (`link-guardian`) fails after step 1 succeeds, the user gets an error toast while the login already exists and was invited (`useStudents.ts:503-513`).
  - Registration provisioning failures are logged only. Meanwhile `guardian.hasPortalAccess` is stored from the form (`students.service.ts:227`), so the "Portal Access" badge (`FamilyTab.tsx:91-96`, `GuardianCell.tsx:44`) can show for a guardian with no account. That is the exact case `FamilyTab.tsx:184-186` mentions.
  - (F15 — R-M/H, conf. M-H.)
- **Implicit minor accounts (F16 — PD/R-M, conf. H).** Any student email entered at registration triggers `createStudentAccount` and a Cognito invite (`students.service.ts:2048-2070`). The UI only says "Optional for students" (academics.json `enrollmentModule.step.contact.emailHelp`).
- **Suspend, deactivate, delete semantics (F18 — R-M, conf. M-H):**
  - Suspend and deactivate both just call `AdminDisableUser` + set status (`users.service.ts:384-399`). No session rows are revoked, so `SessionRevokedGuard` (`common/guards/session-revoked.guard.ts:8-29`) does not fire and API Gateway keeps honouring live tokens until TTL. The UI still promises "immediately revoke all access and active sessions" (`people.tsx:206-211`; `BulkSuspendUsersModal.tsx:153`).
  - "Delete" says "permanently removed" (`people.tsx:212-217`). It is actually a soft delete identical to deactivate plus role cascade (`users.service.ts:565-660`), and "Activate" restores it.
  - "Change Role" does not warn that it revokes all of the target's sessions (`users.service.ts:1119`).
- **Missing, all MC:**
  - **Last sign-in:** present in both tables; the staff profile shows "Never" on error (see §6).
  - **Access history:** the backend serves another user's login history to a TenantAdmin (`security.service.ts:868`), but the staff Security tab does not show it. The only audit log is per school (`school-detail.tsx:733`).
  - **Effective permissions** per user: none.
  - **Per-school revocation** of non-staff roles (Parent, Student, Accountant): none.
  - **Portal-access revoke:** none.
  - **"Create login for this staff member" after creation:** none.

---

## 6. UX quality (specific examples)

**Labels and status consistency:**
- **System Access (F4 — CD-M/H, conf. H).** It is computed only from `userId`:
  - "Active" in the directory (`StaffTable.tsx:191-195` → `AccessChip.tsx:10-19`, hard-coded English);
  - "Linked User Account" in the drawer (`StaffDrawer.tsx:457-466`);
  - "Platform Access: Active" in the profile (`detail.tsx:630-650`, hard-coded English).

  A suspended or deleted account still reads "Active". The Directory and Overview "System Access" KPI (`staff.tsx:245, 307-312`) is wrong for the same reason.
- **Role and status wording varies across screens:**
  - "Invited" vs "Pending" for the same status;
  - "Tenant Admin" vs "Admin" in two tables;
  - raw `StandardUser` in the header avatar menu for every teacher, parent and student (`Header.tsx:264`);
  - raw enum in toasts: "Role changed to TenantAdmin", "User status changed to suspended" (`hooks/useUsers.ts:62, 78`);
  - nav "RBAC Security" vs page title "Security Policies" (`sidebar-modules.ts:342` vs `rbac-security.tsx:657`).
- **Overview breakdown labelled from the wrong field (F13 — CD-L/M, conf. H).** Employment-type bars come from `employmentStatus`: active → "Full-time", on_leave → "Contract", the rest → "Part-time" (`overview.tsx:84-86, 290-292`).

**Counts, search and filters:**
- User Accounts "Total/Active/Suspended/Pending" count only the loaded pages, at 50 per page (`people.tsx:410-434`).
- User Assignments fetches `limit:100` with no pagination (`rbac-security.tsx:437-441`), so totals, the role split and the table all silently stop at 100. That will happen quickly once parents and students have accounts.
- AssignUserModal searches only those first 100, client-side (`AssignUserModal.tsx:37-41, 71-79`).
- The "Standard User" filter sends `globalRole=StandardUser` (`people.tsx:413`), which never matches the backend `TenantUser` (`users.service.ts:949-950, 978-980`). It always returns empty. (Part of F1.)

**Loading, empty and error states:**
- **Security Policies UsersTab** ignores query errors. A 403 or 500 renders "No users found — Assign a user to grant system access" (`rbac-security.tsx:437-441, 603-608`).
- **AssignUserModal:**
  - The schools list renders nothing while loading, when empty or on error (`:214`).
  - The mutation has no `onError` and no success toast (`:52-68`), so a 409 ("already has role") or 403 fails silently and the modal stays open.
  - Results never appear in the table, which has no school or role column. (F10 — CD/UX-M, conf. H.)
- **Staff profile:**
  - Any `getStaff` failure, including a 403, shows "not found" (`detail.tsx:1585-1605`).
  - If `GET /users/:id/security` 403s, which is the normal case for a Principal, the sidebar still asserts "MFA Not Enabled / Active Sessions 0 / Last Login Never" (`detail.tsx:667-703`). Those are default values presented as data.

**Confirmations:**
- Granting Principal (AssignUserModal) or TenantAdmin (wizard select, `EmploymentStep.tsx:177-180`; quick-add `CreateUserModal.tsx:183-191`) has no confirmation or warning step.
- Removing an assignment, which removes access, uses a native `window.confirm` (`detail.tsx:1060`).
- Single staff delete requires typing the email (`DeleteConfirmDialog.tsx:41`), but bulk delete of N records needs no typing. Friction is inverted.
- The User Accounts confirm modal exists, but its copy is wrong (§5).

**Accessibility:**
- **Security Policies tabs** are plain `<button>`s with no `role="tab"`, `aria-selected` or `aria-controls`. The active tab is shown only by colour and an underline span (`rbac-security.tsx:664-689`).
- **Role rail and distribution filters** have no `aria-pressed`/`aria-current`. Selection is shown only by border or background colour (`:152-163`, `:404-411`).
- **Permission matrix:** a granted cell is an unlabeled check icon, while a denied cell has `aria-label="not granted"` (`:204-216`). A screen reader announces only denials.
- **User Accounts row menu:** the trigger has no accessible name or `aria-haspopup`/`aria-expanded` (`people.tsx:305-311`). The menu has no keyboard or Escape handling.
- **User Accounts custom modals** have no `role="dialog"`, `aria-modal` or focus trap, and the close "X" has no label (`people.tsx:142-156, 250-282`).
- **AssignUserModal:** the close button is unlabeled (`:122-127`). The `<label>`s are not associated with their controls. School and role pickers are buttons whose selected state is colour plus an icon, with no `aria-pressed`/radiogroup (`:210-264`).
- **Staff profile ⋮ trigger** relies on `title` only (`detail.tsx:237-243`).
- **FamilyTab** hard-codes the English aria-label "Collapse/Expand" (`:130`).
- **Suspend confirm button** has a malformed class `bg-[rgb(var(--state-danger-bg)/0.18)]0` (`people.tsx:210`), so it is likely rendered with no background and white text (inferred). The same `…]0/20` typo appears at `:71, 73, 77, 85, 257, 372, 652, 775`. *CD-L, conf. M.*

**Responsive:** both Security Policies tabs are fixed-width flex rows with no breakpoints: rail `w-80` + matrix (`rbac-security.tsx:139, 339`), aside `w-64` + table (`:539-541`). At phone width they crush or overflow. That matters for school admins on phones. *UX-L/M, conf. H.*

**i18n:** `rbac-security.tsx`, most of `people.tsx`, `AssignUserModal.tsx`, the staff-profile Platform Access and Security Summary (`detail.tsx:630-703`), `AccessChip.tsx`, and the portal toasts (`useStudents.ts:522, 562`) are hard-coded English, despite the `ne` locale bundle. *UX-M, conf. H.*

**Orphans and booby-traps:**
- `/people/new` (F14 — CD-L, conf. H) has a fake submit. It navigates to `'/people'` inside a router with `basepath:'/people'`, which resolves to `/people/people` and the not-found boundary.
- `EditUserModal.tsx` is unused.
- `/settings/access` is unlinked (F11 — UX-M, conf. H). As a result the only reachable user admin, Security Policies, has no suspend, deactivate, delete or role change (row actions are just "Copy email", `rbac-security.tsx:520-529`).

**Login page:** "Request access" is a hard-coded `mailto:` to an individual vendor address (`LoginPage.tsx:265`), not the tenant's school admin. *PD-L.*

---

## 7. Existing tests

- **Unit (vitest):**
  - `packages/abac/src/engine.test.ts`, `packages/auth/src/user-mapper.test.ts` (asserts the `StandardUser` mapping).
  - `apps/shell/src/components/people/__tests__/BulkChangeUserRoleModal.test.ts` and `BulkSuspendUsersModal.test.ts` (pure eligibility helpers only, no payload assertions).
  - `apps/shell/src/pages/settings/__tests__/branding-page-permission-gate.test.tsx`, `security-sessions-tab.test.tsx`, `services/__tests__/users.service.sessions.test.ts`.
  - People: `BulkDeleteStaffModal.test.tsx`, `people.service.sessions.test.ts`, `overview.corner.test.tsx`, `staff.corner.test.tsx`.
- **E2E (Playwright, cookie-seeded role fixtures):**
  - `e2e/fixtures/role-data.mjs:35-77` covers 10 roles (TenantAdmin + 9 school roles; non-admins seeded as `globalRole:'StandardUser'`, a single primary role, no multi-role).
  - `rbac-sidebar.spec.ts`: nav visibility computed from the frontend engine (tautological), plus a pinned finance URL guard.
  - `settings-navigation.spec.ts`: TenantAdmin renders 8 settings routes; Teacher only checks that the Auth Debug **link** is hidden.
  - `people/overview|staff-directory|staff-bulk-delete|staff-wizard.spec.ts` run as the default role only.
  - `users-bulk-change-role.spec.ts` and `users-bulk-suspend.spec.ts` are `test.fixme` behind `BULK_E2E=1`. They target the non-existent route `/settings/people` and describe mocking `POST /tenant/users/:id/global-role` (wrong method and path).
- **Gaps:** nothing covers Security Policies, User Accounts, AssignUserModal, CreateUserModal, the staff profile (access or security), EmploymentHistory, Family-tab grant access, URL guards for `/people`, `/settings/access` or `/settings/auth-debug`, or per-role action visibility. No contract test pins frontend payloads to the backend Zod schemas, which would have caught F1 and F2.

---

## 8. Findings register

| ID | Finding | Class | Sev | Conf. | Key refs |
|---|---|---|---|---|---|
| F1 | Global-role vocabulary split (`StandardUser` vs `TenantUser`); Change Role sends `{newRole}` but backend requires `{globalRole}`, so all single and bulk role changes fail with a 400; "Standard User" filter always empty | CD | H | H | FE `services/users.service.ts:455-460`; `people.tsx:50-53,413`; `BulkChangeUserRoleModal.tsx:26-29,93`; `packages/types/src/auth.ts:10`; BE `users.controller.ts:274-285`; shared-types `role.schema.ts:141-143`, `user.schema.ts:22` |
| F2 | Employment-status update uses POST; backend and API spec only define PATCH, so terminate/resign/on-leave cannot be recorded (expected 403 "Missing Authentication Token" → "Access Denied") | CD | H | H (static) | FE `apps/people/src/services/staff.service.ts:209-214`; BE `staff.controller.ts:237`; `tenant-api-prod.json` `/staff/{staffId}/employment-status` = patch |
| F3 | Staff delete leaves Cognito login and school roles active; dialog claims access is removed | CD (security) | H | H | BE `staff.service.ts:765-794`; FE people.json:432 |
| F4 | "System/Platform Access: Active" derived only from `userId` existence | CD | M-H | H | `AccessChip.tsx:10-19`; `StaffTable.tsx:191-195`; `detail.tsx:630-650` |
| F5 | `pending`/"Invited" never becomes `active` on normal sign-in; status and counts stale | CD (BE-rooted, FE-visible) | M | M-H | BE `users.service.ts:187`; `security.service.ts:503-538` |
| F6 | Write actions shown to roles the backend rejects (table in §2.4) | CD | M | H | §2.4 |
| F7 | Principal-allowed role assignment and school role change/deactivate have no UI; `/users/me/permissions` unused | MC/PD | L | H | BE `roles.service.ts:73-99`; `roles.controller.ts:92-135` |
| F8 | URL-reachable pages without adequate guards (auth-debug, people, access, organization) | CD | L-M | H | §2.3 |
| F9 | Roles & Permissions matrix is a static client copy that diverges from backend enforcement; 5 of 9 actions; misleading coverage % | CD | M | H | `rbac-security.tsx:48,81-86,252`; `permissions.ts:130-402`; BE `role-assignment.entity.ts:155-262` |
| F10 | User Assignments doesn't show assignments; 100-user cap; no error state; AssignUserModal silent on success and failure; 6 vs 9 roles | CD/UX | M | H | `rbac-security.tsx:437-441,520-529,603-608`; `AssignUserModal.tsx:17-24,52-68,214` |
| F11 | Full user admin page `/settings/access` orphaned; reachable page has no lifecycle actions | UX | M | H | `router.tsx:555-559`; `sidebar-modules.ts:322-356` |
| F12 | Overview "Add Staff Member" opens Quick Add User (POST `/users`), unlike the Directory's wizard | CD | M | H | `overview.tsx:231-235,372` |
| F13 | Employment-type breakdown computed from employment status | CD | L-M | H | `overview.tsx:84-86,290-292` |
| F14 | `/people/new` live fake wizard (no API; bad redirect) | CD | L | H | `routes/new.tsx:83-95`; people `router.tsx:63-67` |
| F15 | Portal-access grant: non-atomic; success toast on reuse or failed role; no revoke; `hasPortalAccess` badge without an account (silent 403 for non-admin registrars) | R | M-H | M-H | `useStudents.ts:493-526`; BE `users.service.ts:1164-1230`; BE-ac `students.service.ts:227,309,1995-2048` |
| F16 | Student email at registration silently creates a minor's login and sends an invite | PD/R | M | H | BE-ac `students.service.ts:2048-2070`; `ContactInfoStep.tsx:64-70` |
| F17 | Staff who are also parents at the same school can't reach the parent portal (primary-role checks) | CD | M | M-H | `useParentChildren.ts:31-33`; `useStudentIdentity.ts:31-33`; `useSidebarModule.ts:85-90` |
| F18 | Suspend copy overclaims session revocation; Delete copy says "permanent"; Change Role doesn't warn about session revoke | R | M | M-H | `people.tsx:206-217`; `BulkSuspendUsersModal.tsx:153`; BE `users.service.ts:384-399,565-660,1119` |
| F19 | No resend invite, no Cognito/invite state, no effective-permissions view, no per-user access timeline, no non-staff role revocation, no "add login to existing staff" | MC | M | H | §5; `people.tsx:453-455`; `EditUserModal.tsx` unused |
| F20 | Accessibility: tabs, toggles, matrix cells, menus and modals lack roles, names and state; colour-only selection; malformed Suspend button class | CD/UX | M | H (a11y) / M (class) | §6 |
| F21 | Hard-coded English across IAM screens; raw enums in header and toasts | UX | M | H | §6 |
| F22 | Security Policies not responsive (fixed-width side panels) | UX | L-M | H | `rbac-security.tsx:139,339,539-541` |
| F23 | Profile security summary shows defaults ("MFA Not Enabled", "Never") when the security fetch 403s; any staff fetch error shows "not found" | CD | L-M | H | `detail.tsx:667-703,1585-1605` |
| F24 | `edforge-auth` cookie (identity + roles) has no `Secure` flag; UI trusts the rehydrated cookie until revalidation | R | L | H | `auth.store.ts:208-238` |
| F25 | `TenantAdmin` bypasses every ABAC check with no separation of duties; staff self-service (own leave) is TenantAdmin-only on the backend | PD | — | H | `engine.ts:59-62`; BE `leave.controller.ts:52-54` |

---

## 9. Recommendations, in order

1. **Unify the global-role enum on `TenantUser`** in `@edforge/types`. Fix the `changeGlobalRole` body (`{ globalRole }`) and the filter values. Add a contract test that parses frontend payloads with the shared-types Zod schemas (closes F1 and catches F2-class drift).
2. **Change `updateEmploymentStatus` to `apiPatch`.** Then make staff delete and termination call the user-disable + role-cascade path, or block delete while a login exists. Fix the dialog copy (F2, F3).
3. **Drive "System Access" from the linked user's status,** with Cognito state where available. Have the backend flip `pending → active` on first session registration (F4, F5).
4. **Gate write affordances on the backend's real rule** (TenantAdmin for identity writes) instead of `ROLE_PERMISSIONS`. Better, serve permissions from `/users/me/permissions`. Add route-level `RequirePermission` for `/people/$`, `/settings/access` and `/settings/auth-debug` (F6, F8).
5. **Make one "Users & Access" page:** link `/settings/access` from the nav, merge it with User Assignments, show per-school roles with revoke, paginate server-side, and add resend-invite and invite state (F10, F11, F19).
6. **Make portal access transactional and truthful:** report "existing account reused / invite not resent", fail loudly when the role assignment fails, add revoke, and require explicit opt-in for student logins (F15, F16).
7. **Use `schoolRoles` (all roles) for portal resolution and home-module choice,** and offer a role switcher when a user holds more than one (F17).
8. **Fix accessibility basics** (tabs, `aria-pressed`, labelled icons, dialog semantics), **move the strings to i18n**, and **make Security Policies stack below `md`** (F20-F22).
