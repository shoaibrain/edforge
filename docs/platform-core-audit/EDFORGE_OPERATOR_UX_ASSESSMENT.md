# EdForge Operator UX Assessment — People, Staff, Guardians, Accounts & Security

**Status:** audit artifact, read-only (frontend `751f501`, backend `7f5cbe0`). Static review with route→component tracing; **no dev server was run and no screen was viewed**, so visual observations are inferred from code. The owner's screenshots were not available; symptoms attributed to them come from the brief's description.

Finding IDs (UX-, LC-, GP-, SEC-) refer to [EDFORGE_IAM_PEOPLE_AUDIT.md](EDFORGE_IAM_PEOPLE_AUDIT.md). `FE/` = `edforge-saas-frontend/`.

---

## 1. The core problem in one paragraph

EdForge asks operators to manage **four different things** — an HR record (staff), a platform account (user), an authorization grant (school role), and a family relationship (guardian link) — but the UI presents them as overlapping, inconsistently named actions spread over five screens, two of which are not reachable from navigation. Statuses shown to the operator are mostly derived from the wrong source ("System Access: Active" = "a user id exists"; "all active" = "rows loaded"; "Portal Access" = "someone ticked a box"). Several actions report success when the underlying effect did not happen (role change in Edit Staff, parent account "created" when reused, suspend "immediately revokes sessions"), and the two actions an HR operator most needs — record a termination, give an existing staff member a login — either fail or do not exist. The fix is mostly **making the existing domain operations truthful and reachable**, not a redesign.

## 2. Information architecture as built

```
Sidebar
├─ People (requires view staff)
│   ├─ Overview            /people                  ← "Add Staff Member" = Quick Add USER (no staff record)
│   └─ Staff Directory     /people/staff            ← "Add Staff Member" = full STAFF wizard (± login)
│        └─ Staff profile  /people/staff/:id        ← only action: "Assign to School"; Security tab: terminate sessions
├─ Academics
│   └─ Student → Family tab  /academics/students/:id?tab=family   ← "Grant portal access" (guardian login)
│   └─ Registration wizard                                         ← guardian "Portal access" checkbox; student email ⇒ silent login
├─ Settings
│   ├─ RBAC Security → page titled "Security Policies"  /settings/security-policies
│   │     ├─ Roles & Permissions  (static client matrix, read-only)
│   │     └─ User Assignments     (first 100 users, global role only, "Copy email", Assign User modal)
│   └─ Auth Debug (nav hidden for non-admins; route open to all)
└─ (no link) User Accounts  /settings/access   ← the only page with suspend / activate / delete / change global role
└─ (no link) /people/new                         ← mock "new person" wizard; submit does nothing
```

### 2.1 What each action actually does

| Operator intent | Where | Creates / changes | Truthful? |
|---|---|---|---|
| **Add a staff member** | Directory → wizard | STAFF (+ optional Cognito user + USER + role via assignment) | Partly — with "create login" on, most wizard fields are discarded (LC-07) |
| **Add a staff member** | Overview button | Cognito user + USER only, **no STAFF, no role** | No — same label, different object (UX-06) |
| **Create an account** | Directory "Quick add user account"; User Accounts | Cognito user + USER | Yes, but no school role and no staff link |
| **Invite a user** | implicit in every create | Cognito sends temp-password email at create time | No visibility of delivery, no resend (LC-09) |
| **Give an existing staff member a login** | — | — | **Not possible** (LC-08) |
| **Grant a role** | Security Policies → Assign User | ROLE row (multi-role append) | Silent on success and failure; 6 of 9 roles offered (UX-12) |
| **Grant a role** (indirect) | Staff profile → Assign to School | STAFF_ASSIGNMENT + ROLE via role-sync | Can resurrect a terminated person's access (LC-06) |
| **Link a guardian / grant parent portal** | Family tab | Cognito user (or reuse) + Parent role (overwrites staff role) + guardian link | Toast says "created" even when reused or role failed (GP-11); may demote a teacher (LC-05) |
| **Suspend access** | User Accounts (unlinked) | Cognito disable + USER.status | Copy promises immediate session revocation; none happens (SEC-10) |
| **Terminate employment** | Profile → History → Update status | — | **Fails** (POST vs PATCH, LC-03) |
| **Terminate employment** (workaround) | Edit Staff → Employment status | STAFF field only | No history, no access change (LC-04) |
| **"Delete" staff** | Directory | STAFF → terminated/inactive | Dialog promises permanent deletion and access removal; neither happens (LC-02/UX-03) |
| **Change global role** | User Accounts | — | **Always 400** (LC-11) |

## 3. Persona journeys

Each journey is traced through code; "breaks at" names the first point where the operator cannot complete the task correctly.

### 3.1 Tenant administrator — onboard a new teacher with a login
1. People → Staff Directory → Add Staff Member → wizard, tick "Create user account". ✔
2. Fill employee number, hire date, demographics, IEMIS fields. ✔ (UI)
3. Submit → `POST /staff/with-user`. **Breaks:** the saved staff record has the Cognito UUID as employee number, today as hire date, and none of the demographics (LC-07). Neither can be corrected later (`staffUniqueId` is immutable; `hireDate` is ignored by PATCH).
4. Confirm the teacher received the invite. **Breaks:** no screen shows invitation state, Cognito status or delivery (LC-09). If the email bounced, nothing tells the admin; if it expired after 7 days, the teacher is stuck (ForgotPassword is refused in FORCE_CHANGE_PASSWORD; no resend).
5. Verify the teacher's access at the school. **Breaks:** no per-user view of school roles anywhere (UX-07/12).

### 3.2 HR / tenant admin — record a resignation
1. Staff profile → History → Update status → Resigned. **Breaks:** request fails with a generic "Access Denied" (LC-03).
2. Workaround: Edit Staff → Employment status → Resigned → success toast. **Silent defect:** no history, roles stay active, login stays enabled (LC-04, LC-01).
3. Staff Directory now shows the person as Terminated/Resigned with **System Access: Active** — which is *true* (UX-02).
4. To actually cut access the admin must know about `/settings/access` (no link) and Suspend the user — which disables Cognito but does not end sessions or remove roles (SEC-10). If the person was a TenantAdmin, they keep admin rights until the token expires.

### 3.3 School principal — day-to-day people admin
- Sees Add Staff, Edit, Assign to School, credentials, leave approval, Update status, Grant portal access (client matrix allows). **Every one returns 403** at submit (identity writes are TenantAdmin-only) — after the Principal has filled a multi-step wizard in some cases (UX-04).
- Cannot see who holds which role at their school (User Assignments needs TenantAdmin data); yet the backend would let them assign non-Principal roles and list school users (`roles.service.ts:73-99`, `school-users.controller.ts:36-60`) — the opposite mismatch (hidden-but-allowed).
- Registering a student with guardian portal access: badge turns green, nothing is provisioned (403 swallowed) (GP-02/GP-05).

### 3.4 School administrator / registrar — find a parent
- Goal: "which students does Mrs. X have, and can she log in?"
- Only path: search a student → Family tab. There is **no guardian list or search**, no search by guardian email/phone, and the guardian of each sibling is a separate copy (GP-08).
- The Family tab shows a "Portal Access" badge that reflects intent, not a working link; the actual link is never sent to the UI (GP-07). The registrar cannot tell a linked parent from an unlinked one.
- The routed `/people/new?type=guardian` wizard searches mock data and saves nothing.

### 3.5 Teacher
- Lands in their module; People is visible (`view staff`), so they can read the tenant-wide staff directory including colleagues' HR details (SEC-13, policy).
- Can open `/settings/access` (gated on `view staff`) and see row actions that 403.
- If also a parent at the same school: the parent portal is unreachable because entry checks the **primary** role only (GP-06); and if an admin grants them parent access, their Teacher role is replaced by Parent (LC-05).

### 3.6 Parent / guardian
- Signs in → parent portal → "No Children Found". The same screen appears for three different causes — no Parent role at the active school (no request sent), an API error, or a genuinely empty list — with no guidance (GP-01, F-B7.1).
- Can, via direct API, enumerate every family's contact details at the school and any student's siblings (SEC-05) and download the school's enrollment CSV (XM-03). These are not UI journeys but they are reachable with the parent's own token.

### 3.7 Student
- Student portal: home, grades, attendance, schedule. No family or siblings view — **working as built**; exposing siblings needs POL-04.
- A student may have received a login without anyone deciding to give them one (student email at registration silently provisions an account — GP-10).

## 4. Consistency between cards, tables and backend results

| Screen element | Shows | Computed from | Correct source |
|---|---|---|---|
| Directory KPI "Total Staff · all active" | count + fixed label | `allStaff.length` over first 20 loaded rows (`FE/apps/people/src/routes/staff.tsx:240-254, 283-313`) | server summary by `employmentStatus` |
| Directory KPI "System Access" | count | rows with `userId` | account state |
| Directory column "Status" | employmentStatus; success tone for active, neutral for everything else (`StaffTable.tsx:152-165`) | STAFF | ok; tone should match `StaffStatusBadge` (danger for terminated) |
| Directory column "System Access" | Active / No Access (hard-coded English) | `!!userId` (`AccessChip.tsx:10-19`) | USER.status + Cognito enabled + active grants |
| Profile "Platform Access" | Active / No Account | `!!userId` (`detail.tsx:630-655`) | same |
| Profile security summary | MFA, sessions, last login | `/users/:id/security`; on 403 shows defaults "MFA Not Enabled / 0 / Never" (`detail.tsx:667-703`) | show "unavailable" on error |
| Overview "Employment type" bars | Full-time / Contract / Part-time | `employmentStatus` active / on_leave / rest (`overview.tsx:83-86`) | `employmentType` |
| Overview "Total Staff" sub | "1 this month" | hard-coded `count:1` (`overview.tsx:172`) | `hireDate` within month |
| "need attention" pill | "1 · 1 need attention" | number of *signals* per severity, colour-only (`AttentionCorner.tsx:141-146, 223-237`) | number of staff, with text severity |
| User Accounts stats | Total/Active/Suspended/Pending | loaded pages only (50/page) (`people.tsx:410-434`) | server counts |
| User Assignments table | users + global role | `GET /users?limit=100`, no pagination (`rbac-security.tsx:437-441`) | paginated, with per-school roles |
| Security Policies status | "Invited" | USER.status `pending` — never updated after sign-in (LC-10) | invite/account state |
| Family tab "Portal Access" | badge | `guardian.hasPortalAccess` (intent) | link status |
| Roles & Permissions matrix | granted cells | static `ROLE_PERMISSIONS` (FE) | backend `DEFAULT_ROLE_PERMISSIONS` via API |

## 5. Feedback, errors and recovery

- **Success that isn't:** Edit Staff role change (dropped server-side), parent account "created successfully" on reuse or failed role, suspend "immediately revokes sessions", wizard "Staff member and user account created" (data discarded).
- **Failure that looks like empty:** Security Policies users tab ("No users found — Assign a user…"), staff profile ("Staff not found" for 403/500), roster ("All clear", zeros), History tab (empty state on error), parent portal ("No Children Found").
- **Silent failures:** Assign User modal has no success or error handling (`AssignUserModal.tsx:52-68`); registration provisioning failures only logged.
- **Destructive-action friction is inverted:** single staff delete requires typing the email; bulk delete of N needs no typing; removing a school assignment (which removes access) uses `window.confirm` without saying it removes access; granting Principal or TenantAdmin has no confirmation.
- **No operator timeline:** there is no per-person access history (who granted what, when; invitations; sign-ins; suspensions). The backend serves another user's login history to a TenantAdmin (`security.service.ts:868`), but no screen uses it; the only audit log UI is per school and excludes people entities (DATA-01).

## 6. Accessibility, i18n, responsive

- **Accessibility (UX-14):** Security Policies tabs lack `role="tab"`/`aria-selected`; role rail and filters lack `aria-pressed`; permission matrix labels only *denied* cells; menus (User Accounts row menu, staff profile ⋮) lack accessible names and `aria-haspopup/expanded`; custom modals lack `role="dialog"`, `aria-modal`, focus trap; close buttons unlabeled; status conveyed by colour only in several places.
- **i18n (UX-15):** IAM screens (`rbac-security.tsx`, most of `people.tsx`, `AssignUserModal.tsx`, `AccessChip.tsx`, staff profile access/security sections, portal toasts) are hard-coded English despite the `ne` locale; raw enums leak (`StandardUser` in the header avatar menu, "Role changed to TenantAdmin").
- **Responsive (UX-16):** Security Policies uses fixed-width side panels (`w-80`, `w-64`) with no breakpoints.
- **Malformed classes (UX-17):** Suspend confirm button and several badges use `…]0` class typos.

## 7. Recommendations (need-first, smallest coherent set)

Ordered by operator value; each maps to Readiness Plan epics.

1. **Make the existing offboarding truthful (E3).** Fix POST→PATCH; route Delete and the Edit-modal status change through the lifecycle command; rename "Delete" to "Archive/Terminate"; show a confirmation that states exactly what happens to login, roles and sessions under the approved policy.
2. **One "Access" panel on the staff profile and on a guardian view (E2, E7).** Shows: account state (none / invited / invite expired / active / disabled), last sign-in, school roles with source and grantor, actions *Grant login*, *Resend invite*, *Suspend*, *Revoke at this school*. This single panel answers the brief's 12 operator questions for a person.
3. **Link "User Accounts" and merge it with User Assignments (E7).** One "Users & Access" page: server-paginated, filter by account state and school role, per-school roles visible, lifecycle actions, invite state. Remove the static matrix or render it from the backend defaults.
4. **Server-computed staff summary and `accessStatus` (E3/E7).** KPIs and chips from the server; default directory filter to active employment; employment-status filter; terminated rows visually distinct; "need attention" counts people and links to a filtered list.
5. **Guardian directory, minimal (E6).** A school-level list/search of guardians (name, email, phone, linked students, link status, portal state), backed by the guardian-link rows from E5; navigation both ways between guardian and student.
6. **Honest portal empty states (E5).** Distinguish "you have no parent role at this school", "we couldn't load your children — retry", and "no children are linked to your account — contact the school office".
7. **Gate affordances on real backend rules (E4).** Serve permissions from `/users/me/permissions` (fixing its primary-role-only bug) or align the client matrix and add a contract test; add route guards for `/people/*`, `/settings/access`, `/settings/auth-debug`.
8. **Accessibility, i18n, responsive pass on the IAM screens (E9)** — after the above, so it is not spent on screens that change.

Do **not** start with a visual redesign; each item above is a domain correction surfaced in the UI.
