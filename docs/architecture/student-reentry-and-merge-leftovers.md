# Same-year re-entry and student-merge leftovers (#1479)

Status: design, 2026-12-17. Lane G. Reviewer: R3.
Routed from the Academics Core backlog #1479 ("design decision first, then the academics students owner").
Code is built later by the owner of `academics/src/enrollment/**` and `academics/src/students/student-merge*`.

## Part A. Same-year re-entry

### A1. Problem

A StudentSchoolAssociation (`Enrollment`) is stored at `ENROLLMENT#{schoolId}#{yearId}#{studentId}`.
The key has no entry date, so a child who leaves in Shrawan and comes back in Poush of the same year cannot get a second association.
Both create paths refuse it today: `POST /academics/enrollments` (409 "Re-enrollment in the same academic year is not supported") and the returning-student path (409 `REENROLL_SAME_YEAR`) in `academics/src/enrollment/enrollment.service.ts`.
Schools work around it by not recording the withdrawal, which makes attendance, fee billing and IEMIS counts wrong for the gap.

Ed-Fi's StudentSchoolAssociation key includes `entryDate`, so two stints in one year are two associations.

### A2. Options

| Option | What changes | Cost |
|---|---|---|
| A. New key with the entry date (`ENROLLMENT#{school}#{year}#{student}#{entryDate}`) | Every `getItem` on the enrollment key becomes a prefix query | Many readers (attendance, sections, rollover, finance enrolment notices, active-student count, IEMIS) and a data migration of every existing row |
| **B. Reopen the same row and keep the earlier stint as history** | The row gains `stints[]` (each `{ entryDate, exitWithdrawDate, exitWithdrawType, enrollmentId }`); top-level dates describe the current stint | No key change, no migration, readers of "is this child enrolled now" are unchanged |
| C. A second row under a suffix key only for re-entries | Two shapes of the same thing | Every reader must learn both shapes; worst of both |

### A3. Decision: option B, reopen with stint history

Reason: the current-stint readers are the hot path and stay untouched; only readers that count days across the year need the history, and there are few of them.

Rules:
1. Re-entry is allowed only when the existing row is `withdrawn` or `transferred` with an `exitWithdrawDate` before the new `entryDate`, in the same school and year. `graduated`, `expelled` and `completed` stay refused.
2. One conditional update moves the current dates into `stints[]`, sets `status: enrolled` and the new `entryDate`, keeps the same `enrollmentId`, clears the exit fields, and bumps `version` (condition: status and version as read). The student row update and the audit row (`STUDENT_REENTERED`, before/after of the dates only) go in the same transaction, like the returning-student path.
3. **`enrollmentId` stays stable across stints.** Each stint gets its own `stintId` inside `stints[]`, and the row carries `currentStintId`. Reason: other rows point at `enrollmentId` and a new id would orphan them: rows on GSI2 under `enrollment#{enrollmentId}` (read by the merge sweep), a later year's `priorEnrollmentId` and its sparse GSI10 key (`gsi10pk = prior-enrollment#{priorEnrollmentId}`, `gsi10sk = ENROLLMENT#{yearId}#{enrollmentId}`, present only on promoted rows), and finance records that keep the `enrollmentId` from the enrollment-completed event. None of them changes.
4. Section memberships are not restored. The school places the child again (the withdrawal ended them, and the classroom may have changed).
5. Finance: the enrollment-completed event is published again with the same `enrollmentId`, the new `entryDate` and the `stintId`; billing starts from the new entry date under the existing pro-rate rules. Lane A checks that an agreement ended at withdrawal is not silently revived (it must be a new agreement or an explicit resume).
6. Day-counting readers use stints: the active-student count (`enrollment/active-students.ts`, latest stint only, so unchanged), monthly attendance percentages and the IEMIS days-enrolled column must treat the gap as not enrolled. The PR lists every reader of `exitWithdrawDate` (8 non-spec files on `12f102f`) and states for each whether it changes.
7. Ed-Fi read: one StudentSchoolAssociation per stint, each with its own `entryDate`.
8. Behind a flag `acadSameYearReentry`, off; when off the current 409s stay.

## Part B. Leftovers after a student merge

### B1. Problem

`StudentMergeService` (`academics/src/students/student-merge.service.ts`) moves the rows it finds under the duplicate's GSI2 partitions (bare `studentId`, `student#{id}`, the attendance key) and its document prefix, in one transaction.
Base-table rows found only by key prefix are not read, so these are left naming the duplicate:

| Left behind | Key | Why it matters |
|---|---|---|
| Relationships | `STUDENT_CONTACT#{studentId}#{contactId}` | The survivor's people list and the contact's "children" read drift (`guardians[]` is merged, the associations are not) |
| Guardian consent | `GUARDIAN_CONSENT#{studentId}#...` and `_EVENT#` | Consent evidence stays on a record nobody opens |
| SMS consent | `MESSAGE_CONSENT#{studentId}#...` | Texts stop for a family that consented |
| Portal links | `GUARDIAN_LINK#{userId}#{studentId}` | A parent keeps seeing the inactive duplicate, or loses the child |
| Monthly attendance aggregates | `MONTHLY_ATTEND#{school}#{month}#{studentId}` | Listed in #1479, but on `12f102f` nothing writes these rows (only the key builder and the school purge name them), so there is nothing to move today. The registry entry is `recompute` so a future writer is covered |
| IEMIS staging rows | import job rows | Short-lived import evidence |
| Finance rows | finance table, keyed by `studentId` | Accounts, invoices, payments and agreements stay on the duplicate |
| Rows of newer modules | library, transport, residential, leave, tags, notices receipts and others added since 5.B06 | Unknown until each module is checked |

### B2. Decision: a merge registry, like the deprovision/export/retention rule

Every student-keyed row type declares what a merge does with it, in one registry file next to the merge (`students/student-merge-registry.ts`).
A spec fails when a key builder that takes a `studentId` has no registry entry, the same way plan rule 15 is enforced for deprovisioner, export and retention.

| Action | Used for | Rule |
|---|---|---|
| `move` | relationships, consents, consent events, message consent, documents, module rows that describe the child | Rewrite the key and attributes from the duplicate to the survivor, conditional on the row unchanged since read; skip a row whose target key already exists and report it |
| `relink` | portal links | Delete the duplicate's link; create the survivor's link only when the same `contactId` is on the survivor with portal access; otherwise report "provision again" |
| `recompute` | derived rows (monthly attendance aggregates once a writer exists) | Delete the duplicate's rows and have their writer rebuild the survivor's affected periods; a derived row with no writer needs no work |
| `keep` | IEMIS staging rows, audit rows, issued-certificate serials | Leave them; they are history of what happened to that id. The duplicate row's `mergedIntoStudentId` resolves them |
| `finance` | everything in the finance table | See B3 |

Size: a merge that needs more than one transaction (the current cap is 48 moved rows) runs as a background job with per-row conditional writes and a resumable cursor, using the existing jobs queue. The duplicate is marked `inactive` with `mergedIntoStudentId` first, so no new writes land on it while the job runs.

### B3. Finance: never rewrite books, alias instead

Finance rows are financial records kept 7 years (decision D-12), so the merge never rewrites them.

1. The merge is **refused** while the duplicate has an open balance, an unallocated payment or a live agreement (one finance read over API-B with the caller's token, fail-closed). The accountant settles the balance first with the existing payment, credit-note and refund paths; finance has no balance-transfer path today, and none is added here. Code `MERGE_FINANCE_OPEN`.
2. After the merge, finance records an alias (`STUDENT_ALIAS#{duplicateId}` → survivor). Today `STUDENT_MERGED` is only an audit action, not an event, so the merge also publishes a `student.merged` event on the existing academics event path, and finance consumes it. The survivor's statement and account history read both ids, labelled "from merged record".
3. No new cross-service IAM: academics asks finance over API-B; finance writes its own alias row.

### B4. Order of work

1. Registry file and the spec that lists unregistered student-keyed builders (no behaviour change).
2. `move` and `relink` for relationships, consents and links, inside the current transaction when it fits.
3. `recompute` entries (no work until a derived-row writer exists).
4. Finance refusal (academics side) and the alias (Lane A).
5. Background job for large merges.

The `acadStudentMerge` flag already gates merges (default off); items 2 to 5 ship under it.

## Review

R3 verdict at c3d16a8: not safe to merge, one design fix (rule A3.3 minted a new `enrollmentId` and misread GSI10). Fixed in this commit: `enrollmentId` stays stable and stints carry their own `stintId`.
