# V1 data model and GSI budget

Status: design for review, 2026-12-16. Read from `origin/main` f2b9a53. No code or CDK change rides with this document.
Owner of the shared files this touches: lane L2 (`ecs-dynamodb.ts`, `tenant-api-prod.json`, `route-map.json`, `service-info.txt`).
"NV" means not verified against a live account (agents have no AWS access).

## 1. Result

- **None of the V1 asks needs a new GSI.** Sign-up and billing (#1958, #1860, #1977), the isolation spec (#1971), fee recovery (#1875), section-from-profile, and teacher replace are all served by existing indexes with new sort-key prefixes.
- So the plan needs **no `ecs-dynamodb.ts` change and no Tier 2 schema deploy** for these epics. Routes and service code only.
- The headroom is larger than the plan said. See section 2.
- Four open questions need an owner or L1 answer before code (section 7). Nothing here is built until they are answered.

## 2. The real index budget

The plan counted 15 GSIs by counting `addGlobalSecondaryIndex` calls. Two of those 15 are inside a comment block (GSI11, GSI12). Counted from the file:

| | Count | Slots |
|---|---|---|
| Active in the construct | **13** | GSI1-10, GSI13, GSI14, GSI15 |
| Commented (reserved, not deployed) | 2 | GSI11, GSI12 |
| Hard limit per table | 20 | |
| **New slots left** | **7** | GSI16-GSI20, plus GSI11 and GSI12 if their reserved intent is dropped |

One construct builds the identity, academics and finance tables, so a new GSI lands on all three tables in the same deploy. DynamoDB allows one index create per table per update, so each new GSI still costs its own Tier 2 deploy.

**Three deployed slots look unused: GSI4, GSI5, GSI6.** A grep of `server/`, `scripts/` and `packages/` (non-spec) finds no writer of `gsi4pk`, `gsi5pk` or `gsi6pk`, and no `IndexName: 'GSI4|5|6'` query. Live index users today are only GSI1, 2, 3 and 15 through `queryGSI`, plus the sparse natural-key indexes GSI7-10, 13, 14. The one reference (`enrollment.entity.ts:116`, a comment naming GSI4 for the flip lookup) is stale; the flip uses GSI10.
- Using them needs **no deploy**, because only the attribute values change.
- Before first use, the item count must be read and posted. Do not treat the slots as free until that number exists.
- Before first use, check they are empty. Git history here is a single squash, so past writers cannot be ruled out from the repo. Read-only check, per table: `aws dynamodb describe-table` and read `GlobalSecondaryIndexes[].ItemCount` for GSI4, 5 and 6 (about six hours stale, free). Run it on non-prod first; a prod read needs the owner's yes (CLAUDE.md house rule).
- Effective budget if they are empty: **3 free slots now plus 7 new** = 10.

## 3. Rules for any new access pattern

Pick the first that fits:
1. **A new sort-key prefix on GSI1** (school scope) or **GSI2** (person scope). Default. Same pattern as FamilyGroup and BillingAgreement in `docs/pilot-greenlight/gsi-inventory.md`. Every consumer queries with `begins_with`, so new prefixes cannot leak into existing reads. Claim the prefix in the inventory.
2. **A new partition-key prefix on a sparse natural-key index** (GSI8, GSI13, GSI15). Safe because every query names the full partition key. Use for cross-tenant sweeps and lookups only.
3. **A free slot (GSI4-6)** for a pattern that needs a different key shape. No deploy.
4. **A new GSI (GSI16+).** One Tier 2 PR, one deploy, at most one per weekly slice, and only with a measured need.

Key rules: code must build every key with its service's existing builder (`GSIKeyBuilder` in each service's `base.entity.ts`), never hand-write a prefix, because casing differs between builders (GSI10 is lowercase `prior-enrollment#`) and a mismatch makes `begins_with` reads miss rows. The partition key starts with `TENANT#{tid}` unless the pattern is cross-tenant by design (section 4); sparse by default (set the attributes only when the row belongs in the index); uniqueness comes from a lock item with `attribute_not_exists`, never from a GSI (the GSI13 and GSI8 precedent).

## 4. #1971 invariant: what the spec must allow

The spec "every GSI key builder starts with the tenant id" will fail on keys that exist today. From the inventory and entity headers (not a full audit; the spec itself must enumerate every builder):

| Key | Shape today | Class |
|---|---|---|
| Academics GSI2 (`SEC_ENROLL`, `FAMILY_MEMBER`, enrollments) | `gsi2pk = {studentId}` bare | Bare globally unique id. Not a leak in practice, but it fails a naive prefix check. |
| GSI10 | `prior-enrollment#{id}` | Bare id with a prefix |
| GSI13 | `symbol#{symbolNumber}` | Natural key, authority-issued |
| Identity GSI9 | `BLOCK#{blockId}` | Bare id with a prefix |
| GSI8 | `{emisSchoolCode}` | Cross-tenant by design (uniqueness) |
| GSI15 | `RUNNING_JOB#{type}` | Cross-tenant by design (janitors) |

Recommendation:
- The spec checks **new and changed builders** against an explicit allowlist of the rows above, grouped as "cross-tenant by design" and "bare globally unique id, grandfathered".
- **Do not migrate** academics GSI2 in V1. It is a backfill of every enrollment row for a defence that the unique ids already give. Revisit after the isolation suite (#1969) runs on non-prod.
- Every key introduced by this design is `TENANT#{tid}`-prefixed, except the cross-tenant sweep keys in section 5.
- Enforced by `server/application/test/gsi-tenant-prefix.spec.ts` (writes, across the services, the Lambdas under `server/lib` and `scripts/`) and `gsi-reads-tenant-bound.spec.ts` (reads on tenant-less keys). Both run as a named step of `scripts/ci/pr-gates.sh` on any change under `server/` or `scripts/`. A new tenant-less key fails CI until it is put behind the tenant id or added to the spec's baseline with a category and a reviewer's sign-off.
- The ABAC policy cannot constrain GSI queries (`ecs-dynamodb.ts`, the `index/*` statement has no `LeadingKeys`). Tenant safety on GSI reads is application-level, which is why #1969 and #1970 carry the weight.

## 5. Sign-up, billing and metering (#1958, #1859, #1860, #1977)

**Superseded by `signup-billing-storage.md`.** Entitlements, the usage meter and sign-up rows now live in a new platform table, so the GSI15 lifecycle-sweep pointer below is not used and no service-table index is claimed for them. The text below is kept for the reasoning only.

Usage and plan invoices go in the **identity table**, partition key `tenantId`.

**Entitlements must not be writable with tenant credentials.** Tenant ABAC cannot stop a tenant-role Lambda from writing any row of its own partition, so `planCode`, `lifecycleState`, `trialEndsOn` and `activeStudentCap` must not sit on the tenant `METADATA` row behind a service-level "refuse" that every identity endpoint has to get right forever. Either keep them in the control-plane tenant registry (the tenant role cannot reach it; preferred), or add an IAM `Deny` on those attribute names for the tenant role (`dynamodb:Attributes` condition). Decide this together with question 1 in section 7. The table below shows the identity-table shape and applies only if the second option is chosen.

| Row | Sort key | Index | Notes |
|---|---|---|---|
| Plan state, on the existing tenant `METADATA` row | existing | none | New fields: `planCode`, `lifecycleState` (trial, active, overdue, readonly, suspended), `trialEndsOn`, `activeStudentCap`. No new row type. |
| Usage meter day (#1977) | `USAGE#{yyyy-mm-dd}` | none | Written once a day by a job, not per request. Request counts come from API Gateway metrics or access logs; an `ADD` on every request would double write cost per call and put a tenant's whole traffic on one hot item. `ttl` after 400 days. Per-tenant reads by sort-key range. |
| Active-student snapshot | `USAGE#{yyyy-mm-dd}` same row | none | The only value that needs its own DynamoDB write. The quota reads the latest day. |
| Plan invoice (#1860) | `PLAN_INVOICE#{yyyy-mm}#{invoiceId}` | none | EdForge's invoice to a school. Kept out of the finance table on purpose: that table is the school's own money and has its own audit and ledger rules. Design only until the owner approves (#1860 says owner OK before build). |
| Lifecycle sweep pointer | on the `METADATA` row | **GSI15, new pk prefix** | `gsi15pk = TENANT_LIFECYCLE#{trial\|overdue}`, `gsi15sk = {dueDate}#{tenantId}`. Set while the state needs a daily check, removed when it clears. Cross-tenant by design, a few hundred items, written rarely. |

The same daily job also reads `PLAN_INVOICE` open items per tenant; no cross-tenant index is needed until there are thousands of tenants.

Not decided here: the sign-up abuse rows (#1859, #1974). See question 1 in section 7.

## 6. Pilot asks

### 6.1 Fee reminders and instalments (#1875), finance table

Already built: the dated notice record. `COLLECTION_NOTE` (`collection-note.entity.ts`) is immutable and covers reminder sent, promise to pay, and cancelled promise. Routes exist at `/finance/schools/{schoolId}/collection-notes`. Do not add a second notice record.

Aged dues need **no new row and no new index**. Invoices already carry `gsi1pk = TENANT#{tid}#SCHOOL#{schoolId}`, `gsi1sk = INVOICE#{status}#{dueDate}`. The aged list is one query per unpaid status with `begins_with`, then rank by days overdue and balance in the service. (The exact unpaid status values are in `InvoiceStatus`; read them before writing the query.)

New row: **instalment plan**, specified in the fee-recovery design (`edforge-plan/2026-12-16-fee-recovery-design.md`), which this budget adopts as the key shape: finance table, PK `tenantId`, SK `INSTALMENT#{schoolId}#{planId}`, `gsi1pk = TENANT#{tid}#SCHOOL#{schoolId}`, `gsi1sk = INSTALMENT#{studentId}#{createdAt}`. Rows are immutable (cancel or replace writes a new row) and the state of each instalment is derived from payments, never stored. An earlier draft of this section put a mutable status in `gsi1sk`; that is dropped, because a status re-key is a write per transition and the derived state makes it unnecessary. Budget impact: one new GSI1 prefix, no new index.

Correctness rule: a plan is a **promise schedule over existing invoices**. It never changes an invoice amount and never writes a ledger entry. Payments still apply to invoices through the existing payment path. This keeps the ledger and the reconciliation epic (#1797) untouched.

Early-warning flag: computed from invoices, notes and plans when the aged list is read (transparent rules, per the issue). No stored flag in V1.

Routes are those in the fee-recovery design (`POST/GET /finance/schools/{schoolId}/instalment-plans`, `POST .../{planId}/cancel`, `GET /finance/schools/{schoolId}/reminders/due`); the finance prefix is already mapped to `financeFn`.

### 6.2 Set a section on the student profile and propagate (new issue needed), academics table

Today: `POST /academics/sections/:id/students/:studentId/move` moves one student between classrooms of the same course in one transaction. `GET /academics/students/{studentId}/sections` already lists a student's classrooms.

The "all classrooms of a student" read is already one query: `SEC_ENROLL` rows carry `gsi2pk = {studentId}`, `gsi2sk = SEC_ENROLL#{academicYearId}#{course}`. The roster read is GSI1 (`SEC_ENROLL#{sectionId}#...`). **No new index.**

Design:
1. `PUT /academics/students/{studentId}/homeroom` with the target homeroom section, plus `?preview=true` (or a sibling `.../homeroom/preview`). Preview is a pure read and returns every classroom change.
2. Resolve each course's target classroom as the section of the same course, same grade and same section label as the new homeroom. A course with no matching classroom is reported in the preview as unresolved and blocks apply unless the admin lists it as skipped.
3. Apply in `TransactWriteItems` chunks within the 100-item limit. Each move is conditional on the student's **current** section being the one the preview saw, so a retry after a crash skips what already moved and is idempotent. Each chunk writes its own audit row (`SECTION_REASSIGN_AUDIT#{ts}#{id}`, no GSI) in the same transaction, so there is never a moved student without a record.
4. Preview shows the chunk count. A retry re-runs the preview, which now lists only the remaining moves.

Open item (NV): where the homeroom link lives today. `course.entity.ts` mentions homeroom clean-up and a grep finds homeroom logic in `sections.service.ts`, but I did not trace which row holds a student's homeroom. Read that before writing the issue; this design proposes a `homeroomSectionId` on the student's per-year Enrollment row only if none exists.

### 6.3 Replace a teacher in the routine (new issue, under #1946), academics table

The model already supports it. A section carries `staff[]` (position, effective-dated) and `staffHistory`; `section-staff.ts` has the pure function that ends a person on the day before a date and records history, and `meetingHistory` does the same for the weekly timetable. Attendance and grade rows store `teacherId` at write time, so past marks do not change.

So no new data:
1. List the school's sections with GSI1 (`gsi1pk = TENANT#{tid}#SCHOOL#{schoolId}`, `begins_with SECTION#`), then filter in memory for staff X. A school has on the order of a hundred classrooms; a teacher-reverse index is not worth a slot.
2. `POST /academics/sections/staff/replace` with `{ fromStaffId, toStaffId, effectiveDate, sectionIds? }`, plus a preview mode. Preview lists every classroom and period that changes and every conflict (the replacement already teaches in that period).
3. Apply per section with the existing staff-change function, version-conditioned, batched into transactions, one audit row per batch.
4. Single-day cover stays with approved leave naming a substitute; this is a permanent replacement from a date.

If a teacher-reverse index is ever needed, claim **GSI4** with pointer rows (one per teacher per section), because a section has several staff. Not in V1.

### 6.4 Other modules named in the plan (tags, residential, transport, library, devices, SMS wallet, inquiries)

Not designed here: I did not read their issues. Default allocation until each is read: school lists go on GSI1 prefixes, per-person lists on GSI2, tenant-level balances (SMS wallet) on a single tenant row with no index, and anything cross-tenant (a device serial looked up across tenants, public inquiries) takes a sparse pk prefix on GSI8 or GSI15. Each such module files a claim with L2 using the checklist in section 8.

## 7. Open questions (answers needed before code)

1. **Where do pre-tenant sign-up rows live (L1, #1859 and #1974)?** Abuse controls need rows with no tenant yet: attempts per source, and uniqueness of the school registration number and contact. Options: the control-plane tables, or a fixed `PLATFORM` partition in the identity table written only by the provisioner role. Either way uniqueness comes from a lock item, not a GSI. I recommend the control plane, so tenant-scoped IAM never sees platform rows.
2. **GSI4-6 emptiness.** Needs the read-only count in section 2 on non-prod, and on prod only with the owner's yes.
3. **Homeroom source of truth** (6.2): which row holds it today.
4. **Plan invoice home** (section 5): confirm identity table, not finance, with the owner when #1860 is approved.

## 8. Claiming an access pattern (for other lanes)

Send L2, through the coordinator: the entity, the access pattern in one sentence, the expected rows per tenant, and whether it is cross-tenant. L2 answers with the table, the index and prefix, the key builder shape, and any route entries, and records the claim in `docs/pilot-greenlight/gsi-inventory.md`. Other lanes do not edit `ecs-dynamodb.ts`, `tenant-api-prod.json`, `route-map.json` or `service-info.txt`.

Route work that follows from this design (all under prefixes already in `route-map.json`, so no map change): the finance and academics routes in section 6; platform plan and usage routes under `tenants` (identity). After editing `tenant-api-prod.json`, run `npm run openapi:generate` and `npm run lint:routes`.

## 9. What this changes in the inventory file

`docs/pilot-greenlight/gsi-inventory.md` says the next free slot is GSI16 and lists GSI4-6 as active "Grade category", "Term" and "Academic data by school". Those slots have no writers or readers today. On approval of this design, update the inventory in the same PR as the first claim: mark GSI4-6 "deployed, unused, available (verified empty on <date>)" and record the new prefixes from sections 5 and 6.
