# C — Guardians, Families, Parent & Student Portals: audit and root-cause analysis

Audit type: read-only code audit. No files were modified, no git commands changed state, and no deployed system was called.
Repos: backend `/home/user/edforge` (academics + identity NestJS services, CDK); frontend `/home/user/edforge-saas-frontend` (shell + academics + people MFEs).
Every file:line below was checked with `grep -n` / `sed -n` against the working tree. Where I give an estimate instead of a fact, I say so.

Legend: **Classification** = Confirmed defect / Risk / Missing capability / Working-as-designed / Policy decision needed / Unverified. **Severity** = Critical / High / Medium / Low. **Confidence** = High / Medium / Low.

---

## 0. Executive summary

* **Guardians are not entities.** Each guardian is an object embedded in a `guardians[]` array on each student row (`Student.guardians: Guardian[]`, `server/application/microservices/academics/src/common/entities/student.entity.ts:71`, shape at `:186-202`). A parent with three children exists as three unrelated copies with three different `guardianId`s. No Guardian/Person table, no guardian GSI, no dedupe across students, and no guardian directory or search.
* **The parent portal links a parent to a child only through `guardians[i].userId === JWT sub`.** It reads only the **first DynamoDB page** of the school's students (`data-scope.service.ts:317-356`). It has no email fallback, does not filter on status, and swallows every error into an empty list.
* **The "Portal Access" badge on the Family tab does not show the link.** It renders `guardian.hasPortalAccess` (`FamilyTab.tsx:91-96`). The create path persists that flag straight from the client payload (`students.service.ts:222-228`), *before* any account exists. The real link (`guardian.userId`) is stripped from every API response (`student.mapper.ts:326-344`), so no operator can see whether a guardian is actually linked.
* **The create-time provisioning of parent accounts is fire-and-forget** (`students.service.ts:308-317`, not awaited). It runs in a Lambda runtime (`academics/src/lambda.ts:47-50`) that freezes after the response. A partial run leaves a Cognito account plus a `Parent` role with no `guardian.userId`. That is the exact state reported.
* **Ranked root cause for the reported discrepancy:** the guardian's `userId` is missing or does not match the parent's Cognito `sub` (rank 1, high likelihood). The strongest discriminator: the *same* student record resolves for the student's own login (portalUserId, or the email fallback that is on in production). Both lookups scan the same GSI1 page, so page truncation and school mismatch are largely ruled out for this case. The "Pending" status is a red herring for the children query: no status filter exists on that path.
* **Privacy:** every `/academics/schools/:schoolId/families*` route and `GET /academics/students/:id/family` has **no row-level scope**. Families are enabled in production (`service-info.txt:178`). Any Parent, Student or Teacher at a school can enumerate all family groups (primary-contact name, phone and email), their member student IDs and names, and any student's siblings with grade and status. `GET /academics/students/:id/sections` and `/timeline` are also unscoped.

---

## A. Data model

### A1. How guardians are stored — embedded, duplicated per student

`student.entity.ts` (academics table `edforge-academics`, PK `tenantId` (bare UUID), SK `entityKey`):

```ts
// student.entity.ts:70-71
  // Guardian/Parent info
  guardians: Guardian[];
...
// student.entity.ts:108-109
  // Portal access
  portalUserId?: string;  // Link to student portal user in Identity service
...
// student.entity.ts:186-202
export interface Guardian {
  guardianId: string;
  relationship: 'mother' | 'father' | 'guardian' | 'grandparent' | 'other';
  firstName: string;  lastName: string;
  email?: string;  phone?: string;  phoneType?: 'mobile' | 'home' | 'work';
  alternatePhone?: string;
  isPrimary: boolean;
  hasPortalAccess: boolean;
  canPickup: boolean;
  userId?: string;  // Link to parent portal user
  employer?: string;  occupation?: string;  address?: Address;
}
```

Keys on the student row: `entityKey = STUDENT#{studentId}` (`base.entity.ts:111-114`). GSI1 is `gsi1pk = TENANT#{tid}#SCHOOL#{schoolId}` (`base.entity.ts:370-373`) with `gsi1sk = STUDENT#{LASTNAME}#{FIRSTNAME}` (`student.entity.ts:245-246`). GSI1 projection is `ALL` (`server/lib/tenant-template/ecs-dynamodb.ts:52-55`). GSI7 is the sparse EMIS index. **No GSI indexes guardian email, phone or userId.**

The wire contract (`packages/shared-types/src/schemas/academics/student.schema.ts:126-141`) matches the entity minus `userId`. `hasPortalAccess` is `z.boolean().default(false)`.

Field coverage:

| Field asked about | Present? | Where |
|---|---|---|
| relationship type | Yes (5-value enum) | `student.entity.ts:188` |
| isPrimary | Yes | `:195` |
| legal guardian | Only as `relationship: 'guardian'`. No separate flag (a mother who is also legal guardian can't be marked) | `:188` |
| emergency contact | Separate `emergencyContacts[]` array (name/relationship/phone/priority), **not linked** to guardians | `:80-81, 207-214` |
| pickup authorized | `canPickup` (defaults true) | `:197`, mapper `student.mapper.ts` `canPickup: dto.canPickup ?? true` |
| financially responsible | **Absent** (finance uses Family groups' `primaryContact` snapshot instead) | — |
| lives-with | **Absent** | — |
| custody / no-contact restriction | **Absent** | — |
| portal access flag | `hasPortalAccess` (see A4: it is intent, not truth) | `:196` |
| email / phone | Yes (optional) | `:191-194` |
| linked userId / cognito sub | `userId` (server-owned; never returned by the API) | `:198` |
| effective dates (start/end of guardianship) | **Absent** | — |

*Missing capability (Medium, High confidence):* no guardian entity, so no cross-student identity for a guardian, no custody/restriction model, no financial-responsibility or lives-with flags, no effective dating.

### A2. linkGuardian / guardianMerge — what they actually are

Neither is guardian dedupe.

**`linkGuardianToUser`** (`students.service.ts:1921-1981`; route `POST /academics/students/:id/link-guardian`, `students.controller.ts:625-645`, `students:edit`). It writes `userId` and `hasPortalAccess: true` onto **one guardian on one student**. Matching:

```ts
// students.service.ts:1943-1950
    if (guardianId) {
      targetIdx = guardians.findIndex(g => g.guardianId === guardianId);
    }
    if (targetIdx === -1) {
      targetIdx = guardians.findIndex(
        g => g.email?.toLowerCase() === guardianEmail.toLowerCase(),
      );
    }
```

On no match it now throws 404 (`:1952-1958`, fix #521). Before #521 it silently returned and the controller replied `{linked:true}` (`students.service.linkGuardian.spec.ts:1-15`). That left orphan parent accounts, and those historic rows were never repaired. The write is a read-modify-write of the whole array with **no version condition and no version bump** (`:1966-1975`).

**"guardianMerge"** (`students.service.guardianMerge.spec.ts`, implementation `students.service.ts:676-698`) is the #503 fix to `updateStudent`. A PATCH carrying `guardians` replaces the whole array, so `userId` (not in the Zod schema) and `hasPortalAccess` (Zod default false) used to be wiped on every Add/Edit Guardian. The fix carries both forward from the stored row, but only for guardians whose `guardianId` matches. The spec header states the failure mode:

> "The failure is silent and self-sealing: `resolveParentScope` matches on `guardians.some(g => g.userId === userId)`, so a wiped `userId` empties the parent's scope with no error — while `hasPortalAccess` staying true keeps the badge green…" (`students.service.guardianMerge.spec.ts:18-21`)

Rows wiped before #503 shipped are **not backfilled**. No migration or repair script references it.

**Existing-guardian detection:** only in Identity, and only by **lowercased email**: `findUserByEmail` → GSI1 `EMAIL#{email}` / `TENANT#{tid}` (`identity/src/users/users.service.ts:1310-1322`; `createUser` lowercases at `:108`). Phone is never used. Academics has no step that detects the same guardian on a sibling. Registering a second child re-keys the guardian with a new `guardianId`. `check-duplicate` matches student name+DOB only (`students.controller.ts:165-185`); search matches student names/number only (`student-search.ts:13-24`).

### A3. Family groups (families module)

* **What:** an operator-curated group of students **within one school**, used mainly for billing (finance sibling discounts). It is "Distinct from guardians" (`FamilyTab.tsx` comment on `FamilyGroupPanel`).
* **Rows:** Family `FAMILY#{familyId}`, with GSI1 `TENANT#..#SCHOOL#..` / `FAMILY#{NAME}`. Member `FAMILY_MEMBER#{familyId}#{studentId}`, with GSI2 `{studentId}` / `FAMILY#{familyId}` (`family.entity.ts:12-23, 40-70`). `primaryContact` is a `{name, phone?, email?}` snapshot, "NOT a foreign key" (`family.entity.ts:47`; schema `family.schema.ts:31-35`). It has no link to any guardian or user.
* **Invariants:** one live family per student (`families.service.ts:341-350`), and same school only (`:335-339`).
* **Creation:** `POST /academics/schools/:schoolId/families`, then `POST …/:familyId/members` (`students:edit`). The UI path is `FamilyGroupPanel` inside Student → Family tab. There is no standalone families page.
* **Feature-flagged:** yes. `FamilyGroupsFlagGuard` 404s all routes only when `FAMILY_GROUPS_ENABLED === 'false'` (`family-groups-flag.guard.ts:17-23`). Unset means enabled. Deployed value: `"FAMILY_GROUPS_ENABLED": "true"` (`server/service-info.txt:178`).

### A4. Siblings

Three disconnected notions exist, and none is derived automatically:

1. **Explicit**: family group membership. `GET /academics/students/:id/family` returns `{family, siblings[]}` with sibling name, grade and status (`families.service.ts:420-468`). Only students an operator added to the same family appear.
2. **Implicit, for the parent only**: the parent portal lists every student at the *active school* whose embedded guardian carries the parent's `userId` (`data-scope.service.ts:338-344`). This works per school. It needs a separate Grant per child, because each child's guardian copy must be linked individually (`useGrantPortalAccess` links one student, `useStudents.ts:493-531`).
3. **No derivation** from shared guardian email/phone exists anywhere.

*Missing capability (Medium):* no automatic sibling detection; guardian ↔ family group are unrelated models.

### A5. Granting parent portal access — the three paths

| # | Path | Code | Outcome |
|---|---|---|---|
| P1 | Registration wizard with "Portal access" ticked → `POST /academics/students` | `GuardianForm.tsx:177`; `students.service.ts:222-228` stores `hasPortalAccess` from payload; `:308-317` fires `provisionPortalAccounts` **without await** | Badge is true immediately. Account creation and link happen later, detached from the request |
| P2 | Family tab → **Grant Portal Access** button (shown to anyone with `students:edit`, for any guardian with an email, *not* gated on the badge) | `FamilyTab.tsx:184-200`; `$studentId.tsx:284-299`; `useStudents.ts:493-531` → `POST /users/parent-accounts` then `POST /academics/students/:id/link-guardian` | Two non-transactional steps driven by the browser |
| P3 | Settings → Users (`POST /users`) + manual school role `Parent` | identity `users.controller.ts` / roles | Creates an account and role with **no** guardian link at all |

Identity side of P1/P2 (`identity/src/users/users.service.ts:1164-1235`): `createUser` (Cognito `AdminCreateUser`, `Username = email`). `userId = sub` (`:150`), or `uuid()` if Cognito omits it. On conflict it looks up the existing user by email (`:1184-1196`). Then `assignSchoolRole(userId, schoolId, 'Parent')`, and errors there are only logged (`:1203-1215`). Then it publishes a generic `UserCreated` "so Academics service can link guardian.userId" (`:1217`). **No consumer exists**: a grep for `UserCreated|ParentAccountCreated` in academics finds no handler. The comment is stale. The endpoint is **TenantAdmin-only** (`users.controller.ts:81-91`).

The linkage itself is a **stored `userId` on each embedded guardian**. There are no role-assignment `studentIds`, and the parent path does no email match at query time. The Parent `RoleAssignment` (`USER#{sub}#ROLE#{schoolId}`, `identity/src/common/entities/base.entity.ts:142-143`) carries only the role.

**What the "Portal Access" indicator represents:** the badge is `guardian.hasPortalAccess` (`FamilyTab.tsx:91-96`). On the create path (P1) that flag is client intent persisted *before* provisioning. On the update path it is server-owned (`students.service.ts:695`), except for a *new* guardian, where it is taken from the payload. `linkGuardianToUser` sets it true. Nothing ever sets it false when the account is deleted or the link is lost. The button is an action, always shown when the operator has `students:edit` and the guardian has an email. It is therefore not evidence of anything. `userId` is never sent to the UI (`student.mapper.ts:326-344`, `:348-358`).

**Findings**

* **F-A5.1 Confirmed defect (High, High confidence). The create path persists `hasPortalAccess:true` from the client and provisions out of band.** `students.service.ts:223-228` (`hasPortalAccess: g.hasPortalAccess ?? false`) and `:308-317` (`this.provisionPortalAccounts(...).catch(...)`, not awaited). Any failure leaves a green badge with no account or no link: identity 403 for a non-TenantAdmin creator, `createParentAccount` returning `null` on 409 (`identity-client.service.ts:1047-1050`, which skips the link at `students.service.ts:2028-2036`), a link error, or a Lambda freeze. Failures are only logged (`:2041-2045`). This contradicts the #503 principle that the flag is server-owned (`guardianMerge.spec.ts:175-191`).
* **F-A5.2 Confirmed defect (High, Medium-High confidence). Fire-and-forget work under the Lambda runtime.** The academics service runs as `serverless-express` in Lambda (`academics/src/lambda.ts:47-50`). The repo's own runtime note says "The environment is frozen between invocations" (`libs/common-utils/src/runtime.ts:6-8`). The team already moved the IEMIS import's post-response work to SQS for this reason (`academics-jobs-dispatcher.service.ts:8-12`). Portal provisioning was not moved. After `createStudent` returns, the in-flight identity call and the follow-up `linkGuardianToUser` can be suspended, resumed on a later invocation, or lost when the environment is recycled. The partial outcome "account + Parent role created, link never written" is reachable.
* **F-A5.3 Confirmed defect (Medium, High confidence). Authorization mismatch.** The Grant button and student create are gated on `students:edit` / `students:create` (Principal has `students:*`, VicePrincipal `students:view,edit`; `role-assignment.entity.ts:156-195`). `POST /users/parent-accounts` requires global `TenantAdmin` (`users.controller.ts:82-83`). A Principal's grant fails with 403. A Principal's student create silently provisions nothing while the badge shows true.
* **F-A5.4 Confirmed defect (Medium-High, High confidence). Granting can demote staff.** There is one role per user per school (`USER#{uid}#ROLE#{schoolId}`). `assignSchoolRole` *overwrites* an active different role (`identity/src/roles/role-sync.service.ts:159-185`). Granting parent access to a guardian who is a Teacher at the same school turns them into `Parent` (with `previousRole: Teacher`). A shared family email used for both guardian and student makes the account `Student`: guardians are provisioned first, then `createStudentAccount` reassigns (`students.service.ts:2004-2090`, `users.service.ts:1241-1300`).
* **F-A5.5 Risk (Medium). The two-step grant has no compensation.** If step 2 (`link-guardian`) fails, the Cognito account and Parent role remain (`useStudents.ts:503-515`). The parent can sign in and sees "No Children Found".
* **F-A5.6 Risk (Low-Medium). The Cognito pool is shared and the username is the email** (`users.service.ts:134-137`). A guardian whose email already exists in *another* tenant cannot be provisioned: `UsernameExistsException` → `findUserByEmail` in this tenant returns null → 409 (`:1188-1194`) → academics returns null and skips the link. Cross-tenant parents are unsupported.
* **F-A5.7 Confirmed defect (Low). Stale contract comment:** "Publish event so Academics service can link guardian.userId" (`users.service.ts:1217`). There is no consumer.

### A6. Lifecycle

* **Transfer** (`enrollment.service.ts:1001-1013`): moves `primarySchoolId` and `gsi1pk` to the new school and leaves guardians untouched. **No identity consumer** of `StudentTransferred` exists (only finance webhooks and analytics reference it). The parent's `Parent` role stays at the old school. At the old school the scope finds nothing (`[]`). At the new school `getUserRole` → 404 → 403. *Confirmed defect (Medium, High confidence).* Family membership also stays at the old school's family (the view returns `family:null` at the new school, `families.service.ts:540-548`). The single-family invariant then blocks adding the student to a new-school family until an operator removes them.
* **First enrollment at a different school** (`enrollment.service.ts:226-231`): same school move, same orphaned Parent role.
* **Withdraw / graduate / soft delete** (`deleteStudent` sets `status:'inactive'`, `students.service.ts:915-924`): guardian links remain. The parent list applies **no status filter**, so parents keep seeing withdrawn, graduated or inactive children, and the Student role stays active. *Policy decision needed.*
* **Removing a guardian** = PATCH without them (the array is replaced). The identity account and Parent role are **not revoked**: the user can still sign in and still holds `students:view` at the school, which matters for the unscoped routes in section D. *Risk (Medium).*
* **Restrictions / custody / effective dates:** none (A1).

---

## B. Parent portal and student portal

### B6. Backend trace — "my children"

There is no dedicated "my children" route. The parent portal calls the general list endpoint.

1. **Route:** `GET /academics/students?schoolId=…&limit=50` (`students.controller.ts:100-133`), guarded by `JwtAuthGuard` + `PermissionGuard` with `students:view`.
2. **Identity of the caller:** `TenantContext.userId = payload.sub` (`libs/auth/src/jwt.strategy.ts:141`), copied to `RequestContext.userId` (`students.controller.ts:707-716`).
3. **PermissionGuard** (`common/guards/permission.guard.ts:83-105`) requires `schoolId` (400 if missing, non-admin). It calls identity `checkPermission` for that school, cached 5 min (`:41, 110-125`). Parent holds `students:view` (`role-assignment.entity.ts:249-264`).
4. **Scope:** `listStudents` → `resolveScope(userId, schoolId)` (`students.service.ts:407-409`). Without `linked=true` (the portal never sends it) the steps are: TenantAdmin bypass; else role lookup `GET /users/{sub}/roles/{schoolId}` (`identity-client.service.ts:735-806`, cached 3 min including negative results, `:218, 769-772`); role `Parent` → `resolveParentScope`.
5. **`resolveParentScope`** (`data-scope.service.ts:317-356`):

```ts
      const studentsResult = await this.dynamoDBClient.queryGSI<Student>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
        'STUDENT#', 'begins_with', 'entityType = :entityType',
        { ':entityType': 'STUDENT' }, undefined, 1000,
      );                                   // ← single page, no ExclusiveStartKey loop
      for (const student of studentsResult.items) {
        if (student.guardians?.some(g => g.userId === userId)) {
          studentIds.push(student.studentId);
        }
      }
    ...
    } catch (error: any) {
      this.logger.error(`Parent scope resolution failed for ${userId}: ${error.message}`);
      return { type: 'student', schoolId, studentIds: [], role: 'Parent' };   // ← errors become []
    }
```

`queryGSI` issues exactly one `QueryCommand` (`dynamodb-client.service.ts:252-318`). DynamoDB applies `Limit` (1000) and the 1 MB page cap **before** the filter. Result: only the first ≤1000 students, or ≤1 MB of them, in `LASTNAME#FIRSTNAME` order are examined. Compare `resolveLinkedScope` (`:193-231`), which paginates with a `do … while (startKey)` loop. Finance uses that version (`finance/src/common/services/identity-client.service.ts:872-894`, `linked: 'true'`).

6. **Result:** an empty `studentIds` makes `listStudents` return `{items:[]}` early (`students.service.ts:425-428`). Otherwise each linked student is fetched by `GetItem` (`:431-449`). The response is a 200 with an empty collection, never an error.
7. **Filters that apply:** school (only the `schoolId` partition is searched) and `guardians[].userId === sub`. **Not applied:** status (`pending`/`Pending`/`inactive`/`withdrawn` all pass), `isActive` (students have no such field; soft delete is `status:'inactive'`), and email of any case. Parents get **no email fallback**. Students do (`:394-406`).
8. **Caching:** a scope cache of 5 min per `userId:schoolId` (`data-scope.service.ts:62, 103-109`). An empty scope is cached too. `invalidateScope` and `invalidateRoleCache` have **no callers** (grep). `linkGuardianToUser` does not invalidate.

* **F-B6.1 Confirmed defect (High, High confidence).** `resolveParentScope` and `resolveStudentScope` (`:375-385`) read one page. In schools beyond roughly 1 MB of student items, children whose surname sorts late silently disappear from the portal. Estimate: about 250–650 students at an unmeasured 1.5–4 KB per student row with guardians and addresses; the hard cap is 1000. Finance (paginated) still sees them, so fees and portal disagree.
* **F-B6.2 Confirmed defect (Medium, High confidence).** Scope-resolution errors (DynamoDB throttling, credential-vending failure) are converted to an empty scope (`:351-355`). The parent sees "No Children Found" instead of a retryable error.
* **F-B6.3 Risk (Low-Medium).** Stale empty scope for up to 5 min per warm Lambda, plus 10 min of react-query cache client-side (`useParentChildren.ts:44`), after a repair.
* **F-B6.4 Working-as-designed / Policy.** One school at a time. A parent with children in two schools must switch schools.

### B7. Frontend trace

**Route → component:** `/parent-portal` → `parentPortalRoute` → `ParentPortalLayout` (`apps/shell/src/router.tsx:815-819`), with children at `:821-853`.

`ParentPortalLayout.tsx:39` → `useParentChildren()`:

```ts
// apps/shell/src/hooks/useParentChildren.ts:32-45
  const isParent = !!activeSchoolId && user?.assignments?.[activeSchoolId] === 'Parent'
  const { data, isLoading, error } = useQuery({
    queryKey: ['parent-children', activeSchoolId],
    queryFn: async () => {
      const response = await apiGet<StudentsResponse>('/academics/students', {
        schoolId: activeSchoolId, limit: 50,
      })
      return response.items ?? []
    },
    enabled: !!activeSchoolId && isParent,
    staleTime: 10 * 60 * 1000,
```

Empty state (`ParentPortalLayout.tsx:65-84`): `if (error || children.length === 0)` renders **"No Children Found"**.

* The request sends `schoolId = activeSchoolId` (persisted shell state) and `limit=50`. No status, no `linked=true`, no guardian parameter.
* **F-B7.1 Confirmed defect (Medium, High confidence). Three different conditions produce the same screen:** (a) the role at the active school is not `Parent`, so the query is disabled and **no request is sent**; (b) any API error such as a 403; (c) a genuine `[]`. Neither support nor the user can tell which one happened.
* **F-B7.2 Confirmed defect (Low).** `ChildProfile` expects `gradeLevel`, `enrollmentStatus` and `email` (`useParentChildren.ts:14-23`). The list DTO returns `currentGradeLevel`, `status` and `contactInfo.email` (`student.mapper.ts:54-64`). The child-selector grade label (`ParentPortalLayout.tsx:131-135`) never renders.
* After resolution, the portal pages are keyed on enrollments and sections. A `pending` (never enrolled) child would show empty grades, schedule and attendance even once linked.

**Student portal:** `/student-portal` → `StudentPortalLayout` (`router.tsx:780-811`) → `useStudentIdentity()`. That hook makes the same list call with `limit: 1` when `assignments[activeSchoolId] === 'Student'` (`useStudentIdentity.ts:32-43`). On the backend: `portalUserId === sub`, else a verified-email match when `SCOPE_EMAIL_FALLBACK` is on, which it is in production (`service-info.txt:181`; `data-scope.service.ts:394-406`). Pages: home, grades, attendance, schedule. **No guardian, family or sibling UI exists in the student portal**, and no hook calls `/students/:id/family`. "Student sees no family/sibling info" is therefore **working as built**. Whether students *should* see it is a policy decision. Note the hook's header comment says the backend matches "the authenticated user's email", which is only the fallback.

### B8. Guardian directory

* **Backend:** none. No route lists or searches guardians, no GSI on guardian attributes, and student search ignores guardian fields (`student-search.ts:13-24`).
* **UI:** the only access is Student → Family tab. The people MFE has a routed `/people/new?type=guardian` wizard. Its `GuardianLinkingStep` searches **hard-coded mock guardians** (`apps/people/src/components/steps/GuardianLinkingStep.tsx:46`). Its submit is `// TODO: Submit to API` followed by a fake delay (`apps/people/src/routes/new.tsx:84-93`), so it creates nothing. *Confirmed defect (Low): a reachable mock flow; no in-app links to it were found.*
* *Missing capability (High for operations):* operators cannot answer "which students does this guardian/email/phone have?", "who has portal access?", or "which guardians are unlinked?". Root-cause triage (section C) requires raw DynamoDB reads.

---

## C. Root-cause investigation — "No Children Found" while the admin view shows the guardian

### C0. What the code says the reported facts imply

| Reported fact | Code implication |
|---|---|
| Parent can sign in, account identifies Golden Gate | A Cognito user exists. The shell received an assignment for Golden Gate. For the portal to *issue* a request, that role must be `Parent` (`useParentChildren.ts:32,43`) |
| A student-list request returns an empty collection | `GET /academics/students?schoolId=<GG>` returned 200 `[]`. The role resolved as `Parent` (Teacher/Staff would not give `[]` here; no role → 403). So `resolveParentScope` produced `studentIds = []`, live or cached, or swallowed an error |
| Admin (TenantAdmin) at Golden Gate finds the student | The student row has `gsi1pk = TENANT#<tid>#SCHOOL#<GG>`. The admin list uses the same GSI1 partition with a school-scope bypass (`data-scope.service.ts:98-101`) |
| Family tab shows the guardian email with "portal-related indicators" | Either the `hasPortalAccess` badge (intent flag, possibly client-set at create), or the Grant button (always shown with an email). **Neither implies `guardian.userId` is set** |
| Student can sign in and their profile shows "Pending" | Academics `status:'pending'` is what `createStudent` writes (`students.service.ts:282`) until the first enrollment flips it to `active` (`enrollment.service.ts:219-223`). The student row was therefore created by `createStudent` (the P1 path) and never enrolled. (Identity `USER.status` is also `pending` forever for every user, `users.service.ts:187`, which could be what a "Pending" chip shows. *Unverified* which one was seen.) |
| Student sees no family/siblings | By design. No such UI exists (B7) |

**Discriminating inference.** The student's own lookup (`resolveStudentScope`) and the parent's lookup (`resolveParentScope`) run the **same single-page GSI1 query on the same school partition**. If the student's login resolves their own record, that record is on page 1 and in the Golden Gate partition. Truncation and school mismatch then cannot explain the parent's `[]`. The only remaining difference is the match predicate: `portalUserId`/verified email for the student, `guardians[].userId === sub` for the parent. Two caveats: this assumes the student's portal actually loaded the profile ("Unable to Load Student Profile" was not reported), and that the parent's child is that same student row. Under those assumptions the defect is in the **guardian link**.

### C1. Ranked causes

Likelihood is for *this* report. Each cause lists a read-only check. All DynamoDB reads below are GetItem/Query only, run by an operator with read permissions. I did not run them.

**Rank 1 — `guardians[i].userId` is absent on the Golden Gate student row. Likelihood: HIGH.**
The account and Parent role exist, but the link was never written or was later destroyed. Code paths that produce this exact state:

* 1a. **P1 create-path provisioning partially ran** (fire-and-forget under Lambda; F-A5.1/F-A5.2). The "Pending" status is consistent with this path: P1 is `createStudent`, which writes `pending`. With `hasPortalAccess` ticked in the wizard, the badge is green from the start (`students.service.ts:226-227`).
* 1b. **The link step failed after the account step:** `createParentAccount` returned `null` on 409 (`identity-client.service.ts:1047-1050`, skip at `students.service.ts:2029`), or `linkGuardianToUser` threw (error only logged, `:2041-2045`). Or in P2, step 2 failed after step 1 (`useStudents.ts:503-515`).
* 1c. **Historic #503 wipe:** an Add/Edit Guardian PATCH before the fix removed `userId` while keeping the badge (`guardianMerge.spec.ts:18-21`). Not repaired since.
* 1d. **Historic #521 silent no-match:** before the fix, link-guardian returned `{linked:true}` without writing (`linkGuardian.spec.ts:7-11`).
* 1e. **Account created via P3** (Settings → Users + Parent role) or the guardian was removed and re-added (new `guardianId`, `hasPortalAccess:false` from `AddGuardianModal.tsx:141`). No link was ever created. Here the "indicator" would be the Grant button, not the badge.
* 1f. **Read-modify-write race:** an operator PATCH that read the row before `linkGuardianToUser` wrote can drop the new `userId` (neither write is version-conditioned; `students.service.ts:1966-1975`, `:737-745`). The window is larger when Lambda resumes provisioning late.

*Confirm/refute:*
* Academics table `GetItem {tenantId:<tid>, entityKey:"STUDENT#<studentId>"}`, projecting `guardians, hasPortalAccess, primarySchoolId, gsi1pk, gsi1sk, status, portalUserId, email, version, createdAt, updatedAt, updatedBy`. **Confirmed** if the guardian with that email has no `userId`. `hasPortalAccess:true` + `version:1` + `updatedAt == createdAt` points to 1a/1b (create path; `linkGuardianToUser` would have changed `updatedAt` and `updatedBy`). `version > 1` with a guardian PATCH after the account date points to 1c/1f.
* Identity table `GetItem {tenantId, entityKey:"USER#<sub>#ROLE#<GG schoolId>"}` → `role:'Parent'`, `isActive:true`, `assignedAt`, `assignedBy`, `previousRole`. `assignedAt` within seconds of the student's `createdAt` means P1. Much later means P2 or P3.
* CloudWatch (academics function): presence or absence of `Guardian linked to user: student=<studentId>` (`students.service.ts:1978-1980`), `Failed to provision portal account for guardian <guardianId>` (`:2042-2044`), `Parent account already exists for student <studentId> — skipping` (`identity-client.service.ts:1048`). Identity function: `Parent role assigned: <sub> at school <GG>` (`users.service.ts:1209`).
* API discriminator (parent's token): `GET /academics/students?schoolId=<GG>&linked=true`. That route also matches by `userId` but paginates. Still `[]` means the link is missing or mismatched (rank 1 or 2). Returns the child means the link exists and the defect is in the portal path (rank 3 or 4).

**Rank 2 — `guardians[i].userId` is present but ≠ the parent's JWT `sub`. Likelihood: MEDIUM-LOW.**
Paths: the Cognito user was deleted and recreated (new `sub`) via Settings rather than re-Grant, so the guardian still holds the old sub. The `userId = sub || uuid()` fallback (`users.service.ts:150`) when Cognito omits `sub` (very unlikely). Or the parent signs in as a *different* Cognito user, e.g. a federated identity, with the same email. Email case is **not** a cause: `sub` is compared, and all email comparisons are lowercased (`users.service.ts:108`, `students.service.ts:1948`).
*Confirm/refute:* decode the parent's ID token in the browser (not a system call): `sub`, `email`, `email_verified`, `custom:tenantId`. Compare it to `guardians[i].userId` and to identity `USER#<sub>` (`userId`, `cognitoSub`). Query identity GSI1 `gsi1pk = EMAIL#<lowercased email>`, `gsi1sk = TENANT#<tid>` and check whether the `userId` there equals the JWT `sub`.

**Rank 3 — Stale cached empty scope. Likelihood: LOW-MEDIUM, transient.**
The parent opened the portal before the link existed (likely right after the invite email, while P1 was still pending). The empty scope is cached 5 min per warm Lambda (`data-scope.service.ts:62,164`) and the react-query result 10 min (`useParentChildren.ts:44`). Nothing invalidates either.
*Confirm/refute:* reload after 15 minutes in a fresh tab. If the child appears and the student row's `updatedAt` (the link time) falls after the parent's first portal visit, this was the cause.

**Rank 4 — First-page truncation in `resolveParentScope` (F-B6.1). Likelihood here: LOW. Real defect for large schools.**
*Confirm/refute:* academics GSI1 Query `gsi1pk = TENANT#<tid>#SCHOOL#<GG>`, `begins_with(gsi1sk,'STUDENT#')`, `Limit 1000`. Check whether `LastEvaluatedKey` is present and whether the student's `gsi1sk` falls after the last evaluated key. Largely refuted for this case if the student's own portal resolves (C0).

**Rank 5 — School/tenant context mismatch. Likelihood: LOW.**
The parent's `Parent` role sits at school X while the child's `gsi1pk` is Golden Gate, or the reverse. Causes: a grant made while the admin had another school active (`$studentId.tsx:145`, `schoolId = useActiveSchoolId()`), a transfer or first enrollment that moved the student (A6), or the persisted `activeSchoolId` pointing at another of the parent's schools. Cross-tenant email (F-A5.6) would show as an account in the wrong tenant.
*Confirm/refute:* the browser network tab shows the `schoolId` query value. Compare it with the student row's `primarySchoolId`/`gsi1pk` and the identity role row's `schoolId`. Check the JWT `custom:tenantId` against the student's `tenantId`.

**Rank 6 — Swallowed scope error (F-B6.2). Likelihood: LOW.**
*Confirm/refute:* academics log `Parent scope resolution failed for <sub>:` (`data-scope.service.ts:353`) at the request time.

**Rank 7 — Role at Golden Gate is not `Parent`. Likelihood: VERY LOW given the reported API call.**
A shared guardian/student email turns the account into `Student` (F-A5.4). Or a staff role overrides it. The portal would then send **no** request and still show "No Children Found" (F-B7.1). The "empty student list" seen in the report might then come from another page.
*Confirm/refute:* identity role row `role` value. Does the parent's token hit `/academics/students` from `/parent-portal` at all?

**Refuted by code (not causes):**
* *"Pending" enrollment filter:* no status filter exists on the portal path. The frontend sends no `status` (`useParentChildren.ts:37-40`). The backend adds a status filter only when `filters.status` is set (`students.service.ts:466-469`), and the scope path ignores filters other than search (`:431-449`). `pending`, `Pending`, `inactive` and `withdrawn` all pass.
* *Email case mismatch:* the parent path never compares emails.
* *GSI not populated on older writes:* the admin found the student through the same GSI1 partition. The GSI1 projection is `ALL`, so `guardians` is present on index items.
* *Permission gating:* Parent has `students:view` (`role-assignment.entity.ts:254`). A denial returns 403, not `[]`.

### C2. Decision procedure (read-only)

1. Browser devtools on `/parent-portal`: is there a `GET /academics/students?schoolId=…` request? If not, go to rank 7. If 403, check role/permission. If 200 `[]`, continue.
2. Decode the parent's ID token and note `sub`.
3. `GetItem` the student row. Is `guardians[k].userId` absent? → rank 1 (use `hasPortalAccess`/`version`/`updatedAt` plus logs to pick 1a–1f). Present but ≠ `sub`? → rank 2. Equals `sub`? → continue.
4. Does `gsi1pk` match the request's `schoolId`? If not → rank 5.
5. Is the student beyond page 1 of GSI1? → rank 4. Was there a log line `Parent scope resolution failed`? → rank 6. Otherwise → rank 3 (cache).

### C3. Minimal reproductions for confirmed code defects

**R1 — Badge without link (F-A5.1/F-A5.3), deterministic, local `http` runtime:**
1. Sign in as a **Principal** (not TenantAdmin) of school S.
2. Register a student through the wizard with guardian `{email: g@example.test, hasPortalAccess: true}`.
3. Result: `POST /users/parent-accounts` returns 403 (TenantAdmin-only). `provisionPortalAccounts` logs `Failed to provision portal account…`. The student row stores `hasPortalAccess:true` with no `userId`, and the Family tab shows the "Portal Access" badge.

Unit form: in a `StudentsService` harness like `students.service.guardianMerge.spec.ts`, stub `identityClient.createParentAccount` to resolve `null` (the 409 path) and call `createStudent` with `hasPortalAccess:true`. Assert that `putItem`'s `guardians[0].hasPortalAccess === true` and that `updateItem` (the link) is never called.

**R2 — Partial provisioning under Lambda (F-A5.2), non-deterministic:**
On the deployed Lambda (or `sam local`), create a student with a guardian email and `hasPortalAccess:true` on a cold environment, then send no further requests to that function for more than 15 minutes. Expect an `academics` log stream with no `Guardian linked to user` line for that student, possibly no identity call at all. Parent and student account creation will vary between runs.

**R3 — Page truncation (F-B6.1):**
Jest. Mock `dynamoDBClient.queryGSI` to return `{items:[unlinkedStudent], lastEvaluatedKey:'k', hasMore:true}` and then `{items:[linkedStudent]}`. Mock `identityClient.getUserRole` to return `{role:'Parent'}`. Call `dataScopeService.resolveScope(sub, S, ctx)`. Expect `studentIds:[]` and `queryGSI` called once. Then `resolveLinkedScope` returns `[linkedStudent.studentId]`. Live variant: a school above 1 MB of students, link a guardian on a surname starting "Zz". The portal shows "No Children Found" while `?linked=true` returns the child.

**R4 — Role overwrite (F-A5.4):**
User U holds `Teacher` at S. A TenantAdmin grants portal access to a guardian with U's email at S. Identity `USER#U#ROLE#S` becomes `role:'Parent', previousRole:'Teacher'`. U loses their class scope.

**R5 — Transfer orphaning (A6):**
Link a parent at S, then transfer the child S→T. The parent at S gets `[]`. At T: 403 "No role found at this school".

**R6 — Families data exposure (D-1):**
With a Parent or Student token at school S: `GET /academics/schools/S/families` returns all active families with `primaryContact {name, phone, email}`. `GET …/families/<id>/members` returns studentIds and names. `GET /academics/students/<anyStudentAtS>/family?schoolId=S` returns siblings with grade and status.

---

## D. Privacy — who can see family data

`students:view` is held by every school role, including Parent, Student and Teacher (`role-assignment.entity.ts:156-264`). Row-level scope comes from `DataScopeService`, but only where a service calls it.

| Data / route | TenantAdmin / Principal / Staff | Teacher | Parent | Student | Enforced by |
|---|---|---|---|---|---|
| `GET /academics/students` list (includes `medicalInfo`, `notes`, `disabilities`, `belowPovertyLine`, scholarship; guardians slimmed to name/relationship/flags) | whole school | own sections' students | linked children | self | `resolveScope` (`students.service.ts:407-409`); list mapper `student.mapper.ts:109-114` |
| `GET /academics/students/:id` (full guardian PII: email, phone, address, employer for **all** guardians of the child) | school | in-scope | own child (incl. other parent's contact) | self (own guardians' PII) | `students.service.ts:344-362` |
| `GET /academics/students/:id/profile` | school | in-scope | own child | self | `students.service.ts:954-960` |
| `GET /academics/schools/:sid/families`, `/:fid`, `/:fid/members` | yes | **all families** | **all families** | **all families** | **None.** `FamiliesService` has no `DataScopeService` (`families.service.ts:111-165, 470-490`; module `families.module.ts`) |
| `GET /academics/students/:id/family` (siblings + family primaryContact) | yes | **any student** | **any student** | **any student** | **None** (`families.service.ts:420-468`) |
| `GET /academics/students/:id/sections` | yes | **any studentId, tenant-wide GSI2** | **any** | **any** | **None** (`section-enrollment.service.ts:391-409`; controller `students.controller.ts:552-565`) |
| `GET /academics/students/:id/timeline` (enrollment history) | yes | **any** | **any** | **any** | **None** (`student-timeline.controller.ts:45-70`) |
| enrollments / attendance / grades sub-routes | scoped | scoped | scoped | scoped | `enrollment.service.ts:661-662`, `attendance.service.ts:948-949, 1349-1350`, `grades.service.ts:653-657` |

* **D-1 Confirmed defect (High, High confidence).** The families routes have no row-level scope, and the flag is on in production (`service-info.txt:178`). Any Parent or Student can enumerate other families' contact details (name, phone, email of the primary contact), free-text notes, membership, and sibling grade and status. A guardian who was *removed* from a student but kept the Parent role (A6) keeps this access.
* **D-2 Confirmed defect (Medium, High confidence).** `/students/:id/sections` and `/students/:id/timeline` are unscoped IDOR reads. Student UUIDs are obtainable via D-1 (`listMembers`), so the two defects chain.
* **D-3 Policy decision needed (Medium).** There is no custody or no-contact model. Each guardian on a child sees every co-guardian's full contact details through `GET /students/:id`. Teachers see full guardian PII for their section and, via the list DTO, medical, disability and notes fields.
* **D-4 Policy decision needed (Low).** Withdrawn, graduated or inactive students stay visible to linked parents indefinitely (no status filter, no link end date).
* **D-5 Risk (Low).** The student scope email fallback (`SCOPE_EMAIL_FALLBACK=on`) binds any verified Cognito user whose email equals a student row's `email` and who holds the Student role. The pool is shared, so an email collision would grant self-scope. It requires a Student role at that school, so the exposure is limited.
* Logs: the create path logs guardian email in clear text (`students.service.ts:2038, 2043`). #506 tracks a similar log site (`linkGuardian.spec.ts:178`).

---

## E. Findings register

| ID | Finding | Class | Sev | Conf |
|---|---|---|---|---|
| F-A5.1 | Create path persists client `hasPortalAccess` before any account or link exists; badge ≠ link | Confirmed defect | High | High |
| F-A5.2 | Portal provisioning is fire-and-forget inside Lambda; partial runs leave account + role without link | Confirmed defect | High | Med-High |
| F-B6.1 | `resolveParentScope` / `resolveStudentScope` read one GSI1 page (≤1000 items / 1 MB); no pagination | Confirmed defect | High | High |
| D-1 | Families routes have no row-level scope; cross-family contact and sibling exposure to Parents, Students, Teachers | Confirmed defect | High | High |
| — | `guardian.userId` never returned; no UI or endpoint shows real link state; no repair or backfill for #503/#521 victims | Missing capability | High | High |
| F-A5.4 | Granting Parent (or Student) overwrites an existing school role (one role per school) | Confirmed defect | Med-High | High |
| F-A5.3 | Grant/Create gated on `students:edit`/`create`, but identity requires TenantAdmin → 403 or silent failure | Confirmed defect | Medium | High |
| A6-transfer | Transfer / first enrollment elsewhere moves the student but not the Parent/Student roles; family stays at old school | Confirmed defect | Medium | High |
| F-B6.2 | Scope errors return `[]` instead of an error | Confirmed defect | Medium | High |
| F-B7.1 | "No Children Found" conflates non-Parent role, API error, and true `[]` | Confirmed defect | Medium | High |
| D-2 | `/students/:id/sections` and `/timeline` unscoped | Confirmed defect | Medium | High |
| F-A5.5 | Two-step grant has no compensation; orphan accounts | Risk | Medium | High |
| A6-remove | Removing a guardian doesn't revoke the account or Parent role | Risk | Medium | High |
| F-B6.3 | Scope cache (5 min) and client cache (10 min) never invalidated on link | Risk | Low-Med | High |
| 1f | Guardian array read-modify-write without version condition (link vs PATCH race) | Risk | Low-Med | Medium |
| F-A5.6 | Shared pool + username=email blocks guardians who exist in another tenant | Risk | Low-Med | Medium |
| A1 | No Guardian entity, legal/financial/lives-with/custody flags, effective dates | Missing capability | Medium | High |
| B8 | No guardian directory or search; people MFE guardian wizard is mock | Missing capability / Confirmed defect (mock) | Med / Low | High |
| A4 | No derived siblings; guardians and families unrelated | Missing capability | Medium | High |
| F-B7.2 | Portal expects `gradeLevel`/`enrollmentStatus`; API sends `currentGradeLevel`/`status` | Confirmed defect | Low | High |
| F-A5.7 | Identity comment claims an event consumer that doesn't exist | Confirmed defect (doc) | Low | High |
| B7-student | Student portal has no family/sibling view | Working-as-designed / Policy | Low | High |
| D-3/D-4 | Co-guardian PII visibility; parents keep access after withdrawal | Policy decision needed | Med / Low | High |
| "Pending" | Student `pending` = created, never enrolled; not a filter on the children query; identity `USER.status` is also never moved off `pending` | Working-as-designed (+ Low defect for identity status) | Low | High / Unverified which was observed |

---

## F. Recommendations (brief, ordered)

1. **Repair the current incident.** Use the read-only checks in C1/C2. If rank 1 is confirmed, use the Family tab's Grant Portal Access, signed in as TenantAdmin with Golden Gate active. It is idempotent: the existing user is looked up and the Parent role re-asserted. Then link-guardian writes `userId`. Have the parent reload after ≥15 min, or ask for a fresh login.
2. Make provisioning durable: await it, or move it to the academics SQS worker the way the IEMIS import was moved. Stop persisting client `hasPortalAccess` on create; derive the flag from a successful link.
3. Expose link state, for example a `portalLinked: boolean` or `linkStatus` on `GuardianDto`, and run a one-off read-only report of guardians with `hasPortalAccess && !userId` across tenants (the #503/#521 population).
4. Make `resolveParentScope`/`resolveStudentScope` paginate. Better: replace the scan with a guardian-userId index, either a sparse GSI or `GUARDIAN_LINK#{sub}` rows. Invalidate the scope on link.
5. Add `DataScopeService` checks to the families, sections and timeline routes.
6. Stop the role overwrite: refuse `Parent` when a staff role exists, or support multi-role.
7. Model the guardian as an entity (Person + StudentGuardian association with relationship, legal, financial, lives-with, pickup, restrictions and dates). That gives dedupe, a directory, siblings and lifecycle handling one coherent home.
