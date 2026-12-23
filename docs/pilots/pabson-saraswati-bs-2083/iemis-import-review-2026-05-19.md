# IEMIS import review: engineering findings (2026-05-19)

Engineering findings from the first IEMIS import review. The operator-side evidence and record-level notes were removed; only the code findings and the engineering items remain.

## Findings (grounded against code)

### Finding 1 — IEMIS XLSX columns dropped at the transform layer (HIGHEST IMPACT)

[`iemis-transform.ts:47-68`](../../../server/application/microservices/academics/src/students/iemis-transform.ts#L47-L68) declares 20 IEMIS columns including `Is Transferred`, `Mother Tongue`, `Disability Type`. The DTO builder at [`lines 240-258`](../../../server/application/microservices/academics/src/students/iemis-transform.ts#L240-L258) writes only `firstName, lastName, dateOfBirth, gender, schoolId, currentGradeLevel, emisStudentId, guardians, contactInfo`. Three IEMIS columns are silently dropped at transformation time.

Additionally:
- `Student.sexDescriptor` is **derivable** from `gender` (`'male'` → `'uri://ed-fi.org/SexDescriptor#Male'`; `'female'` → `'uri://ed-fi.org/SexDescriptor#Female'`) but the transformer doesn't compute it.
- `Student.languageDescriptor` has no IEMIS source column. For PABSON, a tenant-default of `uri://ed-fi.org/LanguageDescriptor#Maithili` (or whichever is the school's `WorkspaceSettings.regional.locale`) would be sensible; or leave it null until UI edit.
- `Student.belowPovertyLine` has no IEMIS source column. Manual UI edit only.
- `Student.scholarshipCategory` (seen in [students.service.s3-7.spec.ts:169](../../../server/application/microservices/academics/src/students/students.service.s3-7.spec.ts#L169)) — no IEMIS column. Manual UI edit only.

**Impact:** IEMIS submission (Phase F sprint C10) needs `sexDescriptor`, `motherTongueDescriptor`, `isTransferred`, `disabilities` populated for IEMIS-compliant CSV output. Today 99% of records are null on these. Either the transformer is extended (5-line change for each mapped column) or the operator must manually edit 200+ records before submission.

**Fix:**

```typescript
// In transformIemisRow, alongside the existing field extractions:
const motherTongueRaw = cleanNullish(row['Mother Tongue']);
const isTransferredRaw = cleanNullish(row['Is Transferred']);
const disabilityRaw = cleanNullish(row['Disability Type']);

// In the DTO build at line 240+:
const dto: CreateStudentDto = {
  firstName, lastName: lastName || firstName,
  dateOfBirth, gender: gender!, schoolId: opts.schoolId,
  currentGradeLevel,
  emisStudentId: emisStudentId!,
  sexDescriptor: gender === 'male'
    ? 'uri://ed-fi.org/SexDescriptor#Male'
    : 'uri://ed-fi.org/SexDescriptor#Female',
  motherTongueDescriptor: motherTongueRaw
    ? mapMotherTongueToEdFi(motherTongueRaw)
    : undefined,
  isTransferred: isTransferredRaw === 'Yes' || isTransferredRaw === 'true',
  disabilities: disabilityRaw && disabilityRaw !== 'None'
    ? [mapDisabilityToEdFi(disabilityRaw)]
    : undefined,
  // ...guardians, contactInfo as before
};
```

Plus the two mappers (`mapMotherTongueToEdFi`, `mapDisabilityToEdFi`) — small lookup tables grounded in the Ed-Fi `LanguageDescriptor` and `DisabilityDescriptor` namespaces.

### Finding 2 — Operator can't see validation warnings

The transformer DOES validate. It warns on:

- Cross-school EMIS ID prefix ([line 131-138](../../../server/application/microservices/academics/src/students/iemis-transform.ts#L131-L138))
- Combined-band `ECD/PPC` placement ([line 188-197](../../../server/application/microservices/academics/src/students/iemis-transform.ts#L188-L197))
- Single-token name → `lastName = firstName` fallback ([line 144-150](../../../server/application/microservices/academics/src/students/iemis-transform.ts#L144-L150))
- Placeholder phone `"123"` ([line 211-213](../../../server/application/microservices/academics/src/students/iemis-transform.ts#L211-L213))

All warnings land in `IemisImportJob.findings[]` in DDB. There is no path to see them after the import UI is closed:

- No LIST endpoint for jobs (engine gap)
- The import UI may show warnings during the polling window — needs frontend audit to confirm — but does NOT show them on revisit / refresh / a new browser tab (warnings live on a job row, not on the Student)
- The Student detail page has no "imported with warnings" indicator
- The IEMIS audit log (`GET /iemis/audit`) doesn't capture import events


**Impact:** Operator silently loses validation findings. The transformer is doing the work; the rest of the stack throws the work away.

**Fix:** ENG-1 below — add the jobs LIST endpoint. Plus a smaller frontend story: surface a per-school "Recent import jobs" widget that links to each job's findings.

## Engineering items

### Engineering — prioritized

| # | Item | Size | Priority | Justification |
|---|---|---|---|---|
| **ENG-1** | **Add `GET /academics/students/import/iemis/jobs?schoolId=…&since=…&limit=…` LIST endpoint.** Returns paginated `IemisImportJob` rows; threeway handoff (Nest controller + `tenant-api-prod.json` + nginx if new prefix — no new prefix in this case). | Small (~80 LOC + tests + route registration) | **High** | Without this, every validation finding is invisible to the operator. An import's findings could not be seen afterwards. This blocks Finding 2 closure and severely limits post-hoc review. |
| **ENG-2** | **Extend `transformIemisRow` to map the 3 dropped columns + derive `sexDescriptor`.** Map `Mother Tongue` → `motherTongueDescriptor`, `Is Transferred` → `isTransferred`, `Disability Type` → `disabilities`. Derive `sexDescriptor` from `gender`. Two small lookup tables for the descriptor URIs (Ed-Fi `LanguageDescriptor` + `DisabilityDescriptor`). Plus a `scripts/backfill-iemis-derived-fields.ts` one-shot to update records imported before the fix. | Small (~150 LOC including spec updates + backfill script) | **High** | Phase F C10 IEMIS submission needs these. Operator-fix path (PATCH on 200+ records) is unreasonable. |
| ENG-3 | **Wire student-import events to operator-facing audit.** Either route academics-side import events through `IemisAuditLogger` so they appear in `GET /iemis/audit`, OR add a `GET /academics/students/imports/recent` per-school history view in AdminWeb / Tenant Operator UI. (Becomes trivial once ENG-1 ships — likely the same endpoint.) | Small | Medium | Operator-facing audit visibility for IEMIS imports. |
| ENG-4 | **Frontend audit: are warnings displayed during the import polling window?** The UI polls the job row every 2s; on terminal state, does it render `findings` and `duplicates`? Audit the import UI in `edforge-saas-frontend/apps/academics/src/.../IemisImport*`. If not displayed prominently, add a "review N findings before closing" affordance. | Small | Medium | Backstop for ENG-1: even if operator forgets to revisit, they should see findings live. |

### Backlog (after Phase D)

| # | Item |
|---|---|
| BL-1 | Janitor Lambda to detect IEMIS import jobs stuck in `running` (in-process worker means an ECS task restart mid-import leaves the job row hung). Mentioned in [`students.controller.ts`](../../../server/application/microservices/academics/src/students/students.controller.ts) as planned post-pilot. |
| BL-2 | XLSX template documented + versioned in `docs/pilots/<archetype>/iemis-xlsx-template-v1.md`. Today the recognized columns are implicit in `IemisRow` interface. A strict template alongside an importer that validates column headers before processing rows would surface XLSX-shape issues at upload time, not 500ms later. |
