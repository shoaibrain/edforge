# 1. Platform Core: identity, people and access

**Status:** live in production. The epic (tracker #926, sprints S0–S13) was signed off on 2026-11-20.

**Flags on:**
- `studentLoginExplicit`
- `ownFamilyView`
- `historicalStudentView`
- `guardianAccessLifecycle`
- `versionCheck`

**Flags off:** `inviteOnlyAccounts`. Every other Core flag was deleted from the code; its enforced behaviour is permanent.

**Frontend status:** only 0.F01 (edforge-saas-frontend#520) has shipped. Every other Core capability below has **no screen yet**, or a screen built on the old contract.

**Path abbreviations:**
- `ID` = `server/application/microservices/identity/src`
- `AC` = `server/application/microservices/academics/src`
- `SPEC` = `server/lib/tenant-api-prod.json`
- `ST` = `packages/shared-types/src/schemas`

**Types:** all Core exports ship in `@aibrains/shared-types` **0.105.0** (published 2026-11-20).

---

## A. Accounts and invitations (Users & Access)

**What a TenantAdmin can now do**
- **List users** with server-side filters: search, status, account status, global role, school and school role. Each row carries the user's roles per school.
- **See account status:**
  - `invited`
  - `expired`: the invite lapsed after 7 days
  - `active`: the user has signed in
  - `disabled`
- **Resend or re-issue an invite,** and read the invitation history.
- **Create a user idempotently.** A same-tenant account with the same email is adopted. The invite goes out only after the records exist.
- **Change a global role.** The target's sessions are revoked.
- **Account protections:**
  - The last admin who can sign in cannot be removed.
  - An admin cannot deactivate their own account.
  - Suspend, deactivate and delete revoke sessions.

| Method + path | Who | Request | Response | List shape |
|---|---|---|---|---|
| `GET /users` | TenantAdmin | `limit` (1–100, default 50), `cursor`, `search`, `status`, `accountStatus`, `globalRole`, `schoolId`, `role` | items with `schoolRoles[{schoolId, roles[]}]` and `accountStatus` | `{items, lastEvaluatedKey?, hasMore, partial?}` |
| `POST /users` | TenantAdmin | `email, firstName, lastName, globalRole?, temporaryPassword?, schoolId?, staffRole?, departmentId?`, header `Idempotency-Key` (16–64 characters) | user | — |
| `GET /users/{id}` | self or TenantAdmin | — | user, plus `accountStatus`, `lastInvitedAt`, `staffId` | — |
| `PATCH /users/{id}` | self (name, display name, phone, avatar, address) or TenantAdmin | `status: active\|inactive\|suspended`, … | user | — |
| `DELETE /users/{id}` | TenantAdmin, not self | — | 204. A soft delete: disables the account, ends roles, revokes sessions | — |
| `PATCH /users/{id}/global-role` | TenantAdmin, not self | **`{globalRole}`** | `{userId, previousRole, newRole, sessionsRevoked}` | — |
| `GET /users/{id}/invitations` | TenantAdmin | — | `{items}`; `kind: created\|resent\|reissued`, `sentAt`, `sentBy`, `expiresAt` | `{items}`, unpaged |
| `POST /users/{id}/invitations` | TenantAdmin | `{}` | 201 `{userId, invitation, accountStatus:'invited'}` | — |
| `GET /users/me` | anyone | — | profile; assignments carry `roles[]` | — |
| `POST /users/parent-accounts` | TenantAdmin | `email, firstName, lastName, schoolId, studentId, guardianId?, temporaryPassword?` | account, plus `reused` and `inviteSent` | — |
| `POST /users/student-accounts` | TenantAdmin | `email, firstName, lastName, schoolId, studentId` | account | — |
| `GET /schools/{schoolId}/users/lookup?email=` | TenantAdmin, or an active Principal/VP at the school | `email` | `{userId, accountStatus}`. Here `accountStatus` holds the user **status** values | — |
| `GET /schools/{schoolId}/users` | TenantAdmin, Principal/VP | `role, limit, cursor` | `{schoolId, users[], lastEvaluatedKey?, hasMore}` | the list key is **`users`** |

Sources: `ID/users/users.controller.ts:73–416` and `ID/schools/school-users.controller.ts:41–120`.

**Flag:** `inviteOnlyAccounts` is **off**, so an admin-chosen `temporaryPassword` is still accepted. The plan is to turn it on once the frontend drops its password field. When it is on, sending a password returns 400 `TEMPORARY_PASSWORD_NOT_ALLOWED`. **Build new create forms without a password field.**

**Error codes**

| Code | Status | Meaning |
|---|---|---|
| `EMAIL_IN_USE` | 409 | The email is taken, in this tenant or another. The response does not say which. |
| `INVALID_IDEMPOTENCY_KEY` | 400 | The key is not 16–64 characters. |
| `IDEMPOTENCY_KEY_REUSE_WITH_DIFFERENT_BODY` | 409 | The same key came with a different body. |
| `ACCOUNT_ALREADY_ACTIVE` | 409 | Resend refused: the user has already signed in. |
| `ACCOUNT_DISABLED` | 409 | Resend refused: re-enable the account first. |
| `LAST_TENANT_ADMIN` | 409 | No admin who can sign in would be left. |
| `SELF_DEACTIVATION_FORBIDDEN` | 409 | An admin changed their own account. |
| `PARENT_ROLE_WRITE_FAILED` | 500 | The parent account was made, but its role write failed. |
| `INVALID_EMAIL` | 400 | Lookup: the email is malformed. |
| `USER_NOT_FOUND` | 404 | Lookup: no user has this email. |
| `SCHOOL_USER_LOOKUP_FORBIDDEN` | 403 | Lookup: the caller is not an admin or a school leader. |
| `VERSION_CONFLICT` | 409 | Concurrent edit: reload and retry. |
| (no code) | 409 | A global-role change on self, or to the role the user already has. |
| (no code) | 400 | A global-role change on an inactive or suspended user. |

**Types:** in `ST/identity/user-account.schema.ts`, `user.schema.ts` and `role.schema.ts`:
- `userListQuerySchema`, `userListPageSchema`, `userListItemSchema`, `userSchoolRolesSchema`
- `accountStatusSchema`
- `invitationKindSchema`, `userInvitationSchema`, `userInvitationListSchema`, `sendInvitationSchema`, `sendInvitationResultSchema`
- `changeGlobalRoleSchema`, `changeGlobalRoleResponseSchema`
- `parentAccountResponseSchema`
- `schoolUserLookupResponseSchema`

---

## B. Roles, permissions and RBAC

**What changed**
- A user may hold several roles at one school. Each role carries **grants with a source**: `admin`, `staff`, `guardian`, `student` or `legacy`.
  - Ending one source leaves the others. For example, ending a staff assignment keeps a Parent grant.
- **Permissions:** read them per school from `GET /users/me/permissions`, using `schools[]`. `schoolPermissions` is deprecated and kept for one release.
- **Default permission matrix:** `GET /roles/defaults` gives each role's default permissions, for a Roles & Permissions screen.
- **Delegation:** a Principal may delegate only strictly junior roles, and only while their own role is active. Refusals name a reason.
- **Reading other users' roles** is limited to self, TenantAdmin, or a Principal/VP. A leader sees only the schools they lead.
- Deactivating a role that doesn't exist now returns 404.

| Method + path | Who | Request | Response |
|---|---|---|---|
| `POST /users/{id}/roles` | TenantAdmin; a Principal for junior roles | `schoolId, role, departmentId?, permissionOverrides?` (admin only), `expiresAt?` | assignment, with `role`, `roles[]` and `grants[]` |
| `GET /users/{id}/roles` | self, TenantAdmin; a Principal/VP sees the schools they lead | — | `{userId, globalRole, schoolRoles[]}` |
| `GET /users/{id}/roles/{schoolId}` | same | — | assignment |
| `PATCH /users/{id}/roles/{schoolId}` | TenantAdmin; a Principal (delegation) | `role?, departmentId?, permissionOverrides?, isActive?, expiresAt?` | assignment |
| `POST /users/{id}/roles/{schoolId}/change` | same | `newRole, departmentId?, permissionOverrides?, expiresAt?` | assignment |
| `DELETE /users/{id}/roles/{schoolId}` | same | body `{reason}` (required) | 204; 404 if there is no such role |
| `GET /users/me/permissions` | anyone | — | `{userId, globalRole, isFullAccess, schools[{schoolId, roles[], permissions[]}], schoolPermissions[]}` (the last is deprecated) |
| `GET /roles/defaults` | any signed-in user | — | `{roles[{role, permissions[]}]}` |
| `GET /users/{id}/roles/permissions/catalog`, `POST …/permissions/check` | anyone | `resource, action, schoolId?` | `{permissions}` / `{allowed, reason?}` |
| `POST /roles/backfill-from-staff` | TenantAdmin only | — | `{synced, skipped, errors}` |

Source: `ID/roles/roles.controller.ts:57–227`.

**Error codes**
- `DELEGATION_DENIED` (403). `reason` is one of:
  - `ASSIGNER_NOT_ACTIVE`
  - `SELF_MUTATION`
  - `TARGET_NOT_JUNIOR`
  - `REACTIVATION_ADMIN_ONLY`
  - `OVERRIDES_ADMIN_ONLY`
- `ROLE_READ_FORBIDDEN` (403).
- Plain 403s with no code, e.g. "Only TenantAdmin can assign Principal role".
- `VERSION_CONFLICT` (409).

**Default changes**
- The enrollment export needs `enrollment:export`. A VicePrincipal now has it.
- The owner approved `grades:create` for Teacher and VP on 2026-11-20. It is **not in the code yet**: a Teacher has `grades:view,edit`.

**Types:** in `ST/identity/role.schema.ts`:
- `roleGrantSchema`, `roleGrantSourceSchema`
- `userPermissionsResponseSchema`, `schoolPermissionSetSchema`
- `roleDefaultsResponseSchema`
- `assignRoleSchema`, `updateRoleSchema`, `changeSchoolRoleSchema`, `deactivateRoleSchema`

---

## C. Staff: directory, logins, lifecycle, HR records

**What changed**
- **Directory projection:**
  - Any staff role may read staff.
  - Only self, TenantAdmin, or a Principal/VP at the person's school gets the full record.
  - Everyone else gets `projection: 'directory'`, with no birth date, phone, addresses or employment history.
- **Access status:** every staff record carries `accessStatus`: `none`, `invited`, `active` or `disabled`.
- **Directory figures:** `GET /staff/summary` returns counts by employment status, employment type and access status. It is for TenantAdmin and school leaders.
- **Logins:**
  - Create a staff member with a login. It is idempotent, and both links are set.
  - Or **give a login** to an existing staff member: an existing account with the same email is linked, otherwise a new one is created and invited.
- **Employment lifecycle:** one command, which can preview with a dry run, run now, or be scheduled for a later date.
  - Ending employment ends assignments and staff grants, but keeps Parent grants. The login is disabled only when no other grant remains.
  - Suspend disables the login.
  - Rehire clears the termination.
- **Delete is now archive.** Employment must have ended first, or pass `?terminate=true`.
- **Assignments:**
  - The staff member must be active or on leave, and not archived.
  - Only one active primary assignment is allowed.
  - Hiring at a school creates the assignment.
- **HR records** (leave, credentials, trainings, employment history) are visible only to those who may see the full record.

| Method + path | Who | Request | Response | List shape |
|---|---|---|---|---|
| `GET /staff`, `GET /schools/{schoolId}/staff` | TenantAdmin or any staff role | `schoolId?, role?, employmentStatus?, departmentId?, search?, limit` (1–100, default 20), `cursor` | full record or directory item, with `accessStatus` | `{items, lastEvaluatedKey?, hasMore, total?, partial?}` |
| `GET /staff/{staffId}` | same | — | full or `projection:'directory'` | — |
| `GET /staff/by-email?email=`, `GET /staff/search/{term}` | same | — | projection-aware | wrapped |
| `GET /staff/summary?schoolId=` | TenantAdmin, Principal/VP | `schoolId` | `{schoolId, total, byEmploymentStatus, byEmploymentType, byAccessStatus}` | — |
| `POST /staff`, `POST /schools/{schoolId}/staff` | TenantAdmin | staff body (`userId` is checked) | staff | — |
| `POST /staff/with-user` | TenantAdmin | staff body plus `temporaryPassword?`, `globalRole`, `createUserAccount` | `{staff, userId?, userCreated}` | — |
| `POST /staff/{staffId}/account` | TenantAdmin | `{temporaryPassword?}` | 201 `{staffId, userId, outcome: created\|linked, accessStatus}` | — |
| `PATCH /staff/{staffId}` | TenantAdmin | staff body, **without locked fields** | staff | — |
| `PATCH /staff/{staffId}/employment-status[?dryRun=true]` | TenantAdmin | `{employmentStatus, effectiveDate, reason?, notes?}` | **union**, see below | — |
| `DELETE /staff/{staffId}[?terminate=true]` | TenantAdmin | — | 204 (archived; sets `archivedAt`) | — |
| `GET /staff/{staffId}/employment-history` | full-record readers | — | items with `effects[]`, `executedAt` | wrapped |
| `…/assignments` (POST, PATCH, DELETE with `?endDate=`, GET) | writes: TenantAdmin; reads: any staff role | assignment body | assignment | wrapped |
| `…/leave`, `…/credentials`, `…/trainings` | reads: full-record readers; writes: TenantAdmin | — | unchanged | — |

Source: `ID/staff/staff.controller.ts:80–455`.

**The employment-status response has three shapes:**
- with `?dryRun=true`: `{outcome:'planned', plan}`;
- applied now: the updated staff record, with no `outcome` field;
- dated after today: `{outcome:'scheduled', plan, scheduledId}`.

Branch on whether `outcome` is present.

**Allowed transitions:**
- `active` → `terminated`, `resigned`, `retired`, `suspended` or `on_leave`;
- `on_leave` → `active`, `terminated`, `resigned`, `retired` or `suspended`;
- `suspended` → `active`, `terminated`, `resigned` or `retired`;
- `terminated`, `resigned` or `retired` → `active` (a rehire).

**Error codes**

| Code | Status | UI handling |
|---|---|---|
| `STAFF_FIELD_NOT_EDITABLE` | 400 | `fields[{field, use}]` says which action to use instead. Locked fields: `employmentStatus`, `terminationDate`, `terminationReason`, `status`, `role`, `hireDate`, `email`, `userId`. Sending a locked field unchanged is ignored. |
| `INVALID_EMPLOYMENT_TRANSITION` | 409 | The payload's `allowed[]` lists the valid next statuses. |
| `EMPLOYMENT_STATUS_UNCHANGED` | 409 | |
| `SCHEDULED_TRANSITION_PENDING` | 409 | A future change is already scheduled. |
| `EMPLOYMENT_STATUS_CHANGED` | 409 | Race: reload and retry. |
| `SELF_LIFECYCLE_FORBIDDEN` | 409 | |
| `STAFF_EMPLOYMENT_NOT_ENDED`, `STAFF_ALREADY_ARCHIVED` | 409 | Archive refused. |
| `STAFF_NOT_ACTIVE`, `PRIMARY_ASSIGNMENT_EXISTS`, `ASSIGNMENT_NOT_ACTIVE` | 409 | Assignment refused. |
| `STAFF_ALREADY_HAS_LOGIN`, `USER_LINKED_TO_OTHER_STAFF`, `STAFF_USER_LINK_CONFLICT` | 409 | Give-login refused. |
| `USER_NOT_FOUND`, `USER_ALREADY_LINKED` | 400 | Create with an unknown `userId`, or one already linked. |
| `STAFF_SUMMARY_RESTRICTED`, `STAFF_RECORD_RESTRICTED` | 403 | |
| (no code) | 403 | Parents and Students on any staff read. |

**Types:** in `ST/identity/staff.schema.ts`, `staff-lifecycle.schema.ts` and `staff-access.schema.ts`:
- `staffDirectoryItemSchema`
- `staffLifecyclePlanSchema`, `staffLifecycleResultSchema`, `staffLifecycleOutcomeSchema`, `staffLifecycleQuerySchema`
- `staffAccessStatusSchema`
- `staffSummaryQuerySchema`, `staffSummarySchema`
- `createStaffAccountSchema`, `staffAccountResultSchema`

**Known prod bug: #1527.** `DELETE /staff/{id}/assignments/{id}` (end an assignment) returns **500**. The fix is first after the backend freeze. Until then, show a clear error rather than a silent failure.

---

## D. Students: logins, historical view, scope

**What changed**
- **Registering a student with an email no longer creates a login.**
  - Use the explicit "Create student login" action.
  - `hasLogin` on the student says whether a login exists.
- **Historical view:** a school the student transferred away from sees only a historical record, with the student's identity and their enrollments at that school.
- **Teacher lists** have no medical, disability, accommodations, special-programs or notes fields.
- **Student writes** are bound to the student's own school.
- **Scope:** reads of a student's grades, attendance and enrollment follow the caller's scope. A Teacher outside the section gets 404.
- **Restricted co-guardians:** portal readers don't see that guardian's contact details.

| Method + path | Who | Request | Response |
|---|---|---|---|
| `POST /academics/students/{studentId}/account?schoolId=` | `students:edit` | `{email?}`; falls back to the student's email | `{studentId, loginStatus: invited\|linked}` |
| `GET /academics/students/{id}?schoolId=` | `students:view` + scope | — | the student, **or** a historical record: `historical: true`, `historicalSchoolId`, `enrollmentsAtSchool[]` |
| `GET /academics/students?schoolId=&limit=&cursor=&linked=&total=` | `students:view` + scope | — | `{items, lastEvaluatedKey?, hasMore, total?, partial?}`; items carry `hasLogin` and each guardian's `linkStatus` |
| `POST`, `PATCH`, `DELETE /academics/students[/{id}]` | `students:create`, `:edit`, `:delete` | — | — |

Source: `AC/students/students.controller.ts:111–911`.

**Error codes**

| Code | Status | Meaning |
|---|---|---|
| `STUDENT_LOGIN_EXISTS` | 409 | The student already has a login. |
| `STUDENT_EMAIL_REQUIRED` | 400 | No email was given, and the student has none on file. |
| `STUDENT_ACCOUNT_CONFLICT` | 409 | The email belongs to another account. |
| `SCHOOL_MISMATCH` | 400 | The body's `schoolId` is not the authorised school. |
| `STUDENT_OTHER_SCHOOL` | 403 | The student belongs to another school. |
| `STUDENT_CHANGED`, `VERSION_CONFLICT` | 409 | Reload and retry. |
| `SCOPE_UNAVAILABLE` | 503 | |
| `ACADEMIC_AGGREGATES_STAFF_ONLY` | 403 | Dashboard aggregates are for staff only. |

**Types:**
- `createStudentLoginSchema`, `studentLoginResultSchema`
- `historicalStudentSchema`, `historicalEnrollmentSchema`
- `studentResponseSchema.hasLogin`
- `studentListItemLimitedSchema`, `STUDENT_SENSITIVE_LIST_FIELDS`

---

## E. Guardians and contacts

**What changed**
- **`linkStatus`:** every guardian carries a server-set `linkStatus` (`linked`, `invited`, `missing` or `failed`), plus `linkFailureCode` when it failed.
  - `hasPortalAccess` is derived from it: true only when an account is linked. No user id is ever returned.
  - A `hasPortalAccess` sent by the client is intent only.
- **New guardian:** send `hasPortalAccess: true` on a new guardian in POST or PATCH to queue portal provisioning.
- **Existing guardian:** a stored guardian keeps its own intent on PATCH. Use **repair-link** instead.
- **Repair link / resend:**
  - It links the guardian to an existing account with the same email, replaces a stale link, or queues provisioning.
  - It can return `linkStatus: 'missing'` while provisioning is queued. **Re-fetch the student afterwards.**
- **Guardian directory** per school:
  - Search by name, email, phone or child; filter by link status.
  - Leaders and office roles see full contact details; others see them masked.
  - Teachers see only the guardians of students in their sections.
- **Restricted contact:** `contactRestricted` hides that guardian's contact details from other guardians and from portal views.
- **Portal access over the student's life:**
  - A **transfer** moves the guardians' and the student's portal access to the new school.
  - **Withdraw or graduate:** access stays read-only for **90 days**, then ends.

| Method + path | Who | Response | List shape |
|---|---|---|---|
| `POST /academics/students/{studentId}/guardians/{guardianId}/repair-link?schoolId=` | `students:edit`; reaching an existing account needs TenantAdmin or Principal/VP | `{guardianId, linkStatus, linkFailureCode?, reused?}` | — |
| `POST /academics/students/{studentId}/link-guardian?schoolId=` | `students:edit`; body `{userId, guardianId?, guardianEmail}` | `{linked: true}` | — |
| `GET /academics/schools/{schoolId}/guardians` | `students:view`; Parent and Student refused. Query: `search?, linkStatus?, limit` (≤100), `cursor` | items: `{key, firstName, lastName, email?, phone?, contactMasked, contactRestricted?, linkStatus, students[…]}` | `{items, lastEvaluatedKey?, hasMore, total}` |

**Error codes**
- `GUARDIAN_NOT_FOUND` (404)
- `REPAIR_LINK_FORBIDDEN` (403)
- `UNKNOWN_USER` (400)
- `STUDENT_OTHER_SCHOOL` (403)
- `GUARDIAN_DIRECTORY_STAFF_ONLY` (403)
- `SCOPE_UNAVAILABLE` (503)

**`linkFailureCode` values.** These are data on the guardian, not HTTP errors:
- `NO_EMAIL`
- `ACCOUNT_DISABLED`
- `JOB_TENANT_MISMATCH`
- `JOB_CONTEXT_REFUSED`
- `JOB_ACTOR_REVOKED`
- an identity code, e.g. `EMAIL_IN_USE`
- `HTTP_<status>`

**Types:**
- `guardianLinkStatusSchema`, `guardianResponseSchema`, `guardianLinkResultSchema`, `guardianListItemSchema`
- `guardianDirectoryQuerySchema`, `guardianDirectoryItemSchema`, `guardianDirectoryPageSchema`
- `guardianSchema.contactRestricted`

---

## F. Families and own-family view

**Who can read families**
- **Family list, search, get and members:** school staff leaders (Principal, VP, Staff, Accountant). TenantAdmin bypasses the check.
- **A student's family:** also readable by a Teacher, Counselor or Nurse who has the student in scope.
- **A Parent** may read the family of their own linked child (`ownFamilyView` is on). The siblings listed are only the parent's own linked children.
- **A Student is refused.**

Every family route also requires `FAMILY_GROUPS_ENABLED`.

| Method + path | Who | Response |
|---|---|---|
| `GET /academics/students/{studentId}/family?schoolId=` | as above, including a Parent for their own child | `{family \| null, siblings[]}`; 200 with `null` when there is no family |
| `GET /academics/schools/{schoolId}/families`, `/search`, `/{familyId}`, `/{familyId}/members` | staff leaders | unchanged |
| Family writes | `students:edit` | unchanged |

**Error codes:** `FAMILIES_STAFF_ONLY` (403), `FAMILY_SEARCH_STAFF_ONLY` (403), `SCOPE_UNAVAILABLE` (503).

---

## G. Sessions, sign-in and security

**What changed**
- **One session row per sign-in.** A reload or token refresh updates the row instead of adding one.
- **Revocation** is enforced in identity, academics and finance, within about 30 seconds.
- **Users can manage their own sessions** and read their login history.
- **MFA and change-password** happen in the client, through Amplify.

**After sign-in, register a session** with `POST /users/{me}/security/sessions`. A token with no session row can't be revoked, so revocation would silently miss it. The shell already does this in `apps/shell/src/hooks/useSessionLifecycle.ts`; keep that.

| Method + path | Who | Response | List shape |
|---|---|---|---|
| `POST /users/{userId}/security/sessions` | **self only**; upserts by token `origin_jti` | session; 403 "Session has been revoked" when it is revoked | — |
| `GET /users/{userId}/security/sessions` | self or TenantAdmin | `{sessions[], total, currentSessionId?}` | `{sessions, total}` |
| `PATCH`, `DELETE /users/{userId}/security/sessions/{sessionId}`; `POST …/revoke-all?exceptCurrent=` | self or TenantAdmin | `{success, sessionId \| revokedCount, message}` | — |
| `GET /users/{userId}/security/login-history?limit=&cursor=` | self or TenantAdmin | `{entries[], total, hasMore, nextCursor?}` | the cursor field is **`nextCursor`** |
| `GET /users/{userId}/security` | self or TenantAdmin | security overview | — |
| `GET /sessions`, `GET`, `DELETE /sessions/{id}`, `POST /sessions/revoke-all` | self; TenantAdmin for any session | `{sessions, total}` / 204 / `{revokedCount}` | wrapped |
| `GET /sessions/user/{userId}`, `POST /sessions/user/{userId}/revoke-all` | self or TenantAdmin; revoke-all is TenantAdmin only | `{sessions, total}` / `{revokedCount}` | wrapped |

**Removed:** `POST /auth/login`, `/users/{id}/security/change-password` and `/users/{id}/security/mfa/*`.

The frontend still calls change-password and MFA setup in `apps/shell/src/services/users.service.ts:511–607`. **Move those to Amplify.**

**Errors:** a revoked session gets 401 "Session has been revoked", with no `code`. Sign the user out on it.

**Tokens:**
- ID tokens still last 60 minutes.
- TOTP MFA is optional for every user.
- OAuth is code + PKCE only; the implicit grant is removed.

---

## H. Audit and access timeline

| Method + path | Who | Request | Response |
|---|---|---|---|
| `GET /audit/people` | TenantAdmin; a Principal **must pass `schoolId`** | `userId?, staffId?, studentId?, schoolId?, from?, to?, limit` (≤100), `cursor` | `{items, lastEvaluatedKey?, hasMore}` |
| `GET /users/{id}/timeline` | TenantAdmin | `limit` (≤100, default 25), `cursor` | `{items, lastEvaluatedKey?, hasMore, incomplete?[]}`; each item's `kind` is `audit \| invitation \| sign_in \| sessions_revoked` |

A timeline page can hold fewer than `limit` items while `hasMore` is true, so keep following the cursor.

**Errors:** `PEOPLE_AUDIT_FORBIDDEN` (403), `INVALID_CURSOR` (400).

**Types:**
- `peopleAuditEventSchema`, `peopleAuditQuerySchema`, `peopleAuditListResponseSchema`
- `userTimelineEntrySchema`, `userTimelinePageSchema`

---

## I. Count definitions (S12)

There is no route change. These definitions apply on the dashboard overview and on `GET /academics/schools/:schoolId/years/:yearId/enrollments/summary`:
- **Enrolled:** the year's enrollment records in `enrolled` or `active` status, counted over every page.
- **Active sections:** year-scoped sections that have a course and are active.

The full definitions are in `docs/operations/core-student-counts.md`.

---

## Core changes that break old frontend assumptions

1. `PATCH /users/{id}/global-role` takes `{globalRole}`, not `{newRole}`, and it revokes the target's sessions.
2. Employment status is changed with `PATCH /staff/{id}/employment-status`. POST does not exist; the frontend still calls POST (`apps/people/…/staff.service.ts:213`). The response is a union, and an invalid transition returns 409.
3. `PATCH /staff/{id}` returns 400 `STAFF_FIELD_NOT_EDITABLE` when a locked field changes.
4. `DELETE /staff/{id}` archives the record, and returns 409 unless employment has ended or `?terminate=true` is passed.
5. Staff reads can return the directory projection. HR records return 403 `STAFF_RECORD_RESTRICTED`. Parents and Students get 403 on any staff read.
6. `GET /users` is TenantAdmin-only and wrapped.
7. Reading another user's roles returns 403 `ROLE_READ_FORBIDDEN` for a non-leader.
8. A role write by a non-admin can fail with `DELEGATION_DENIED` and a `reason`.
9. Family routes are for staff only, plus the parent's own child.
10. A parent or student scope that can't be read returns 503 `SCOPE_UNAVAILABLE`. **Don't render it as "no children".**
11. `hasPortalAccess` is derived: use `linkStatus`, and grant access to an existing guardian with repair-link.
12. Creating a student with an email creates no login. Use the account action, and read `hasLogin`.
13. A former school gets the historical student record, without guardians, health or notes.
14. Concurrent edits of users, roles, staff or students return 409 `VERSION_CONFLICT`.
15. A revoked session gets 401 from academics and finance too, not only identity.
16. Removed: `POST /auth/login`, the server change-password and MFA routes, and `/internal/*` on the public API.
17. Use `/users/me/permissions` `schools[]`; `schoolPermissions` is deprecated.

## Open gaps (backend)

- **Temporary passwords:** admin-chosen temporary passwords are still accepted, because `inviteOnlyAccounts` is off. It waits on the frontend dropping the password field.
- **Tokens and MFA:** 15-minute tokens and required TenantAdmin MFA are deferred.
- **Last TenantAdmin:** terminating the last TenantAdmin through the lifecycle leaves their login enabled. The owner decides (#1160).
- **Unregistered sessions:** a token with no session row can't be revoked (see G).
- **Students' own family:** the runbook says a student may see their own family. The code refuses (`AC/families/families-staff-only.guard.ts`).
- **Timeline:** there is no Principal-scoped timeline; it is TenantAdmin only.
- **Guardian as an Ed-Fi Contact:** ADR in `docs/decisions/`, epic #1477. `guardians[]` will become a projection.
- **Spec-only routes:** `PUT /users/{id}` and `PUT /users/{id}/preferences` are in the API spec, but no controller handles them. Use PATCH.
