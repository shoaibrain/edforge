# ACADEMICS_CORE_WAVE_1: flag table (after the final cross-cutting review fixes)

Taken from the cross-cutting review's flag-safety table and corrected for the fixes on `acad/wave-1`. The flags-off QA scripts and how to run them are in [wave-1-qa.md](wave-1-qa.md).

## How to read the values

- Every flag below reads SSM `/edforge/core-flags/academics`. The one exception is `acadGradeBandOverlap`, which reads `/edforge/core-flags/identity`.
- The default is `off` for every flag.
- **Since the fix for ACAD-REVIEW-89, `on` and `enforce` mean the same thing for every `acad*` flag.** Both give the full behaviour.
  - All reads go through `academicFlag` / `academicFlagOn` in `libs/common-utils/src/academic-flags.ts`.
  - The runbook step "warn → on" is therefore correct for every flag.
- Any other value reads as `off`, and the service logs one warning per key and value. For example, `ON` or `true` read as `off`.
- Platform Core flags are not affected. `flag()` and `flaggedRefusal` are unchanged.
- For a feature switch (the flags with "—" in the warn column), `warn` behaves exactly like `off`. Flipping to warn is harmless, but it produces no signal.

## The table

The "warn" and "on" columns describe what each mode does.

| Flag | Service | warn | on (= enforce) | Off after on safe? |
|---|---|---|---|---|
| acadStrictDtos | academics | Logs and counts unknown body fields | 400 UNKNOWN_FIELDS | Yes |
| acadSectionClosedLock | academics | Logs and counts writes to a closed classroom | 409 SECTION_CLOSED, plus a SECTION_OPEN condition in the transaction | Yes. Closed status stays; writes are allowed again |
| acadTermCourseLock | academics | Logs and counts TERM_FINALIZED / COURSE_ARCHIVED | 409 | Yes |
| acadSectionWriteScope | academics | Counts out-of-scope classroom writes | 403 SECTION_OUT_OF_SCOPE | Yes |
| acadSectionStaffWrite | academics | Counts would-be grants; still refuses | Grants the write to classroom staff | Yes |
| acadCourseRules | academics | Course warnings and counts; creditType is re-defaulted on a type change | Refuses rule errors | Yes. A rewritten creditType stays |
| acadCourseArchive | academics | — | Archive and unarchive allowed | **No.** An archived course stays archived, and unarchive is refused until the flag is on again |
| acadSectionRules | academics | Counts identifier, staff and clash issues | Refuses | Yes |
| acadEnrollGradeCheck | academics | Counts grade mismatches | 400 | Yes |
| acadEnrollRosterChecks | academics | Counts duplicate-course and time-clash enrolls | 409 | Yes |
| acadExamScoreEnrollment | academics | Counts scores for unknown enrollments | 404 | Yes |
| acadStandardIds | academics | Counts copied `standards[]` | 400 | Yes |
| acadExitReasonCatalog | academics | Counts unknown exit types; **stores the value as given** | 400 for unknown values; **stores the catalog URI** | Yes for reads. **HOLD at warn: see note A** |
| acadImportRepeatedRows | academics | Counts repeated rows | Holds them as `fix` | Yes |
| acadRederiveLetters | academics | Queues and counts re-letterable grades | Rewrites non-final letters | Yes. Rewritten values stay |
| acadPrePrimaryUnjudged | academics | — | ECD/PPC/K are not judged in the overview | Yes (read-time only) |
| acadGradeBandOverlap | identity | Counts overlaps | 400 GRADE_BAND_OVERLAP | Yes |
| acadAuditCoverage | academics | — | Audit rows for marks, attendance, enroll and policy | Yes |
| acadRegisterSections | academics | — | The daily-register designation is used | Yes |
| acadClassworkAttachments | academics | — | Attach, complete, remove | Yes. The list is still readable |
| acadClassworkSchedule | academics | — | `scheduledAt` accepted | Mostly. See note D |
| acadTransferCertificate | academics | — | TC number on exit | Yes |
| acadRollNumbers | academics | — | PUT roll-numbers, at most 98 rolls per request (ACAD-REVIEW-90) | Yes. Rolls stay readable |
| acadStandards | academics | — | Frameworks, standards, alignment, import and migration apply | **Yes, since ACAD-REVIEW-92.** See note C |
| acadSharedContacts | academics | — | Link and edit a shared guardian | Yes. `contactUniqueId` is ignored |
| acadStudentDocuments | academics | — | Add, complete, remove | Yes |
| acadStudentMerge | academics | — (a dry run is always allowed) | Merge, which now also moves documents and TC claims (ACAD-REVIEW-91) | Yes. A merge is permanent |
| acadTestRecords | academics | — | Mark a record (unmark is always allowed) | Yes. **HOLD at off: see note B** |
| acadImportReturningMatch | academics | — | Import re-enrolls leavers | Yes |
| acadStaffMessages | academics | — (dry run and reads are ungated, ACAD-REVIEW-86) | Send | Parked (POL-A2); keep off |
| acadAbsenceTexts | academics | — | Send | Parked (POL-A2); keep off |

## Holds that depend on analytics-stack, which is not deployed this wave

### A. `acadExitReasonCatalog`: do not go past `warn` until analytics-stack deploys with commit 61053c59 or later (ACAD-REVIEW-87)

- At `on`, withdraw, transfer and no-show store the catalog URI, for example `uri://ed-fi.org/ExitWithdrawTypeDescriptor#TransferredToOtherSchool`.
- The analytics report-aggregator in production is `origin/main`'s code. I checked its `academic-status-source.ts` and `transforms.ts`: they are identical to the pre-fix logic, so production does misread URIs. With no promotion decision, it reports every URI-form exit as Dropout, because the namespace contains "withdraw".
- The fix (commit 61053c59) resolves a URI by its catalog code. It is in `server/lib/analytics/**` and reaches production only with analytics-stack.
- **`warn` is safe for Flash II now.** At warn, `checkedExitType` stores the value as given (`return mode === 'enforce' ? entry.uri : value`). It only counts unknown values. No URI is written, so the production reader sees exactly what it sees today.
- Order once analytics deploys: off → warn now, and warn → on only after analytics-stack is deployed from a tip that contains 61053c59.

### B. `acadTestRecords`: keep at `off` until analytics-stack deploys with this wave's `reader.ts` (ACAD-REVIEW-88)

- The only thing that keeps a test record out of the official Flash I/II returns is the `isTestRecord` skip in the analytics report-aggregator reader, which is not deployed.
- The production reader (`origin/main`) has no such filter. I checked that it reads every `ENROLLMENT#<school>#<year>#` row.
- No Academics-side exclusion can cover the official returns without analytics. The returns are built by the analytics Lambda from the raw association rows, and changing those rows to hide a student from the old reader would corrupt the record.
- This flag is a feature switch, so `warn` does nothing. It can sit at warn harmlessly, but it must not reach `on`.
- After `on`, Academics already excludes marked records from the enrolled counts and the monthly report.

## Notes

### C. `acadStandards` off after on (ACAD-REVIEW-92)

- Turning the flag off again no longer breaks ordinary edits. A course, classwork or exam-paper update that resends its stored `learningStandardIds` (compared as a set) saves.
- At off, these are still refused with 409 STANDARDS_DISABLED:
  - a new or changed alignment;
  - ids on a new item;
  - the framework, standard and import routes.
- Clearing an alignment is allowed at off.

### D. `acadClassworkSchedule` off after on

- Publishes that are already queued still fire at off.
- `scheduledAt: null` is refused at off, but setting a status still cancels the schedule.

### E. 8.B04 standards migration (deployer step 1)

- The call is `POST /academics/courses/standards/migrate?schoolId=<school>`. `schoolId` is a **query** parameter; the body takes only `confirm` and `detail`. The 10.B03 repairs, by contrast, take `schoolId` in the body. Both forms are in [wave-1-qa.md](wave-1-qa.md).
- A dry run answers with counts only: `coursesWithCopiedStandards`, `migrated`, `matched`, `notFound` and `ambiguous` (ACAD-REVIEW-93).
- Course ids and codes appear only when the body sets `detail: true`. Do not set `detail: true` for evidence.
