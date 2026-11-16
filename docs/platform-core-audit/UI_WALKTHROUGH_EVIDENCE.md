# Core IAM — Live UI Walkthrough Evidence (2026-11-16)

**Status:** evidence artifact for [UI_WALKTHROUGH_PLAN.md](UI_WALKTHROUGH_PLAN.md). This is a read-only walkthrough of the production-backed web app using the tenant's test schools. Finding IDs refer to [EDFORGE_IAM_PEOPLE_AUDIT.md](EDFORGE_IAM_PEOPLE_AUDIT.md).

**Sanitization.** The report records route templates (`:id` for every UUID), methods, status codes, query-parameter names, timings and response shapes (keys, types, counts, enum values). Names, emails and phone numbers are reduced to *present / absent*. No tenant IDs, user IDs, hostnames, tokens or raw bodies appear here. Schools are labelled **SC** (the tenant's default test school; the TenantAdmin landed there) and **GG** (the school from the GP-01 incident). Both belong to the tenant's development PABSON workspace.

**Accounts used.** TenantAdmin (W0–W16), Parent at GG (W17), Student at GG — the parent's own child (W18), Teacher at GG + SC (W19). **The Principal account was not run** (the owner chose to skip it).

**How the evidence was gathered**
- **App traffic.** A small in-page recorder wrapped `XMLHttpRequest`/`fetch` and kept only shapes and enum counts, never values. The browser's network log supplied statuses for full page loads.
- **Direct reads.** Where the UI never calls an endpoint (family, timeline, sections, export, role reads), I sent single `GET` requests from the signed-in session. These are marked **(direct GET)**, and only status and counts were recorded. No direct request was anything other than `GET`.
- **No writes by me.** I submitted no form and clicked no Save / Create / Grant / Suspend / Delete / Change-role / Revoke control.
- **Writes the app made on its own:**
  - `POST /users/:id/security/sessions` on every full page load (session registration). One extra registration came from my single direct-URL navigation, before I switched to in-app navigation.
  - `PATCH /users/:id/security/sessions/:id` periodically (session heartbeat).
  - One owner sign-in attempt registered a session and then bounced to the public landing page (see open question Q1).
- **Owner screenshots.** Two TenantAdmin screenshots of the GG student list and student Family tab, supplied by the owner, are cited as **(owner screenshot)**.
- **Stop condition hit once.** In W3, an audit-log entry records the SC school's name having been changed to a real pilot school's name and later changed back. The owner reviewed it and said to continue. The name is not reproduced here.

---

## 1. Per-screen evidence

### W0 — Sign-in and shell bootstrap (TenantAdmin)
**Requests at load** (all 200, ~0.7–1.4 s):
1. `GET /users/me`
2. `GET /tenants/:id`
3. `GET /schools?tenantId`
4. `GET /tenants/:id/settings`
5. **`POST /users/:id/security/sessions`** — the app's own session-registration write
6. `GET /schools/:id/academic-years/current` (twice)
7. `GET /schools/:id/configuration`
8. `GET /users/:id`
9. Dashboard reads: `finance/schools/:id/dashboard/summary`, `academics/attendance/trend`, `academics/sections?schoolId,isActive,limit=50` (twice), `academics/dashboard/overview`, `academics/attendance/overview`, `academics/attendance/alerts`

Parent, Student and Teacher sessions call `GET /tenants/my/settings` instead of `/tenants/:id/settings`.

**`/users/me/permissions` is never called by the UI.** A direct GET returns `{userId, globalRole, isFullAccess, schoolPermissions[]}`. For TenantAdmin that is `isFullAccess:true` and an empty `schoolPermissions`.

**Where the shell's role comes from.** The shell takes its role from three places:
- **`GET /users/me`:** keys `userId, email, firstName, lastName, displayName, address{}, globalRole, status, tenantId, assignments[], defaultSchoolId, lastLoginAt, createdAt, updatedAt`. There is no permission data. `assignments` is `[]` for TenantAdmin. For school roles it is `[{schoolId, schoolName, role, roles[]}]`.
- **ID-token claims:** `custom:userRole` (`TenantAdmin` | `TenantUser`), `custom:tenantId`, `custom:tenantTier`, `cognito:groups` (one entry, the tenant).
- **Persisted client state.** Two cookies that page scripts can read (not HttpOnly):
  - `edforge-auth` = `{isAuthenticated, tenantName, tenantTier, user{id, tenantId, email, name, displayName, globalRole, assignments{schoolId: role}, schoolRoles{schoolId: [roles]}}}`. Email and display name are **present** in it.
  - `edforge-app` = `{activeSchoolId, activeSchoolStatus, sidebarCollapsed, theme}`.

  The cookie spells the global role three ways depending on the account: `TenantAdmin`, and `StandardUser` for every `TenantUser`.

**Client storage.** Amplify ID, access and refresh tokens are in `localStorage`. `localStorage.debug` is set to a third-party SDK namespace.

**Home KPIs:** "need attention" shows two signals; students 261; active sections 10.

### W1 — School switcher
- The switcher offers **4 schools**, one with a "Setup" badge.
- Switching makes **no server write**. The app refetches `academic-years/current`, `configuration` and the current page's data. `edforge-app.activeSchoolId` and `activeSchoolStatus` change on the client.
- I switched to GG and back to SC.

### W2 — Settings overview and Workspace
- `/settings` calls `GET /users/:id`. The header shows the raw `TenantAdmin` enum.
- Overview cards: Account, Security, Preferences, Organization, Workspace, Branding, Fee Structures, Payment Gateways.
- Settings sidebar links: account, preferences, security, workspace, organization, **security-policies** ("RBAC Security") and **auth-debug** ("Auth Debug").
- **No link anywhere points to `/settings/access`.**
- `/settings/workspace` calls `GET /tenants/:id/settings`, `/schools/:id/configuration` and `/users/me`. Settings shape:
  - `regional{defaultLocale, defaultCalendarSystem, enableDualDateDisplay, defaultDateFormat, defaultTimeFormat, defaultCurrency, defaultNumberFormat, defaultWeekStartsOn, defaultTimezone}`
  - `branding{organizationName}`, `policies{defaultAttendancePolicy}`
  - `isLocked`, `lockReason`, `lockHolders[2]{schoolId, schoolName, yearId, yearName}`, `workspaceConfirmedAt`
- The UI shows archetype PABSON, country NPL, tier BASIC, NPR, Asia/Kathmandu, BS. Settings are locked by two schools' academic years.

### W3 — Organization → school detail → Audit Log
- `/settings/organization`: `education-organizations/sea` → **404**; `escs`, `leas`, `hierarchy` → 200. The UI says "3 organizations · 3 schools", while the switcher lists 4 (the setup-status school is excluded).
- School detail calls `GET /schools/:id`, `/activation-requirements`, `/academic-years`, `/calendar-dates/stats?academicYearId` and `/holidays?locale,startDate,endDate`.
- **Audit Log tab:** `GET /schools/:id/audit-log` (200, 1.6 s) returns `{items[49], hasMore:false}`. Item keys: `auditId, entityType, action, targetEntity, targetEntityId, entityKey, changes[{field, oldValue, newValue}], changedBy, changedByName, changedAt, severity, version, …`.
  - `targetEntity`: SCHOOL 20, REPORTING_SNAPSHOT 15, GRADING_PERIOD 9, CALENDAR_BLOCK 2, CONFIG 2, CALENDAR 1.
  - **There are no USER / ROLE / STAFF / STUDENT / GUARDIAN entries.**
  - `action`: update 27, create 18, exam_dates_updated 3, status_change 1.
  - The UI prints raw JSON change arrays and shows the actor as "System" on every row, although `changedByName` is present (2 distinct values).

### W4 — Roles & Permissions
- The page load fires `GET /users?limit=100` (used by the next tab). **The matrix itself makes no API call**, so it is static.
- Nine system roles with "N perms · %": Principal 84·73%, VicePrincipal 33·29%, Teacher 23·20%, Accountant 27·23%, Counselor 10·9%, Nurse 8·7%, Staff 9·8%, Student 8·7%, Parent 8·7%.
- Columns: View / Create / Edit / Delete / Manage (5 actions) across 23 resources.

### W5 — User Assignments (`?tab=assignments`)
- Switching to this tab makes no new call; it reuses the list.
- `GET /users?limit=100` returns `{items[38], hasMore:false}`. Item keys: `userId, email, firstName, lastName, displayName, phone, address{}, globalRole, status, staffId?, lastLoginAt?, createdAt, updatedAt`. There are no school roles in the list.
- `globalRole`: **TenantAdmin 16**, TenantUser 22. `status`: pending 29, inactive 7, active 2.
- **7 users are `pending` and have a `lastLoginAt`** (2026-08, 2026-09, and 5 in 2026-11).
- UI:
  - Stats: "38 Total users · 2 Active". BY ROLE: Tenant Admin 16 / Standard User 22.
  - The ROLE column shows only the global role. STATUS shows "Invited" or "Inactive". One row reads "Invited" with "Last active 3d ago".
  - The row menu offers **only "Copy email"**.
- **Assign User modal** (opened and cancelled; no call on open): 4 schools; roles offered are Principal, Teacher, Staff, Accountant, Student and Parent. **VicePrincipal, Counselor and Nurse are missing.**

### W6 — User Accounts (`/settings/access`, direct route)
- `GET /users?limit=50` (200, 0.75 s). Stats: Total 38 / Active 2 / Suspended 0 / Pending 29. The 7 inactive users have no stat card.
- Columns: NAME / ROLE (User | Admin) / STATUS (Pending | Inactive) / LAST LOGIN / MFA.
- **MFA reads "Off" on every row, but the list payload has no MFA field.**
- Several rows read **"Pending" with "Last login Nov 13, 2026"**.
- Row menu for a pending user (opened only): Change Role, Activate, Suspend, Delete User. Per source, Deactivate appears only for `active` users, and the self row disables Change Role and Delete.

### W7 — Self security (`/settings/security`)
- `GET /users/:id/security` returns `{userId, email, mfaEnabled:false, lastLoginAt, lastLoginIp(present), accountLocked, failedLoginAttempts, activeSessions, securityScore, recommendations[2]}`. For a user who has never signed in, `lastLoginAt` and `lastLoginIp` are absent.
- Active Sessions tab: `GET /users/:id/security/sessions` returns `{sessions[16], total, currentSessionId}`.
  - Each session has `{sessionId, createdAt, lastActivityAt, expiresAt(+24h), ipAddress, userAgent, deviceType, browser, os, isCurrent}`.
  - `isCurrent`: true 1 / false 15. **14 of the 16 were created today.** There are only 3 distinct user agents.
- Login History tab: `GET /users/:id/security/login-history?limit=10` returns `{entries[10]{timestamp, status, ipAddress, userAgent, deviceType, browser, os}, total, hasMore, nextCursor}`.
- The UI shows "Password · Never changed", "16 active sessions" and a "Change" button (not clicked). There is no MFA section.

### W8 — People overview (`/people`)
- One call: `GET /staff?limit=20&schoolId` (200, 0.8–1.4 s) returns `{items[11], hasMore:false, partial:false}`. Item keys:
  - Identity and contact: `staffId, staffUniqueId, tenantId, userId?, names, email, phone, birthDate, gender, addresses[]`
  - Employment: `primarySchoolId, schoolAssignments[{schoolId, role, isPrimary, beginDate}], role, employmentType, employmentStatus, status, hireDate`
  - Ed-Fi flags
- **Data, counted by role / employmentStatus / status / login:**

| role | employment | status | userId | count |
|---|---|---|---|---|
| principal | active | active | present | 4 |
| principal | terminated | inactive | present | 2 |
| teacher | active | active | present | 1 |
| teacher | terminated | inactive | present | 2 |
| vice_principal | active | active | absent | 1 |
| teacher | active | active | absent | 1 |

  `employmentType` is `full_time` for all 11.

| UI tile | Shows | What the data supports |
|---|---|---|
| TOTAL STAFF | 11, "1 this month" | 11 includes 4 terminated; 1 created and 1 hired in November (matches) |
| ACTIVE TEACHERS | 4, "full-time / contract" | 4 teacher rows, but **2 are terminated** |
| SYSTEM ACCESS | 9, "2 no access" | 9 rows with `userId`, **including all 4 terminated** |
| Employment type | Full-time 64% · Contract 0% · Part-time 36% | All 11 are `full_time`. 64/36 is exactly **7 active / 4 terminated** |
| Recent Activity | 5 × "User account created for …" | Built on the client from `createdAt`; no activity API |

### W9 — Staff Directory (`/people/staff`)
- Same `GET /staff?limit=20&schoolId`, fired twice on load. Page sizes are 10/20/50/100, and the footer reads "Showing 1-11 of 11".
- KPIs:
  - **"TOTAL STAFF 11 · all active"** — 4 rows are terminated.
  - **"TEACHERS 4 · active"** — 2 of those are terminated.
  - "SYSTEM ACCESS 9 · 2 no access".
- The row STATUS column correctly shows Terminated. The **SYSTEM ACCESS column shows "Active" for all 4 terminated rows that have a `userId`**, and "No Access" for the 2 rows without one.
- The menu titled **"FILTER BY STATUS" lists Teachers / Principal / Support**, which are roles. There is no employment-status option. "More filters" opens nothing visible.
- The header has both "Quick add user account" and "Add Staff Member".
- **Need attention.** The header "1 • 1 need attention" is **two signals**, not two staff:
  - CAPACITY: "11 staff not assigned to a department" (the terminated staff are counted).
  - DATA QUALITY: "2 staff have no system access … Create their user accounts from the directory".
  
  Neither signal has an action link; the only control is a dismiss (X), which I did not click. Severity is shown by chip colour and label.
- Clicking a row opens a "Staff Details" drawer built from list data (no call). Its menu offers View Full Profile, Edit Staff Member and **Delete Staff Member**, including on terminated staff.

### W10 — Staff profile (terminated principal with a linked login)
- **On load:** `GET /staff/:id`, `/staff/:id/assignments`, `/schools`, `/academics/sections?teacherId`, `/staff?schoolId&limit=100`, `academic-years/current`, `/users/:id/security`, `academics/schools/:id/years/:id/enrollments/summary` (all 200).
- `/staff/:id`: `employmentStatus=terminated`, `status=inactive`, `userId` present, one embedded `schoolAssignments` entry (principal, primary).
- **`/staff/:id/assignments`: `items[1].assignmentStatus = active`** while the staff member is terminated.
- `/users/:id/security`: `{userId, email, mfaEnabled, accountLocked, failedLoginAttempts, activeSessions, securityScore, recommendations}`. There is no account-status or enabled field.
- **Tabs and their calls:**
  - **Profile** (no call): "Platform Access — Linked user account for system login — **Active**"; "MFA Not Enabled · Active Sessions 0 · Last Login Never" (this user really has never signed in).
  - **Overview:** staffing ratio "Staff 11 · Students 261 · 1:24", which counts terminated staff.
  - **Credentials:** `GET /staff/:id/credentials` → `{items[0], hasMore, partial}`.
  - **Trainings:** `GET /staff/:id/trainings`.
  - **History:** `GET /staff/:id/employment-history` → **`items[0]`**. The termination left no history record. An "Update Status" button is shown (not clicked).
  - **Leave:** `GET /staff/:id/leave`.
  - **Security:** `GET /users/:id/security/sessions` → `{sessions[0], total}`.
- **Role rows of the 4 terminated staff's users (direct GET `/users/:id/roles`):** all 4 still have an **active** school role at SC (Principal ×2, Teacher ×2), and **one is a `TenantAdmin`**. In `GET /users`, all 4 have `status=pending`, not inactive or suspended.

### W11 — Staff wizard (`/people/staff/new`, opened only; nothing typed)
- No call on open. Steps: Personal Info, Contact, Employment, Assignment, Review & Create. Clicking a step header reached Contact without the required fields; later steps are gated.
- **Per source (frontend `751f501`):**
  - The Employment step has a `createUserAccount` toggle. Submitting with it calls `POST /staff/with-user` with `{…, createUserAccount:true, globalRole: TenantAdmin|TenantUser (default TenantUser), temporaryPassword?}`; otherwise it calls `POST /staff`.
  - Additional assignments are then posted one by one with `POST /staff/:id/assignments`, and a failure only raises a warning toast.
  - Files: `StaffWizard.tsx:155-185`, `staff-wizard.utils.ts:180-235`, `staff.service.ts:71-82`.

### W12 — Students list (`/academics/students`)
- **Calls:**
  - `academic-years/current`, `grading-periods`
  - `GET /schools/:id/staff` (3.9 s), `/schools/:id`
  - `dashboard/overview` (3.0 s), `attendance/alerts`, `attendance/trend` (5.5 s), `attendance/student-trends?studentIds`
  - **`GET /academics/students?schoolId,limit=50`** (5.9 s), returning `{items[50], lastEvaluatedKey, hasMore}`
- **Guardians in the list are slimmed:** `guardianId, relationship, firstName, lastName, isPrimary, hasPortalAccess, canPickup`. There is **no email, phone or user id**.
- **All pages (direct GET, `limit=100` with cursor):** 3 pages, **298 students** — active 260, pending 25, inactive 12, withdrawn 1. There are 532 guardians, and **exactly 1 has `hasPortalAccess:true`**.
- The UI shows "TOTAL ENROLLED 261 +1 across 13 grades" and the footer "Showing 1-50 of 50+".

### W13 — Student profile (the SC student whose guardian has the portal flag)
- **On load:**
  - `GET /academics/students/:id/profile?schoolId` — the UI uses `/profile`, not `/academics/students/:id`
  - `attendance/student/:id?startDate,endDate`, `attendance/student/:id/summary`
  - `students/:id/grades?schoolId,academicYearId`
  - `/schools/:id/academic-years`
  - `finance/schools/:id/student-accounts?limit=50` (3.1 s; a whole-school page fetched to show one student)
- **Guardian shape** (both `/profile` and a direct `GET /academics/students/:id`): `guardianId, relationship, firstName, lastName, email(present), phone(present), phoneType, isPrimary, hasPortalAccess:true, canPickup`. **There is no `userId` or other link id.**
- Cross-check, computed in the page with booleans only: a USER exists with that guardian's email, but its `status` is `pending`, its role is `TenantUser`, and it has **never signed in**.
- **Tabs:**
  - Overview, Profile ("Show sensitive details"), Enrollment ("New School Enrollment", "Add to Section") and Demographics ("Edit") make no calls.
  - **Family** calls `GET /academics/students/:id/family?schoolId` → `{family:null, siblings[0]}`. The guardian card shows the badges "Primary · Father · Portal Access · Pickup Auth", with no linked/unlinked indicator.
  - There is **no Timeline or Sections tab** and no client call to `/timeline` or `/sections` from this page.

### W14 — Registration wizard (`?tab=registration`, opened only)
- Calls: `enrollments/summary`, `enrollments?limit=50`. Steps: Personal Info, Contact, Guardians, Medical, Enrollment, Review. Step 1's required fields block going further.
- **Per source:**
  - The student email helper text reads "Optional for students" (`packages/i18n/src/locales/en/academics.json:2290`).
  - The guardian form has a `hasPortalAccess` checkbox, and ticking it makes email required (`GuardianForm.tsx:135,177`).
  - Submit calls `POST /academics/students`; the duplicate check calls `POST /academics/students/check-duplicate`.

### W15 — Sections and Teachers
- **`/academics/sections` shows "Page not found."** Sections live at `/academics/classrooms`.
- **`/academics/classrooms`:** calls `sections?schoolId,limit=50`, `courses?isActive,limit=100`, `sections?schoolId,academicYearId,isActive,limit=50` (8 items + `total`) and `attendance/overview`.
  - The UI shows "TOTAL SECTIONS 8 · TOTAL STUDENTS 114". **The Home dashboard shows "ACTIVE SECTIONS 10"** because it queries without `academicYearId`.
  - Sections carry `primaryTeacherId` (a staffId) and a copied `primaryTeacherName`. The 3 distinct teachers resolve to active staff (a teacher, the vice principal and a principal).
- **`/academics/teachers`** has no sidebar link; reached directly. It calls `GET /schools/:id/staff?limit=50` (11 items). The UI shows "Total Staff 11 · **Teachers 4** · Active 7 · Roles 3"; Teachers includes the 2 terminated teachers.

### W16 — Finance identity touch points
- `/finance` calls `student-accounts/summary`, `fee-structures?limit=100` (plus a `cursor` page) and `dashboard/summary`. The cursor is a base64 encoding of the raw DynamoDB key, including the tenant id.
- `/finance/accounts` calls `GET /finance/schools/:id/student-accounts?limit=50`. Item keys: `id, studentId, schoolId, studentName, studentFullName, gradeLevel, balance, totalPaid, lastPaymentDate, openingBalance*`.
  - **There are no guardian fields, and no admin flow uses `linked=true`.**
  - The UI says "292 accounts". Compare 298 student rows and 261 enrolled.

### Status-and-count baselines (TenantAdmin, direct GET, SC)
| Endpoint | Status | Count / shape |
|---|---|---|
| `GET /academics/schools/:sid/families?limit=100` | 200 | 2 families; `primaryContact{name, phone}` |
| `GET …/families/:fid/members` | 200 | 3 `{familyId, studentId, studentName, addedBy, createdAt}` |
| `GET /academics/students/:id/family?schoolId` | 200 | family present, 2 siblings |
| `GET /academics/students/:id/timeline?schoolId` | 200 | `{studentId, enrollments[1], total}` |
| `GET /academics/students/:id/sections?schoolId` | 200 | `[]` |
| `GET /academics/schools/:sid/years/:yid/enrollments/export` | 200 | CSV, header + 261 rows; columns `studentId, studentName, gradeLevel, enrollmentDate, enrollmentType, status, entry/residency/exit descriptors, primarySchool, FTE, repeatGradeIndicator, notes` |
| `GET /users/:id/roles` | 200 | `{userId, globalRole, schoolRoles[{schoolId, role, roles[], isActive, assignedAt, assignedBy}]}` |

### W17 — Parent persona (Parent at GG; the owner confirms this parent has a child at GG)
- **Sign-in load:** `/users/me`, `/tenants/:id`, `/schools?tenantId`, `/tenants/my/settings`, **`POST …/security/sessions`** (app), `/users/:id`, GG `academic-years/current`, GG `configuration`.
- **Account state:**
  - `/users/me`: `globalRole=TenantUser`, **`status=pending`** while signed in, `assignments[{GG, role:Parent, roles[Parent]}]`.
  - Cookie: `globalRole: "StandardUser"`, `assignments{GG: Parent}`.
  - Sidebar: Home, Parent portal (Grades, Attendance, Schedule, Fees), Settings.
- **The children request (GP-01).**
  - `/parent-portal` sends exactly **`GET /academics/students?schoolId=<GG>&limit=50`**, which returns **200 `{items:[], hasMore:false}`** (0.9 s).
  - The UI shows "No Children Found — We couldn't find any student records linked to your account. Please contact your school administrator if this issue persists."
  - Grades, Attendance, Schedule and Fees make no further call and show the same empty state.
- **Discriminator (direct GET, parent token):**
  - `GET /academics/students?schoolId=<GG>&linked=true&limit=50` → **200, 0 items, `hasMore:false`**.
  - SC student list and SC linked list → 403 "Permission denied: students:view".
- **Probes (direct GET):**

| Probe | Status | Count |
|---|---|---|
| GG enrollment export | **200** | CSV header + **3 rows (whole-school roster)** |
| GG families list | 200 | 0 (GG has no families) |
| SC families / members / student family | 403 | — |
| `/users/:otherPrincipal/roles`, `/users/:tenantAdmin/roles` | **200** | role rows returned |
| SC student timeline, no `schoolId` | 400 | "Missing required parameter: schoolId" |
| **SC student timeline with `schoolId=<GG>`** | **200** | **1 enrollment; record's `schoolId` = SC; `studentName` present** |
| SC student timeline with `schoolId=<SC>` | 403 | students:view |
| SC student sections with `schoolId=<GG>` | 200 | `[]` (passes authorization; no data) |
| SC student sections with `schoolId=<SC>` | 403 | scheduling:view |
| SC student family with `schoolId=<GG>` | 200 | `{family:null, siblings[]}` (family lookup follows the `schoolId` parameter) |
| `/staff/:id`, `/staff?schoolId=<GG>`, SC student `/profile` | 403 | — |

- **What the UI offers the Parent (UX-04/09):**
  - `/settings` shows "StandardUser" and the Organization and Workspace cards.
  - `/settings/organization` renders the whole organization hierarchy (200s).
  - `/settings/workspace` gets `403` twice and shows "Access Denied".
  - `/settings/security-policies` and `/settings/access` show a client-side "Access Denied".
  - **`/people` gets `GET /staff` 403 twice, yet renders "All clear · Add Staff Member · TOTAL STAFF 0".**
  - **`/academics/students` renders for the Parent:** `schools/:id/staff` returns 403, but `dashboard/overview` returns 200 with school-wide aggregates (`totalEnrolled, byGradeLevel, byStatus, attendance totals`), and attendance trend/alerts return 200. The UI shows "TOTAL ENROLLED 1".
  - `/finance` shows "Access Denied … Go to Family Portal".
- **Owner screenshots (TenantAdmin, GG):**
  - The GG list shows 2 students, both "Pending". The parent's child's primary guardian has the badges "PRIMARY · PORTAL · PICKUP".
  - The child's Family tab shows "Portal Access" **and still offers "Grant Portal Access"** for that guardian.

### W18 — Student persona (GG; the same child as W17)
- **Sign-in load:** the same bootstrap as the Parent, plus the self lookup **`GET /academics/students?schoolId=<GG>&limit=1`** → 200, **1 item**. That is followed by `grading-periods`, `students/:id/grades`, `grading-policies`, `students/:id/attendance/summary`, `students/:id/attendance?month`, `calendar-dates?month`, `students/:id/sections?schoolId,academicYearId` and `bell-schedules`.
- **Account state:**
  - `/users/me`: `TenantUser`, **`status=pending`** while signed in, `assignments[{GG, Student}]`.
  - The `limit=50` list also returns exactly 1, so the list is scoped to the student.
  - The self profile has `status=pending` and 2 guardians (email and phone present), `hasPortalAccess` `[true, false]`, and no guardian `userId`.
- **Probes (direct GET):**

| Probe | Status | Count |
|---|---|---|
| Own family | 200 | `{family:null, siblings 0}` |
| Own timeline | 200 | 0 |
| GG families | 200 | 0 |
| **GG enrollment export** | **200** | header + 3 rows |
| SC enrollment export | 403 | enrollment:view |
| **SC student timeline with `schoolId=<GG>`** | **200** | 1 |
| SC student sections / family with `schoolId=<GG>` | 200 | 0 / 0 siblings |
| `/users/:otherPrincipal/roles`, `/users/:tenantAdmin/roles` | **200** | — |
| `/users/me/permissions` | 200 | — |

- **UI:**
  - The sidebar has Grades, Attendance, Schedule, **Assignments** and Settings. **`/student-portal/assignments` → "404 Page not found."**
  - Schedule opens on "This week April 6 — 10, 2026" on 2026-11-16.
  - There is no family or sibling UI.
  - The Student can open `/people` ("All clear · Add Staff Member · TOTAL STAFF 0", with staff 403) and `/academics/students` ("TOTAL ENROLLED 1").

### W19 — Teacher persona (Teacher at GG and SC; active school GG). Principal: not run.
- **Load:** bootstrap plus `/academics/sections` and `attendance/overview`. Home shows "MY SECTIONS 0 · TOTAL STUDENTS 0".
- `/users/me`: `TenantUser`, `status=active`, `assignments[GG Teacher, SC Teacher]`. Sidebar: Home, Academics, People, Settings, Classrooms.
- **Probes (direct GET, SC; the Teacher has 0 primary sections at SC):**

| Probe | Status | Count |
|---|---|---|
| **SC families** | **200** | **2; `primaryContact{name, phone}`, phone present on both** |
| SC family detail / **members** | 200 / **200** | — / **3** |
| **Siblings of an SC student** | **200** | **2** |
| SC students list | 200 | **20** (`hasMore:false`, slim guardians) |
| Profile of an out-of-scope SC student | 404 | "Student not found" |
| **Same student's timeline `?schoolId=<SC>`** | **200** | **1** |
| Same student's sections | 200 | 0 |
| SC enrollment export | 403 | enrollment:view |
| **SC staff list** | **200** | **11; `birthDate`, `phone`, `addresses` present** |
| SC principal `/staff/:id`, terminated principal employment history, principal leave | **200** | 16 keys / 0 / 0 |
| `/users/:otherPrincipal/roles` | **200** | — |
| `/users?limit=100` | 403 | "Requires one of: TenantAdmin" |
| `/users/:other/security` | 403 | "Cannot access security settings for other users" |

- **What the UI offers the Teacher (GG):**
  - `/people` shows **"Add Staff Member"**; staff creation is `@RequireGlobalRole('TenantAdmin')` (`staff.controller.ts:71-73`).
  - `/academics/students` shows **"Add Student"** and Export CSV. The Teacher's default permissions (`role-assignment.entity.ts:205-212`) have no `students:create` and no `staff:*`.
  - `/settings` shows the Organization and Workspace cards. Security Policies and Finance show "Access Denied".

---

## 2. Answers to the brief

1. **Where the shell's role and permissions come from.** The shell uses `GET /users/me` (`globalRole` plus `assignments[]` with primary `role` and `roles[]` per school) and the ID-token `custom:userRole`. It persists them in a cookie that page scripts can read, `edforge-auth`, which also holds email and name. **`/users/me/permissions` is not used by the UI.** It exists and returns `{userId, globalRole, isFullAccess, schoolPermissions[]}`. The fine-grained permission checks shown in the UI come from the client's static matrix (W4).
2. **How users, staff, school roles and global roles relate in the API.**
   - USER rows (`/users`) carry `globalRole`, `status` and an optional `staffId`.
   - STAFF rows (`/staff`) carry an optional `userId`, an embedded `schoolAssignments[]` and `employmentStatus`. Separate STAFF_ASSIGNMENT rows (`/staff/:id/assignments`) carry their own `assignmentStatus`.
   - School roles (`/users/:id/roles`) are a separate list of `{schoolId, role, roles[], isActive}`.
   - None of these lists returns the others. The UI joins them only through `staff.userId`. No `staff.userId` ↔ `user.staffId` mismatches were seen (9 linked pairs).
   - The layers drift: terminated staff still have `assignmentStatus:active`, active school roles, and `pending` users. 16 of the 38 users are TenantAdmin.
3. **"System Access", "Total Staff · all active" and "need attention" (UX-01/02/10).**
   - **System Access is `!!userId`.** It reads Active for 4 terminated staff whose users are `pending` and whose school roles are still active.
   - **"all active" is a fixed label** over 11 rows, 4 of them terminated.
   - **"need attention" counts 2 signals**, one of which counts terminated staff, and neither offers an action.
4. **Account status of invited users who have since signed in (LC-10).** They stay **`pending`**. 7 of 38 users are `pending` and have a `lastLoginAt`, and the Parent and Student accounts I used are `pending` while signed in. The UI shows "Invited" or "Pending" next to "Last active 3d ago" or "Last login Nov 13".
5. **Guardian shape on student detail (GP-02/07).** The guardian has `email` (present), `phone`, `hasPortalAccess`, `isPrimary`, `canPickup` and `relationship`, and **no `userId` or link id**. The list endpoint drops email and phone as well. The UI shows a "Portal Access" badge whether or not an account is linked, and still offers "Grant Portal Access" when the flag is already set (owner screenshot).
6. **The parent portal's children request and its empty state (GP-01).**
   - The request is `GET /academics/students?schoolId=<activeSchool>&limit=50`. An empty `items` shows "No Children Found … contact your school administrator".
   - The parent-scoped `linked=true` read is also empty.
   - The **same pending child is returned to the Student account** by the scoped list. So pending status is not the filter, and caching, pagination and swallowed errors are ruled out (ranks 3–6).
   - The cause is the **parent→student link**: the guardian record has no user id, or holds a user id that is not this parent's `sub`. That is rank 1 or 2, with rank 1 favoured by the flag-set / Grant-still-offered evidence. Confirming it needs a read of the guardian row's `userId`.
7. **Actions offered vs reads that succeed (UX-04).**
   - Parent and Student see a People page with "Add Staff Member", and a students page with school-wide aggregates, while the staff API returns 403.
   - The Teacher sees "Add Staff Member" (TenantAdmin-only on the server) and "Add Student" (no `students:create`).
   - Settings shows Organization and Workspace cards to every role.
   - Principal was not tested.
8. **Family, export, timeline and sections data visible to Parent and Student (SEC-05/06, XM-03).**
   - **Export:** 200 (whole-school CSV) for both.
   - **Timeline:** 200 for both, **including a student at another school** when the caller passes their own school's id.
   - **Sections:** authorization passes the same way, but no data was available to show.
   - **Family:** the family list at their own school is allowed (200), but GG has no families, so family data could not be shown for Parent or Student. Family data was shown to the Teacher at SC.

---

## 3. Findings table

| ID | Status | Evidence |
|---|---|---|
| **GP-01** | **Confirmed live (reproduced). Rank 1/2 isolated; exact rank needs a DB read** | W17: portal `GET /academics/students?schoolId=<GG>&limit=50` → 200, 0 → "No Children Found". `linked=true` → 200, 0. W18: the same pending child is returned to the Student account (`limit=1` → 1). Owner screenshot: guardian flagged Portal and Grant still offered |
| GP-02 | Confirmed live | W13: `hasPortalAccess:true` on a guardian whose user is `pending` and has never signed in. W17 screenshot: flag set, parent unlinked |
| GP-03 | Needs DB read / logs | Not observable from the browser; consistent with GP-01 rank 1 |
| GP-04 | Not reproduced (here) | Scoped and `linked=true` results agree (0 / 0 for the parent, 1 for the student); GG is tiny |
| GP-05 | Needs extra account (Principal) | Not run |
| GP-06 | Not tested | No staff-who-is-a-parent account |
| **GP-07** | **Confirmed live** | W13/W18: no `userId` or link id on guardians in `/profile`, `/students/:id` or the list. Owner screenshot: "Grant Portal Access" offered when the flag is already true |
| GP-09 | Confirmed (working as designed) | W18: no family UI in the student portal |
| GP-10 | Source only | Copy "Optional for students"; the wizard step was not reached without typing |
| GP-11 | Not observable | The parent had no children rendered |
| SEC-05 | **Confirmed live (Teacher); allowed but no data for Parent/Student** | W19: Teacher with 0 sections lists 2 families (contact phone present), 3 members, 2 siblings. W17/W18: GG families → 200 (0 rows) |
| **SEC-06** | **Confirmed live, wider than stated (see SEC-16)** | W19: out-of-scope student, profile 404 but timeline 200. W17/W18: cross-school timeline 200 |
| **SEC-07** | **Confirmed live** | Parent, Student and Teacher read `/users/:id/roles` of a principal and of the TenantAdmin → 200 |
| SEC-13 | **Confirmed live** | W19: Teacher reads the staff list with birthDate, phone and addresses, plus a staff record, employment history and leave |
| SEC-14 | Confirmed live (surfaces present) | "Auth Debug" in the TenantAdmin settings sidebar; `localStorage.debug` set; tokens in `localStorage`; script-readable `edforge-auth` cookie with email |
| SEC-08, 09, 10, 11, 12, 15 | Not tested | Need non-prod writes, Cognito/config reads or an extra account |
| **XM-03** | **Confirmed live** | Parent and Student: GG `enrollments/export` → 200, whole-school CSV. Teacher → 403, as expected |
| XM-02 | Needs DB read | Teacher with 0 primary sections sees 20 SC students (profile scope enforced on others) — see Q3 |
| **LC-01** | **Confirmed live (role / USER level); Cognito state needs a read** | W10: 4 terminated staff → users `pending` (not disabled), school roles active, one TenantAdmin |
| LC-02 | Confirmed live (outcome) | Terminated staff keep every role (`/users/:id/roles`) |
| LC-03 | Needs write (not done) | "Update Status" button present on History; not clicked |
| LC-09 | Confirmed live (partly) | Security Policies offers only "Copy email"; no resend or invite state anywhere |
| **LC-10** | **Confirmed live** | 7/38 users `pending` with `lastLoginAt`; Parent and Student `/users/me` `pending` while signed in; UI "Invited" + "3d ago" |
| LC-11 | Needs write | Change Role offered on User Accounts (not clicked) |
| **UX-01** | **Confirmed live** | "TOTAL STAFF 11 · all active" with 4 terminated |
| **UX-02** | **Confirmed live** | SYSTEM ACCESS "Active" on 4 terminated rows; Profile "Platform Access Active" for a terminated principal |
| **UX-04** | **Confirmed live (Teacher, Parent, Student)** | "Add Staff Member", "Add Student", Organization and Workspace cards; Principal not run |
| **UX-05** | **Confirmed live** | Employment type 64/36 = active/terminated; Active Teachers counts terminated; synthesised Recent Activity |
| UX-06 | Partly confirmed | Both "Quick add user account" and "Add Staff Member" shown; behaviour not exercised |
| **UX-07** | **Confirmed live** | No inbound link to `/settings/access`; Security Policies list shows only the global role and "Copy email" |
| UX-08 | Confirmed live (static matrix) | Matrix makes no call; 5 actions × 23 resources; divergence from backend defaults not re-derived |
| **UX-09** | **Confirmed live** | `/people` shows "All clear · TOTAL STAFF 0" on a 403; User Accounts shows MFA "Off" with no MFA field in the payload |
| **UX-10** | **Confirmed live** | "1 • 1 need attention" = 2 signals; no actions |
| **UX-11** | **Confirmed live** | "FILTER BY STATUS" lists roles; no employment-status filter |
| **UX-12** | **Confirmed live** | Assign User offers 6 of 9 roles |
| **UX-13** | **Confirmed live** | `TenantAdmin`, `StandardUser`, `TenantUser`, "Tenant Admin/Standard User", "Admin/User"; "Invited" vs "Pending" |
| UX-14, 15, 16, 17, 18 | Not assessed | Out of this pass |
| **DATA-01** | **Confirmed live (school audit log)** | 49 entries; no USER/ROLE/STAFF/STUDENT entity types |
| **DATA-06** | **Confirmed live** | Terminated staff: STAFF_ASSIGNMENT `active`, embedded assignment still primary |
| DATA-07 | Not reproduced | 0 `userId`/`staffId` mismatches across 9 linked pairs |
| DATA-04, 09, 10, 12 | Needs DB / Cognito read | — |
| DATA-11 | Partly observed | `/users/me/permissions` shape seen for TenantAdmin only (`isFullAccess`) |

---

## 4. New findings (next free IDs)

| ID | Finding | Severity | Class | Evidence |
|---|---|---|---|---|
| **SEC-16** | `GET /academics/students/:studentId/timeline` authorizes the `schoolId` **query parameter** against the caller's role, then reads by student id alone, so any Parent or Student (and, by extension, any role) at school A reads the enrollment history, including the name, of any student at school B whose UUID they know. With `schoolId=B` it correctly returns 403. Sections behave the same way at the guard (no data available to show). | High | CD | W17/W18: SC student timeline with `schoolId=<GG>` → 200, 1 enrollment whose `schoolId`=SC; with `schoolId=<SC>` → 403. Extends SEC-06 / XM-03 |
| SEC-17 | Parent and Student can read school-wide academic aggregates (`academics/dashboard/overview`: total enrolled, by grade, by status, daily attendance totals; attendance trend and alerts) because `/academics/students` renders for them. | Low | R | W17/W18 |
| SEC-18 | Pagination cursors are base64 of the raw DynamoDB key, including the tenant id and partition/sort-key layout. | Low | R | W16: `fee-structures?cursor=` |
| **LC-15** | Every full page load registers a **new** session (`POST /users/:id/security/sessions`) instead of resuming the current one. Active-session lists grow by one per reload or tab, which buries the "revoke unnecessary sessions" signal and inflates `activeSessions`. | Medium | CD | W7: 16 active sessions, 14 created today, 3 distinct user agents |
| UX-19 | The student sidebar links to `/student-portal/assignments`, which is a 404. The student schedule opens on a stale week (April 2026) in November. | Low-Medium | CD | W18 |
| UX-20 | The same count differs between pages. Active sections: Home 10 vs Classrooms 8 (Home omits `academicYearId`). Students: 261 enrolled vs 298 rows vs 292 finance accounts. The Teachers page and the staffing ratio count terminated staff. | Medium | UX/CD | W0, W8, W12, W15, W16 |
| UX-21 | Navigation dead ends: `/academics/sections` is "Page not found"; `/academics/teachers` exists but has no link. | Low | UX | W15 |
| UX-22 | The school Audit Log renders raw JSON change arrays and shows "System" as the actor on every entry, although `changedByName` is in the payload. | Low-Medium | CD | W3 |

---

## 5. Open questions

1. **Sign-in bounce.** The owner's first TenantAdmin sign-in completed the shell bootstrap (including the session `POST`), then the tab loaded the public landing page `/` (7 aborted loads) and ended on `/login`. A second attempt returned the Cognito error "User does not exist" (3 × 400 from the sign-in call). The third attempt worked. Was the bounce a redirect bug or something the operator did?
2. **GP-01 rank 1 vs 2.** Read the GG student row's guardian `userId` and compare it with the parent's Cognito `sub`. Absent means rank 1; a different value means rank 2. Then check the academics logs around guardian creation for `createParentAccount` 403 or 409, or for an unfinished background run.
3. **Teacher scope.** A Teacher with 0 primary sections at SC receives 20 students from the scoped list, while another SC student's profile returns 404. Which scope rule yields those 20 (co-teacher, homeroom, or a first-page artefact)?
4. **Terminated staff logins (LC-01).** Are the 4 terminated staff users' Cognito accounts still `Enabled`? One holds TenantAdmin.
5. **16 TenantAdmins out of 38 users** in this tenant: test residue, or a sign that `POST /staff/with-user` or the Quick Add paths default to admin?
6. **Principal persona (GP-05, UX-04).** Not run. Does the Principal see Grant Portal Access and staff write actions, and what does the backend return?
7. **SEC-05 for Parent and Student with data.** GG has no family groups. Repeat the probe at a school where the parent's child belongs to a family.
