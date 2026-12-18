# GSI inventory — `edforge-data-table` (per-tenant DDB)

**Source of truth:** [`server/lib/tenant-template/ecs-dynamodb.ts`](../../server/lib/tenant-template/ecs-dynamodb.ts).
**Last reviewed:** 2026-09-05 (cost-redesign Sprint 8 — GSI15 sparse running-jobs index for the job janitors; GSI14 row added retroactively). Previously 2026-07-04 (EPIC-FB Sprints FB-1.2 + FB-2.2 — FamilyGroup (`FAMILY#`, academics table) and BillingAgreement (`AGREEMENT#`, finance table) overload existing GSI1/GSI2 slots with new sort-key prefixes; no new GSI. GSI11/GSI12 remain reserved-but-unused).

The tenant-template DynamoDB table reserves a numeric GSI slot per cross-entity access pattern. Slots are numbered linearly to keep the CDK shape predictable and the IAM policy stable. Adding a new GSI = pick the next free slot, claim it explicitly here, then add the `addGlobalSecondaryIndex(...)` call.

All GSI attributes use **lowercase** names (`gsiNpk`, `gsiNsk`) per the S3.2 contract — the historical uppercase rows on CalendarDate silently failed to populate the index until the 2026-05-14 backfill (memory `project_s3_2_gsi_casing_shipped`). New GSIs must follow the lowercase convention.

The table is **`PAY_PER_REQUEST`** (on-demand). Don't add `readCapacity` / `writeCapacity` fields to a new GSI — they're ignored at synth and add noise to the diff.

## Active GSIs (deployed in prod)

| Slot | PK / SK | Purpose | Notes |
|---|---|---|---|
| **GSI1** | `gsi1pk` / `gsi1sk` | School scope — entities under `TENANT#{tid}#SCHOOL#{sid}` | Backbone — most cross-school queries go here |
| **GSI2** | `gsi2pk` / `gsi2sk` | Academic year scope | AY-wide aggregations + student-timeline (cross-AY) |
| **GSI3** | `gsi3pk` / `gsi3sk` | Date-based attendance lookup | `attendanceDate(tenant, school, date)` — one query per date |
| **GSI4** | `gsi4pk` / `gsi4sk` | Grade category index | Grades by category |
| **GSI5** | `gsi5pk` / `gsi5sk` | Term index | Grades by academic term |
| **GSI6** | `gsi6pk` / `gsi6sk` | Academic data by school | Sibling to GSI1 for academic-only queries |
| **GSI7** | `gsi7pk` / `gsi7sk` | EMIS / government-ID lookup + future student-rollup | Overloaded by PK pattern (`EMIS#…` or `STUDENT#…`). See entity comment in `ecs-dynamodb.ts:110-124` |
| **GSI8** | `gsi8pk` / `gsi8sk` | IEMIS school code uniqueness (cross-tenant) | Sparse — populated only on School rows of tenants that supplied `emisSchoolCode`. Sprint 1 / S1.3 |
| **GSI9** | `gsi9pk` / `gsi9sk` | Block → CalendarDate child rows | Sparse — populated only on CalendarDate rows in a multi-day block. Sprint C4.2 |
| **GSI10** | `gsi10pk` / `gsi10sk` | Prior-enrollment → AY2 provisional enrollments | Sparse — populated only on Enrollment rows carrying `priorEnrollmentId`. Sprint D.2.7 Phase 3 |
| **GSI13** | `gsi13pk` / `gsi13sk` | symbolNumber → ExternalExamRegistration reverse-lookup | Sparse — populated only on ExternalExamRegistration rows in `SYMBOL_ASSIGNED` state. Sprint D.3.1 Phase 2 |
| **GSI14** | `gsi14pk` / `gsi14sk` | Finance school + gradeLevel scope (invoices, payments) | Sparse — populated only when the grade snapshot resolved. Sprint A.3 |
| **GSI15** | `gsi15pk` / `gsi15sk` | Running jobs, cross-tenant (`RUNNING_JOB#{entityType}` / `startedAt`) | Sparse — set by `markRunning`, REMOVEd by every terminal transition; the job janitors Query it instead of scanning the table. Cost-redesign Sprint 8 |

## Reserved-but-unused slots

| Slot | Originally reserved for | Status | Available? |
|---|---|---|---|
| GSI11 | Staff-by-department index | Commented in CDK | ✅ |
| GSI12 | Parent-student relationship index | Commented in CDK | ✅ |

The above slots were sketched in v0 but never implemented. They remain commented for documentation continuity. **A new feature should claim them only if its access pattern matches the reserved intent**; otherwise pick the next free slot (currently GSI13+).

## Claimed in this sprint

### **GSI10 — Prior-Enrollment lookup (Sprint D.2.7 Phase 3)**

Use case: "Given an AY1 (prior) enrollmentId, return every AY2 provisional enrollment row whose `priorEnrollmentId` points back to it." Drives D.2.9 transition handler's lookup + D.2.10 atomic flip + D.2.11 cross-AY timeline.

```
gsi10pk = prior-enrollment#{priorEnrollmentId}
gsi10sk = ENROLLMENT#{academicYearId}#{enrollmentId}
```

Sparse: `gsi10pk` is populated **only** on Enrollment rows that carry a `priorEnrollmentId` (provisional rows created by D.2.6 commit). AY1 originals + every non-Enrollment entity leave `gsi10pk` unset → invisible to this index. Cardinality stays bounded to "Enrollments created via cross-year promotion."

The original GSI10 sketch was *"Invoice Status Index — find all overdue invoices"*. That feature is parked for V1+ (no finance access-pattern audit yet); per the D.2 Phase 3 plan the slot is free for re-use. If the invoice-overdue pattern ships later it moves to GSI13+.

### **GSI9 — Block → CalendarDate child rows (Sprint C4.2)**

Use case: "Given a `blockId`, return every CalendarDate row that's a child of that block, sorted by date." Drives the `GET /calendar-blocks/:id` shape (return block metadata + ordered child dates) and the cascading `DELETE /calendar-blocks/:id` operation.

```
gsi9pk = BLOCK#{blockId}
gsi9sk = DATE#{date}           (YYYY-MM-DD)
```

Sparse: `gsi9pk` is populated only on CalendarDate rows that are part of a multi-day block (i.e., `blockId !== undefined`). Single-day CalendarDate rows (95%+ of rows in a typical tenant) leave `gsi9pk` unset → invisible to this index, so cardinality stays bounded to "rows in active blocks".

The original GSI9 sketch was *"Parent-centric: get all children + notifications for a parent"*. That feature has been parked for V1+; per the §C4.0 audit, the slot is free for re-use. If the parent-centric pattern ships later, it moves to GSI14+.

### **GSI13 — symbolNumber reverse-lookup (Sprint D.3.1 Phase 2)**

Use case: "Given a municipality/NEB-assigned `symbolNumber`, return the `ExternalExamRegistration` row that carries it." Drives D.4.6 BLE ledger-import (matching authority CSV rows back to registrations) + D.5.x SEE + D.6.x NEB result imports.

```
gsi13pk = symbol#{symbolNumber}
gsi13sk = ext-exam-reg#{registrationId}
```

Sparse: `gsi13pk` is populated **only** on `ExternalExamRegistration` rows that have advanced past `SUBMITTED_TO_IEMIS` into the `SYMBOL_ASSIGNED` state. DRAFT registrations and every other entity leave `gsi13pk` unset → invisible to this index. Cardinality stays bounded to "rows with an authority-issued symbol".

**GSI13 is read-side ONLY — it does NOT enforce uniqueness.** DDB does not reject duplicate GSI partition keys, and `attribute_not_exists(gsi13pk)` on a single-item UpdateItem only protects the row being updated (not sibling rows). Symbol-number uniqueness within `(examType, examYear)` is enforced by a dedicated `EXTERNAL_EXAM_SYMBOL_LOCK` entity (deterministic key `EXT_EXAM_SYMBOL_LOCK#{examType}#{examYear}#{symbolNumber}`, written in the same `TransactWriteItems` as the registration update with `attribute_not_exists(entityKey)` on the lock). Collision returns 409 `SYMBOL_NUMBER_CONFLICT`. Mirrors the `PROMOTION_RULE_LOCK` + `EXTERNAL_EXAM_REGISTRATION_LOCK` patterns.

GSI11 + GSI12 remain reserved (commented) for their original Staff-by-department + Parent-student patterns; D.3 skips them per the inventory rule (access pattern does NOT match reserved intent).

### **GSI1 + GSI2 overloads — FamilyGroup (EPIC-FB Sprint FB-1.2, academics table)**

**No new GSI slot claimed.** FamilyGroup adds two new sort-key *prefixes* on the already-deployed GSI1/GSI2 slots of the **academics** table (`edforge-academics-<tier>`) — recorded here per the epic's inventory rule (§1.5: any new GSI1/GSI2 sort-key prefix updates this file).

Use case 1: "List/search families for a school (optional name-prefix filter)" — drives `GET /academics/schools/{sid}/families`.

```
Family row (PK tenantId, SK FAMILY#{familyId}):
  gsi1pk = TENANT#{tid}#SCHOOL#{schoolId}
  gsi1sk = FAMILY#{NAME_UPPERCASE}          (uppercase → case-insensitive prefix search)
```

Use case 2: "Which family does student X belong to?" — drives the FB-1.4 single-family invariant pre-check and `GET /academics/students/{id}/family`.

```
Member row (PK tenantId, SK FAMILY_MEMBER#{familyId}#{studentId}):
  gsi2pk = {studentId}                       (BARE studentId — academics GSI2 convention,
                                              matches enrollment/section-enrollment rows;
                                              epic §4.5 isolation caveat applies)
  gsi2sk = FAMILY#{familyId}
```

Non-pollution: every existing GSI1/GSI2 consumer in academics queries with a sort-key `begins_with` condition (`ENROLLMENT#`, `SEC_ENROLL#`, `STUDENT#`, `promotion-rule#`, …), so `FAMILY#`-prefixed rows cannot leak into existing reads — the property verified query-by-query in the epic's §3.0 GSI-reuse audit. Conversely, family queries always condition on `begins_with 'FAMILY#'`.

GSI12's reserved intent ("Parent-student relationship index") was considered and skipped: FamilyGroup is a student↔student sibling link keyed by studentId, not a parent-account index, and the GSI1/GSI2 overloads cover both access patterns with zero infra deploy.

Key builders: `EntityKeyBuilder.family` / `EntityKeyBuilder.familyMember` + `familyGsi1sk` / `familyMemberGsi2sk` in `server/application/microservices/academics/src/common/entities/family.entity.ts`; key strings pinned by `family.entity.spec.ts`.

### **GSI1 + GSI2 overloads — BillingAgreement (EPIC-FB Sprint FB-2.2, finance table)**

**No new GSI slot claimed.** BillingAgreement adds two new sort-key *prefixes* on the already-deployed GSI1/GSI2 slots of the **finance** table (`edforge-finance-<tier>`) — recorded here per the epic's inventory rule (§1.5).

Use case 1: "List agreements for a school, optionally by status" — drives `GET /finance/schools/{sid}/agreements`.

```
Agreement row (PK tenantId, SK AGREEMENT#{schoolId}#{agreementId}):
  gsi1pk = TENANT#{tid}#SCHOOL#{schoolId}
  gsi1sk = AGREEMENT#{status}#{effectiveFrom}   (status re-keyed on every transition;
                                                 lazy-expiry rows stay keyed 'active' —
                                                 display flip only, epic §3.2)
```

Use case 2: "Active agreement for student X on date D" — drives the FB-3.1 resolver's date-bounded query (`gsi2sk >= 'AGREEMENT#active#{onDate}'`) and the FB-2.5 advisory overlap check.

```
Member pointer (PK tenantId, SK AGREEMENT_MEMBER#{schoolId}#{studentId}#{agreementId}):
  gsi2pk = TENANT#{tid}#STUDENT#{studentId}     (TENANT#-prefixed — finance GSI2
                                                 convention, risk R1; pinned by spec)
  gsi2sk = AGREEMENT#{status}#{effectiveTo}     (status + effectiveTo duplicated from
                                                 the agreement row at every transition;
                                                 resolver hydrates + re-verifies — the
                                                 pointer is never trusted alone)
```

Non-pollution: every existing finance GSI1/GSI2 consumer queries with a sort-key `begins_with` condition (`FEE_STRUCTURE`, `INVOICE`, `PAYMENT#`, `CREDIT_NOTE`, `DISCOUNT_RULE`, …), so `AGREEMENT#`-prefixed rows cannot leak into existing reads; agreement queries condition on `begins_with 'AGREEMENT#'` (or the `>= 'AGREEMENT#active#…'` range, which is post-filtered by hydration).

The third FB row shape, `AGREEMENT_ACTIVE_LOCK#{schoolId}#{studentId}`, populates **no GSI** — it exists solely for the activation transactWrite's `attribute_not_exists(entityKey)` conditional put (per-student "one active agreement" uniqueness; `EXTERNAL_EXAM_SYMBOL_LOCK` precedent) and is cleared by cancel/supersede + a 30-day-grace DDB TTL backstop.

The fourth FB row shape, `AGREEMENT_TERM_LOCK#{schoolId}#{studentId}#{agreementChainId}` (BH-1.1 / epic §3.6 R11), also populates **no GSI**. It is written ATOMICALLY with an AGREEMENT-priced invoice in one `TransactWriteItems` (`{Put: lock, ConditionExpression: attribute_not_exists(entityKey)}` + `{Put: invoice}`), making the per-term duplicate-billing guard (`assertNoExistingAgreementInvoice`) atomic under CONCURRENT generation — two generations for the same (school, student, chain) can no longer both pass the read-then-put scan and double-bill (the loser's lock put fails its condition → the whole transact rolls back → 409 `AGREEMENT_ACTIVE`, no invoice written). Keyed on the version CHAIN (`versionParentId || agreementId`) so FB-3.6 re-versioning can't re-bill a locked term. Auto-expires via the shared `agreementLockTtl` (`ttl` = effectiveTo + 30-day grace); the read-time guard remains the friendly fast-path. Standard (no-agreement) invoices keep the bare `putItem` (byte-identical golden output). Key builder: `EntityKeyBuilder.agreementTermLock` + `createAgreementTermLockEntity`; pinned by `billing-agreement.entity.spec.ts`.

Key builders: `EntityKeyBuilder.agreement` / `agreementMember` / `agreementActiveLock` + `agreementGsi1sk` / `agreementMemberGsi2sk` in `server/application/microservices/finance/src/common/entities/billing-agreement.entity.ts`; key strings pinned by `billing-agreement.entity.spec.ts` (incl. the TENANT#-prefix invariant on every finance GSI pk).

### **GSI1 overload — Notice (#1779, academics table)**

**No new GSI slot claimed.** The school notice board adds one sort-key prefix on GSI1 under the school partition, and one base-table-only row shape.

Use case: "the school's notices published up to now, newest first" — drives `GET /academics/notices`.

```
Notice row (PK tenantId, SK NOTICE#{schoolId}#{noticeId}):
  gsi1pk = TENANT#{tid}#SCHOOL#{schoolId}
  gsi1sk = NOTICE#{publishAt ?? createdAt}#{noticeId}   (re-keyed when publishAt changes)
```

Readers query `gsi1sk BETWEEN NOTICE#{now-90d} AND NOTICE#{now}~`, so a notice scheduled for later is never read; the manage view queries `BETWEEN NOTICE# AND NOTICE#~`. Both are capped at 10 pages and report `partial`.

The read receipt `NOTICE_READ#{schoolId}#{noticeId}#{userId}` populates **no GSI**: a notice's receipts are one base-table prefix query, and a reader's own receipt is a get by key.

A tag or group notice's audience is base-only rows `NOTICE_AUDIENCE#{schoolId}#{noticeId}#{gen}#{studentId}` (no GSI), one per student reached, written (BatchWrite) before the notice row that names `audienceGen` is saved. A family's check is a batch get by key (notice x child) under the notice's current generation; rows of earlier generations are ignored and pruned after the save. The notice row carries only `audienceGen` and `audienceStudentCount`, so list reads stay small.

Non-pollution: no academics GSI1 consumer reads the school partition without a sort-key condition, and none uses a prefix that `NOTICE#` matches.

### **GSI1 overload — tags and saved groups (#1948, academics table)**

No new GSI. Three base-table prefixes and one GSI1 sort-key prefix:

```
Tag (PK tenantId, SK TAG#{schoolId}#{tagId})                         no GSI
Name claim (PK tenantId, SK TAG_NAME#{schoolId}#{lower-cased name})  no GSI
Hold (PK tenantId, SK TAG_ASSIGN#{schoolId}#{personType}#{personId}#{tagId})
  gsi1pk = TENANT#{tid}#SCHOOL#{schoolId}
  gsi1sk = TAG_ASSIGN#{tagId}#{personId}                              (a tag's holders)
Group (PK tenantId, SK GROUP#{schoolId}#{groupId})                   no GSI
```

A person's tags are a base-table `begins_with` on `TAG_ASSIGN#{schoolId}#{personType}#{personId}#`; a tag's holders are GSI1 `begins_with 'TAG_ASSIGN#{tagId}#'`. `TAG#` is not a prefix of `TAG_ASSIGN#`, and no existing GSI1 sort key starts with `TAG`. Rule groups are resolved on read (the school's `STUDENT#` rows on GSI1, plus the named tags' holders and `SEC_ENROLL#` rosters), so membership is never fanned out into rows. A static group keeps at most 2,000 member ids in its own row (about 80 KB). Key builders: `EntityKeyBuilder.peopleTag` / `peopleTagAssignment` / `peopleGroup` in `academics/src/common/entities/base.entity.ts`; key strings pinned by `people-tags/people-tags.spec.ts`.

### **GSI1 overload — Parent-teacher meetings (#1779, academics table)**

**No new GSI slot claimed.** One sort-key prefix on GSI1 under the school partition, and two base-table-only row shapes.

Use case: "the school's meeting days from a date" — drives `GET /academics/ptm`.

```
Meeting day (PK tenantId, SK PTM#{schoolId}#{ptmId}):
  gsi1pk = TENANT#{tid}#SCHOOL#{schoolId}
  gsi1sk = PTM#{date}#{ptmId}   (re-keyed when the date changes)
```

The list queries `gsi1sk BETWEEN PTM#{from} AND PTM#~` (from defaults to 90 days back), capped at 10 pages with `partial`.

`PTM_SLOT#{schoolId}#{ptmId}#{teacherUserId}#{HH:MM}` and the booking lock `PTM_BOOKING#{schoolId}#{ptmId}#{teacherUserId}#{studentId}` populate **no GSI**: a meeting's slots are one base prefix query (a teacher's, a longer prefix), and the lock exists only for the booking transaction's `attribute_not_exists` (one slot per teacher per child), deleted on cancel. `PTM_SLOT#` and `PTM_BOOKING#` are base sort keys, so `PTM#`-prefixed GSI1 reads never meet them.

Non-pollution: no academics GSI1 consumer reads the school partition without a sort-key condition, and none uses a prefix that `PTM#` matches.

### **GSI1 overload — StudentLeave (#1778, academics table)**

**No new GSI slot claimed.** A guardian's leave request for a student is base-table `STUDENT_LEAVE#{schoolId}#{studentId}#{leaveId}` and, on GSI1, `gsi1pk = TENANT#{tid}#SCHOOL#{sid}` with `gsi1sk = STUDENT_LEAVE#{fromDate}#{leaveId}`. The school's leave queue reads `gsi1sk BETWEEN STUDENT_LEAVE#{from - 30 days} AND STUDENT_LEAVE#{to}~` (a request lasts at most 31 days) and filters overlap and status after the read. Non-pollution: student rows sort as `STUDENT#…`, so no `begins_with 'STUDENT#'` read matches `STUDENT_LEAVE#`.


Each day of a pending or approved request is also claimed as a base-only row `STUDENT_LEAVE_DAY#{schoolId}#{studentId}#{date}` (no GSI), written `attribute_not_exists` in the request's transaction, so two overlapping requests cannot both land; reject and cancel delete the claims in theirs. A request lasts at most 31 days, so the transaction stays at 33 items.

### **GSI1 overload — Guardian forms (#1778, academics table)**

**No new GSI slot claimed.** One sort-key prefix on GSI1 under the school partition, and one base-table-only row shape.

Use case: "the school's forms due from a date" — drives `GET /academics/forms`.

```
Form (PK tenantId, SK FORM#{schoolId}#{formId}):
  gsi1pk = TENANT#{tid}#SCHOOL#{schoolId}   (GSIKeyBuilder.schoolScope)
  gsi1sk = FORM#{dueDate}#{formId}   (re-keyed when the due date changes)
```

The list queries `gsi1sk BETWEEN FORM#{from} AND FORM#~` (from defaults to 90 days back), capped at 10 pages with `partial`.

`FORM_RESPONSE#{schoolId}#{formId}#{studentId}` populates **no GSI**: a form's responses are one base prefix query (paged with `limit` and `cursor`), and "not answered" is the form's audience roster (the school's STUDENT# rows on GSI1, narrowed by grade or classroom) minus that prefix, computed on read. `FORM_RESPONSE#` is a base sort key, and `FORM#`-prefixed base reads never meet it (`FORM#` vs `FORM_`).

Non-pollution: no academics GSI1 consumer reads the school partition without a sort-key condition, and none uses a prefix that `FORM#` matches.

## Next free slot after Sprint D.3 Phase 2

**GSI16.** GSI14 (Sprint A.3) and GSI15 (cost-redesign Sprint 8) are taken; GSI11–GSI12 remain reserved (commented) per the table above; new patterns should use GSI16+ unless the access pattern matches the slot's original intent verbatim.

---

## Adding a new GSI — checklist

1. Read this file. Pick the next free slot (or claim a documented reserved slot only if the access pattern matches).
2. Add the entry to "Claimed in this sprint" above with PK/SK shape + sparseness note + use case.
3. Add the `addGlobalSecondaryIndex(...)` call to `server/lib/tenant-template/ecs-dynamodb.ts` with lowercase `gsiNpk` / `gsiNsk` attribute names. No capacity fields.
4. Update `server/application/microservices/<service>/src/common/entities/<entity>.entity.ts` to populate the new attributes at write time. Default unset for sparse indexes.
5. CDK diff against `tenant-template-stack-basic` should show **only** an `AddGsi` on the data table — no other resource churn. Verify the prior-deploy CFN didn't drift.
6. Deploy via `./scripts/deploy.sh tenant-template-stack-basic prod`. Allow ~5–10 min for DDB to provision + backfill (on-demand tables are quick but not instant).
7. Identity / academics ECR roll picks up the entity-side write changes.

Backfill: existing rows that should now appear in the new index need an explicit backfill script. For sparse indexes claimed for a new feature (like block→dates), there's nothing to backfill — historical rows don't have `blockId` so they're correctly invisible.
