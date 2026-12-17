# Year rollover: start the next academic year end to end (#1944)

Status: **plan for owner sign-off (DR-010). No code is written.** Correction 2026-12-16: an earlier draft said no fee copy existed; `copy-year` does, and gap 3 and ROLL-3 are fixed below. Read from `origin/main` on 2026-12-16. "NV" means not verified.

## 1. Goal and deadline
A school rolls from BS 2083 to BS 2084 on Baisakh 1 (about 2027-04-14) in one guided flow, with a dry run first. A school not set up by about Baisakh 21 waits a year, so this gates revenue. The school's own labels and assignments are never changed, only proposed.

## 2. What already exists (verified in source)
| Piece | Where | State |
|---|---|---|
| Year, terms, school week, bell schedules | `POST /schools/:schoolId/academic-years/:yearId/rollover` (`rolloverAcademicYear`, identity `academic-years.service.ts`) | Has `dryRun`; idempotent through deterministic ids and conditional puts; maps BS month and day with month-end clamping; response lists what was created or already existed. |
| Failure partway through year start | `year-start-retry.spec.ts`, issue #1723 (closed) | A retry converges. NV that a failure injected midway is covered for every write below. |
| Public holidays for the new year | Frontend `StartYear.tsx` seeds them after the rollover, per holiday | Written by separate calls from the browser, so a failure is reported as a count (`holidaysFailed`), not resumed server-side. |
| "Start 2084" screen | Frontend `pages/academics-setup/year/StartYear.tsx`, `nextYear.ts` | Shows the server dry run, then makes the year. |
| Promotion | `POST /academics/schools/:schoolId/academic-years/:fromAyId/promote-from` (evaluate, read-only) and `.../promote-from/:targetAyId/commit` | Chunked commit, write-once at the table layer, returns per-enrollment failures for retry. |
| Fee structures to the next year | `POST` fee-structures action `copy-year` (`FeeStructuresService.copyYear`, #1513) | Copies a year's live fees into the target year as **inactive drafts**, with an optional percent price change and an optional id list. A fee already copied (same name and type) is skipped. Returned for review. Not yet reached from the Start screen (NV). |
| Opening balance | `BillingAccount.openingBalance` and the previous-dues runbook | Built for onboarding a school mid-year; NV that it is the right carry-forward for a year change. |

## 3. Gaps (read the code, not yet run)
1. **Calendar days.** Generating the new year's calendar rows is a separate endpoint (`POST academic-years/:yearId/generate-calendar` in `schools/calendar-date.controller.ts`). NV that the Start screen calls it.
2. **Classrooms (sections) and class teachers.** Sections are created one at a time (`POST /academics/sections`). I found no carry-over to the new year. NV whether sections are year-bound.
3. **Fee structures are copied; agreements and assignments are not.** The fee copy exists (above), so what is missing is calling it as one step of the rollover and a review step that turns the drafts on. I found no copy for billing agreements or per-student fee assignments (NV).
4. **Opening dues at year change.** Unpaid dues across the change need a defined carry-forward and a no-double-billing rule. NV.
5. **One report.** The dry run covers year, terms, week and bells only. Promotion, sections and fees have separate dry runs, so no single "everything this will do" report exists.
6. **Undo.** Only retry exists. The issue asks for a rollback or undo window. NV that any exists.
7. **Rehearsal evidence.** The issue asks for two rehearsals on the large generated test tenant (BS 2083 to 2084) and a read-only dry run on the pilot. None is on record.

## 4. Proposal (each step one PR, backend before frontend per DR-028)
- **ROLL-0, audit run (no code, read-only).** Run the existing rollover dry run, the promotion evaluate and the fee reads against the internal test tenant and write a sanitized gap report here. Replaces every "NV" above.
- **ROLL-1, one orchestrated plan.** A read-only `plan` that returns the year, terms, calendar days, holidays, sections proposed, promotion counts per grade, fee structures to copy and opening dues to carry. It writes nothing and reuses the existing dry runs. The response carries counts only; per-student lists (promotion, sections, dues) are paged, and every read is bounded by a ceiling, as the finance list does.
- **ROLL-2, resumable commit.** First, the per-tenant snapshot (#2003) is taken before the first write. The export is not a consistent point in time while the school is writing, so the run starts only after the school is told to pause entry, or from a point-in-time recovery export. The run record also fixes, per step, whether it can be undone (see ROLL-4). A rollover "run" record with per-step status so a failure partway is reported as written and not written, and a retry fills only what is missing. Steps in order: year and terms, calendar days and holidays, sections, fee structures, promotion, dues. A step never edits something the school already set.
- **ROLL-3, fees.** Call the existing `copy-year` as a run step and list the drafts for review; add agreements and student fee assignments only after ROLL-0 shows they are needed. Carry dues once under a stored marker, as a proposal, and refuse to bill twice.
- **ROLL-4, undo window.** Reverse only what the run created and nothing the school has since edited, for a short window after the run. Promotion commit is write-once at the table layer, so undo stops before the promotion step: the run record marks promotion and dues as not undoable, and the undo covers year, terms, calendar days, sections and draft fees only. Refuse once the new year has invoices, payments, marks, attendance, enrollment edits, or a fee structure the school switched on.
- **ROLL-5, frontend.** The Start screen shows the one report, then the run progress, then what was and was not written.
- **ROLL-6, rehearsal.** Two runs on the generated test tenant with a failure injected midway, then a read-only dry run on the pilot. The pilot commit is the owner's yes.

## 5. Constraints that bind this
- Pilot data is read-only for agents; the pilot commit is the owner's approval (Red Line 2).
- New tables or indexes are Tier 2 and go through lane L2 (one data-model and GSI budget). ROLL-2 should store its run record on an existing key pattern, not a new index.
- Route and spec files have one editor (L2). ROLL-1 and ROLL-2 add routes, so they go through L2.
- Any shared-types change goes in the slice's single bump PR.
- Nepali labels and the converter: use only the existing BS converter in shared-types (covers BS 2000 to 2090).

## 6. Decisions (agent default, owner may override)
Taken on 2026-12-16 on the owner's direction to keep moving; any of these can be reversed by a comment on #1944.
1. **Undo window: yes, in V1.** ROLL-4 stays in scope. It reverses only what the run created and nothing the school edited since, and refuses once the new year has invoices or marks.
2. **Dues: propose, never auto-carry.** The run lists unpaid dues per student for the accountant to confirm; it writes none by itself. Pilot money needs the owner's approval (Red Line 2), so this is also the compliant default.
3. **Sections and class teachers: proposals the principal accepts.** Nothing the school set is copied silently.
4. **Rehearsal tenant: the internal test tenant**, read-only first. The pilot is a read-only dry run and its commit is the owner's yes.

_Backend review notes folded in (2026-12-16): undo stops before write-once promotion, wider refusal list, snapshot before commit, paged plan with read ceilings, and the dues confirm is pilot money (Red Line 2), so on the pilot it needs the owner's yes just as the commit does. Name the calendar endpoint's file as `schools/calendar-date.controller.ts`._

## 7. Built (2026-12-17): run record, plan and undo behind `acadYearRollover`

ROLL-1, ROLL-2 and ROLL-4 ship in the identity service, off by default. The flag is the identity runtime flag `acadYearRollover` (SSM, per tenant with `acadYearRollover@tenant:<id>`); while it is off every route below answers 404. Routes sit under `/schools/{schoolId}/academic-years/{yearId}/rollover`, where `yearId` is the year being rolled over, and all need `scheduling:create`.

| Route | What it does |
|---|---|
| `GET plan?archetype=&region=` | Read-only: the year dry run, the seed holidays it would add, the open run if any, and every step with its owner, whether it can be undone and the dry run that previews it. |
| `POST runs` | Starts a run (`entryPausedConfirmed: true` is required; `snapshotRef` is recorded). Runs the year step (year, terms, week, bells) and the holidays step (seed holidays as calendar blocks). One live run per year; a second start is 409 `ROLLOVER_RUN_OPEN` with its id. |
| `GET runs`, `GET runs/{runId}` | The run record: each step's status, counts, errors, and what the run created. |
| `POST runs/{runId}/resume` | Runs the identity steps not yet done. A step that nears the request time limit stops as `pending`; resume finishes it. |
| `PUT runs/{runId}/steps/{step}` | The Start screen reports `sections`, `fees`, `promotion` or `dues` after calling that service (`done`, `failed`, `skipped`, or `undone` for sections and fees). Promotion and dues are final once done. |
| `POST runs/{runId}/undo` | Within 7 days of the start: refuses (409 `ROLLOVER_UNDO_REFUSED`, every reason listed) once promotion or dues ran, sections or fees are not undone, the new year was edited, set current or activated, a new term has exams or marks, the new year has attendance, or the school added terms, holidays or edited days. Otherwise removes only the rows the run made that are still unedited (version 1), audits each removal and frees the year for a new run. |

What is not built yet: the identity service cannot read the academics or finance tables for enrollments, sections or fees, so the plan points the Start screen at their own dry runs instead of folding their counts in; a section carry-over (gap 2) and the dues proposal (ROLL-3) do not exist as endpoints. The undo removes the run's rows outright (not a soft delete) so a later run can write the same deterministic ids again; the audit log keeps each removal.

## 8. Built (2026-12-17): copy classrooms to the new year behind `acadRolloverSections`

Plan gap 2, in the academics service, off by default (academics runtime flag `acadRolloverSections`; 404 `ROLLOVER_SECTIONS_OFF` while off). It reuses `POST /academics/sections` with a `mode`, so no route file changes. Needs `scheduling:create`.

| Call | What it does |
|---|---|
| `?mode=copy-year`, `dryRun: true` (default) | Lists every live classroom of `fromYearId` with its course, grade, letter, capacity and class teacher, and whether `toYearId` already has it (same course and letter). Writes nothing. |
| `?mode=copy-year`, `dryRun: false`, `sections: [{sourceSectionId, keepTeacher}]` | Makes the picked classrooms in the new year through the ordinary create path, so every section rule still runs. The class teacher is copied only when `keepTeacher` is true. Term, timetable, co-teachers and students are never copied. A classroom that already exists comes back under `existing`, so a retry converges; past about 18 seconds the rest come back in `remaining` for the next call. |
| `?mode=copy-year-undo`, `sectionIds` | Retires (soft delete) classrooms of `toYearId` that are still unedited (version 1) and have no students; every other one is listed under `refused` with its reason. |

The Start screen reports the result to the run record as the `sections` step (`done`, or `undone` after the undo).

## 9. Built (2026-12-17): dues proposal (ROLL-3), read-only

`GET /finance/schools/{schoolId}/student-accounts?view=year-dues&academicYear=<label>[&academicYearId=<id>][&limit=&cursor=]` (existing route, `billing:view` plus finance staff). Per student with money still owed on the closing year's invoices (issued, partially paid or overdue): the amount, the invoices behind it, and what the student owes from other years. Most owed first, 100 students a page (500 at most). Past 20,000 open invoices of one status it refuses rather than give short figures.

Decision (agent, 2026-12-17): it writes nothing, and there is no "carry" write. A billing account runs across years and an unpaid invoice stays open on it, so the money already follows the student: the next invoice prints it as balance brought forward and payments settle it oldest first. A separate carry-forward charge would bill it twice. The accountant confirms by reporting the run's `dues` step as done, and the run record is the once-only marker. No runtime flag: the view only reads finance's own table under the existing permission.
