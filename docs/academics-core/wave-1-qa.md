# ACADEMICS_CORE_WAVE_1: production QA runbook (Phase A flags off, Phase B test tenant first)

How to run the QA scripts of the #1523 QA plan on the **internal test tenant**, with every `acad*` flag off. Run them on the non-production environment first, then on production after the human gate.

## Rules for every run

- **Test tenant only.** The scripts write data, labelled `W1QA-<run>`. They refuse to start unless `--confirm-tenant` is the name of the token's tenant, and they refuse a tenant whose answer names a tag other than `internal-dev`.
- **Never committed:** the API URL, tokens, ids and raw output. Pass them as environment variables and arguments only.
- **Evidence:** the report of A2 and A3 holds route templates, statuses, error codes and counts only. It is checked with the `lint:deploy-evidence` patterns before it is written. Write it outside the repo (`--report /tmp/edforge-deploys/…`). Only a summary goes into `docs/deploys/INDEX.md`.
- Exit codes: `0` all checks passed, `1` a check failed, `2` a usage error or a refused guard.

## Environment

| Variable | Used by | Value |
|---|---|---|
| `EDFORGE_API_BASE` | A2, A3 | The API Gateway invoke URL. `API_BASE_URL` is accepted too. |
| `EDFORGE_JWT` | A2, A3 | A TenantAdmin id token of the test tenant. |
| `EDFORGE_TEACHER_JWT` | A2 (optional) | A Teacher id token of the same tenant. It must not be the QA classrooms' teacher. |
| `EDFORGE_ACCOUNTANT_JWT` | A2 (optional) | An Accountant id token of the same tenant. |
| `API_BASE_URL` | A1 suites | The API Gateway invoke URL. Every suite now requires it. |
| `ID_TOKEN`, `AUTH_TOKEN`, `PROD_ADMIN_TOKEN` | A1 suites | Each suite's TenantAdmin token variable, as in the table below. |

A role token that is a TenantAdmin, or that belongs to another tenant, is refused. Without role tokens, the refusal checks are reported as skipped.

## Arguments

| Argument | Meaning |
|---|---|
| `--school <id>` | A school of the test tenant. A2 and A3 change its data: use a QA school if the tenant has one. |
| `--year <id>` | An **active** academic year of that school. |
| `--term <id>` | A term of that year: needed for grades, exams and the overview. |
| `--other-school <id>` | Another school of the same tenant: the cross-school probes and the transfer destination. |
| `--confirm-tenant <name>` | The tenant's name, exactly. |
| `--environment non-prod\|prod` | The label in the report header. Any other value is a usage error. |
| `--teacher <staffId>` | The QA classrooms' teacher of record. By default, the teacher of a classroom the school already has. |
| `--grade <code>` | A grade code from the school's `enabledGradeLevels`. By default, the first grade that is not pre-primary. |
| `--calendar-month <YYYY-MM>` | A2 and `smoke:academics-core`: a month **in the school's own calendar**. On a Bikram Sambat school that is a BS month (2026-11-22 falls in `2083-08`), never the AD month: an AD month on a BS school reads the wrong dates, and the missing-day check fails. Leave it out to derive the month from the calendar system the school-calendar route reports (shared-types `gregorianToBs` for BS). `smoke:academics-core` derives it only when `--year` is given: the month holding today, or for a past or future year the month at its nearest end. |
| `--year-window <YYYY-MM-DD>..<YYYY-MM-DD>` | A3 identity: a free range of at least 14 days that overlaps none of the school's years, for its two fresh 7-day years. |

## A2: the write routes live with no flag

```bash
npm run smoke:academics-wave1-writes -- \
  --school <school> --year <year> --term <term> --other-school <other school> \
  --confirm-tenant <tenant name> --environment prod \
  [--reenroll-year <another active year of the school>] [--merged-student <id>] \
  [--calendar-month <YYYY-MM in the school calendar; derived when absent>] [--attendance-date <YYYY-MM-DD>] \
  --report /tmp/edforge-deploys/wave1-writes.md
```

The run creates 1 course, 2 classrooms (A and B) and 31 students. It then checks each route as follows.

| Area | Routes | Expected |
|---|---|---|
| roster | `POST sections/{id}/students/batch`, `POST …/students/{id}/move`, `GET …/eligible-students` | 30 enrolled. The replay refuses all 30 with `SECTION_STUDENT_ALREADY_ENROLLED`. Of two concurrent moves, one gives 200 and the other 404 or 409. Rosters are 29 and 1, and so are the counters. There is 1 `SECTION_STUDENT_MOVED` row. A's eligible list holds the moved student and none of the 29; B's list holds the 29. |
| grades | `PATCH` and `DELETE grades/assessments/{id}`, `POST grades/unfinalize/bulk` | PATCH changes 5 grades, with 5 `ASSESSMENT_UPDATED` rows, and its replay is idempotent. On a finalized grade, PATCH gives 409 `GRADE_FINALIZED`. Unfinalize reopens 5, with 5 `GRADE_UNFINALIZED` rows, and its replay reopens 0. DELETE changes 5, with 5 `ASSESSMENT_DELETED` rows, and its replay gives 404 `ASSESSMENT_NOT_FOUND`. Each time, the `grades/overview` row for the QA course equals a local recomputation (the overview cache is up to 2 minutes old, so the run waits up to 150 s). |
| attendance | `DELETE section-attendance/{date}/{section}/{student}` | 204, and the record is gone. There is 1 `SECTION_ATTENDANCE_CLEARED` row. The replay gives 404 `SECTION_ATTENDANCE_NOT_FOUND`. With the school-calendar month (given or derived), the monthly report lists classroom A in `missingClassroomDays` for that date only after the clear. |
| lifecycle | `POST sections/{id}/close`, `/reopen` | Close ends all 29 memberships: 1 `SECTION_CLOSED` row and 29 `SECTION_STUDENT_DROPPED` rows. Its replay is 200, with nothing more ended. With flags off, an enroll into the closed classroom is still written. Reopen gives `status: open`, with 1 `SECTION_REOPENED` row, and its replay gives 409 `SECTION_NOT_CLOSED`. **The memberships the close ended stay ended** (ACAD-3.B06): the run enrolls the students again to bring them back. |
| admissions | `POST schools/{s}/years/{y}/admissions`, `POST …/students/{id}/re-enroll` | Admitted, with 1 `STUDENT_ADMITTED` row. The replay with the same `requestId` returns the same student. Re-enrolling into the year the student left gives 409 `REENROLL_SAME_YEAR`. With `--reenroll-year`: re-enrolled, with 1 `STUDENT_REENROLLED` row, and the replay gives 409. A student who has not left gives 409 `STUDENT_NOT_LEFT`. A merged student gives 409 `STUDENT_ALREADY_MERGED`. |
| mappings | `PUT schools/{s}/import-mappings/{source}` | 200, the mapping is listed with 4 columns, and the replay is 200. Another school's list does not show it. `GET students/import/jobs` gives 200. |
| curriculum | `PUT grade-level-rules/local-subject` | 200. `GET grade-level-rules` shows the QA course at version + 1. There is 1 `CURRICULUM_LOCAL_SUBJECT_REPLACED` row. The stale-version replay gives 409 `VERSION_CONFLICT`. The school's own setting is restored. |
| families | `POST schools/{s}/sibling-dismissals` | 201, and the dismissal is listed. The replay returns the same dismissal. With FamilyGroups off, the area is skipped. |

For every route:
- a Teacher or Accountant token gives 403;
- another school's id gives 403 or 404 (400 or 409 where the route checks the body first);
- the audit row is counted with `GET /academics/audit?schoolId=&action=&from=<run start>`.

Two kinds of row are not checked:
- Rows that need `acadAuditCoverage`, such as `SECTION_STUDENT_ENROLLED`, are reported as skipped.
- Routes that write no audit row by design (import mappings, sibling dismissals) are also reported as skipped.

**Cleanup.** At the end, the run closes and deletes its classrooms and course, and withdraws its students. Import mappings, sibling dismissals and audit rows have no delete route, so they stay.

## A3: changed behaviour on existing routes

```bash
npm run smoke:academics-wave1-behaviour -- \
  --school <school> --year <year> --term <term> --other-school <other school> \
  --confirm-tenant <tenant name> --environment prod --allow-default-policy-switch \
  [--only results,exits,identity,overview] [--exam-grade <code>] [--allow-shared-grade] \
  [--snapshot-card <cardId> --snapshot-enrollment <enrollmentId>] [--wait-ms 300000] \
  [--year-window <YYYY-MM-DD>..<YYYY-MM-DD>] \
  --report /tmp/edforge-deploys/wave1-behaviour.md
```

| Area | What it does | Expected |
|---|---|---|
| results | Two QA policies are made the school default in turn: A 90–100, B 80–89, C 40–79, E 0–39, one `nearest` and one `up`. For each, it creates a fresh exam scoped to a grade with no other students, a fresh course, and the scores 89.5, 79.99 and 89.991. Then it closes the exam and waits for the cards. | 101 is refused with 400 `SCORE_EXCEEDS_MAX`. Under `nearest`: B 89.5, C 79.99, B 89.99. Under `up`: B 89.5, C 79.99, **A 90**. The oracle is shared-types `letterBandFor` and `roundPercent`. A card issued before the run is byte-identical afterwards. The school default policy is restored, and the QA policies are deactivated. |
| exits | Withdraw, transfer (to `--other-school`) and no-show. | Each gives 2xx: the year enrollment has ended, and exactly 1 exit audit row exists. A withdraw also moves the STUDENT row, and a transfer opens the destination enrollment. Of two concurrent exits of one student, any pair of withdraw, transfer and no-show, exactly one succeeds (ACAD-QA-1). The other gives 409 `ENROLLMENT_CHANGED` / `STUDENT_CHANGED`, or 400 once the first has committed. There is still exactly one exit row. A missing student gives 404. |
| identity | Two fresh years, two fresh calendars of one of those years, and two fresh bell schedules. It sends parallel claims for each. | Each claim gives 2xx or 409 `SINGLE_HOLDER_CONTENDED`, and exactly one holder remains. No lock row is listed. The school's current year and default bell schedule are restored. |
| overview | A fresh classroom with 6 students and 2 assessments. | The `grades/overview` row for the classroom's course equals the local recomputation. |

**Notes on A3:**
- If every enabled grade has students, the results area fails. In that case, pass `--exam-grade` together with `--allow-shared-grade`, and accept that those students get cards for the QA exam.
- The far-future years go in the first free 7-day gaps from five years ahead up to 2034-03-01, gaps between existing years included. When none is free, the area fails with a message naming `--year-window`: pass a free range of at least 14 days. The years have no delete route.
- The current year switches to a QA year for a few seconds before it is restored.

**Expected finding:** the code on the branch suggests that `roundingRule=up` is not applied to the card. `result-batch/handler.ts` builds the policy for `aggregateTermResults` without `roundingRule`, so the card follows `nearest`. If that is so, the 89.991 card under `up` fails with the note "follows nearest: the policy rounding rule was not applied", and that one check is a defect against `wave-1-flags-off-changes.md` item 1.

## A1: the older suites, brought up to the current contracts

| Suite | Run | Writes |
|---|---|---|
| `academics-full-flow` | `ID_TOKEN=… API_BASE_URL=… npx ts-node scripts/smoke-tests/academics-full-flow.ts` | a new school (with a 9-digit `emisSchoolCode`) |
| `academics-sp1-flow` | `ID_TOKEN=… API_BASE_URL=… npm run smoke:academics-sp1` | a new school |
| `academics-sp3-sp4-flow` | `ID_TOKEN=… API_BASE_URL=… npx ts-node scripts/smoke-tests/academics-sp3-sp4-flow.ts` | a new school |
| `golden-thread-flow` | `ID_TOKEN=… SCHOOL_ID=<school> API_BASE_URL=… npx ts-node scripts/smoke-tests/golden-thread-flow.ts` | a 70-day year after the school's other years (the current year is restored), and courses and students with the school's grade codes |
| `classrooms-e2e` | `AUTH_TOKEN=… SCHOOL_ID=… [SECTION_ID=…] API_BASE_URL=… npx ts-node scripts/smoke-tests/classrooms-e2e.ts` | classwork in one classroom (deleted) |
| `pilot-exam-flow` | `PROD_ADMIN_TOKEN=… TENANT_ID=… SCHOOL_ID=… ACADEMIC_YEAR_ID=… TERM_ID=… API_BASE_URL=… npx ts-node --compiler-options '{"module":"commonjs"}' scripts/smoke-tests/pilot-exam-flow.ts` | 1 exam with `gradeLevels`. If no course teaches that grade in the school's spelling, it creates 2 fixture courses and deletes them. |
| `pilot-result-card-publish` | same variables, `scripts/smoke-tests/pilot-result-card-publish.ts` | 1 exam at the grade with the most enrollments, and its result cards |
| `nepal-school-e2e` | `ID_TOKEN=… API_BASE_URL=… npx ts-node scripts/smoke-tests/nepal-school-e2e.ts` | a new school (deleted) |
| `identity-service-flow` | `ID_TOKEN=… API_BASE_URL=… npm run smoke:identity [-- --create-users]` | new schools; users only with `--create-users` |
| `parent-portal-smoke` | `ID_TOKEN=<Parent id token> API_BASE_URL=… npx ts-node scripts/smoke-tests/parent-portal-smoke.ts` | nothing |

Every school-creating suite sends a fresh 9-digit `emisSchoolCode`, the width identity requires of a PABSON school (`EMIS_CODE_INVALID_WIDTH` otherwise). It starts with 9, is random per run and distinct per school, because identity refuses a code any school of any tenant holds.

`identity-service-flow` creates no user unless `--create-users` is passed: a user is a Cognito user with an invite email. Without it, steps 4.1, 4.2, 4.3 and 4.16 are skipped, the steps that need those users skip too, and the summary prints the count. With it, the addresses are SES mailbox simulator addresses (`success+<label>@simulator.amazonses.com`), which accept the invite and never bounce. At the end, even after a module fails, the run disables each user it created through the API's soft delete (`DELETE /users/:id`); the disabled Cognito users and their USER rows stay.

**Pass means:** each suite runs past the contract steps that stopped it before (school create, grading policy, exam create, exam course, scores, 204 bodies). A remaining failure is either a §2c change, which must be named, or a defect.

## Fix guardrails (Ed-Fi data model)

Every fix to Wave 1, and every Wave 2 ticket, is checked against these rules before it is written. Its PR states which rules apply.

1. **An association is the record of a relationship, and it has one lifecycle.** StudentSchoolAssociation (the enrollment row) and StudentSectionAssociation hold entry and exit as attributes of the association: `entryDate`, `exitWithdrawDate`, `exitWithdrawTypeDescriptor`. An association is entered once and exited at most once. Every change to its state is one conditional transition on that row, active to exited, with the observed state and version in the condition, never several code paths with different guards.
2. **History is appended, never overwritten.** A transfer exits one association and creates a new one at the target school. A re-entry creates a new association and does not rewrite the old one, so the same-year re-entry gap is a data-model decision, not a patch. Corrections are audited, explicit transitions.
3. **One guard per row, everywhere.** Every writer of a row uses the same optimistic token: the `version` it read, plus the lifecycle state where a transition depends on it. Every write bumps `version`. Student, staff, user and role rows follow this through `versionGuardIfOn`; association rows follow it too.
4. **Exit types are descriptors, not code branches.** Withdraw, transfer, no-show, graduation and dropout differ only by `exitWithdrawTypeDescriptor`, from the catalog, and by their side effects (the new association, the TC claim, portal access). The transition itself is shared.
5. **Uniqueness and identity are enforced by keys, not reads.** Use claim rows or key design (EMIS id, TC number, roll number, single holder), never check-then-write.
6. **Every write is audited in the same transaction (ADR-07), idempotent on retry, and covered by a DynamoDB Local spec**, including the concurrent case whenever two staff can act on the same row.
7. **Scale.** No unbounded fan-out per request: reads are paged, transactions stay within 100 items, and counts come from keyed rows or paged reads. School-first labels stay the truth; canonical Ed-Fi descriptors are projected only at reporting.

## Promotion and the year-end close

**The order is promote, then close.** The close graduates every `enrolled` association in the year with the descriptor `End of school year`, and an association that has ended takes no promotion decision. The close does not refuse when some associations have no decision; it logs one line with the count (`Year-end closure: <n> of <closed> closed associations had no promotion decision`).

The preview (`promote-from`) lists ended associations in `endedEnrollments`, each with the commit's reason, and evaluates only the rest. The commit decides each row from its status, read consistently by key:

| Status before | Decision | Result | Operator sees |
|---|---|---|---|
| `enrolled`, `active` | `promoted`, `conditional`, `retained` | Allowed. The decision is written under the status and version guard. `promoted` and `conditional` open the next-year `provisional` association. | — |
| `enrolled`, `active` | `graduated`, `withdrawn`, `transferred_out` | Allowed. The shared exit transition, with its audit row. `withdrawn` and `transferred_out` also end the student's classrooms; `graduated` leaves them, as the close does. | — |
| `pending`, `suspended`, `provisional` | any | Allowed, as on main. The same writes as above. | — |
| no status (a row written before statuses were stored) | any | Allowed, as on main. The guard is that the row still has no status. | — |
| `graduated` by the year-end close | any | Refused per row. Nothing is written. | `the enrollment has already ended (graduated); promote before closing the year` |
| `graduated` (by promotion), `withdrawn`, `transferred`, `expelled`, `completed` | any | Refused per row. Nothing is written. | `the enrollment has already ended (<status>); a promotion decision needs an enrollment that has not ended` |
| an allowed row that changed after it was read, or already has a decision | any | Refused per row at the write; the other rows in the chunk commit on the retry. | `the enrollment changed meanwhile or already has a decision; reload and retry` |
| an allowed row whose student already has a next-year association | `promoted`, `conditional` | Refused per row at the write. The decision is not written. | `the student already has an enrollment in the target year; retrying will not help` |

`completed` is a terminal status that nothing writes to an enrollment today; it is treated as ended. Main accepted a non-exit decision on it.

`chunksSucceeded` counts the chunks whose every decision committed. A chunk with a refused row is not counted; its committed rows are in `committedCount` and its refused rows in `failures`.

## Dry runs and repairs (deployer step 1)

The standards migration takes `schoolId` as a **query** parameter. Its body takes only `confirm` and `detail`:

```bash
curl -sS -X POST "$EDFORGE_API_BASE/academics/courses/standards/migrate?schoolId=<school>" \
  -H "Authorization: Bearer $EDFORGE_JWT" -H 'Content-Type: application/json' \
  -d '{}'                       # dry run: counts only; never send "detail": true for evidence
```

A body with `schoolId` and no query parameter is refused with 400 `schoolId Required`. The apply is `-d '{"confirm": true}'`, and it needs `acadStandards` on.

The repairs take `schoolId` in the **body**:

```bash
curl -sS -X POST "$EDFORGE_API_BASE/academics/repairs/section-counters" \
  -H "Authorization: Bearer $EDFORGE_JWT" -H 'Content-Type: application/json' \
  -d '{"schoolId": "<school>"}'  # dry run; likewise grade-mismatch, duplicates, exam-score-students
```

An apply adds `"apply": true, "confirm": true`, plus the chosen items where the repair asks for them. It runs on internal-dev-tagged tenants only, and only with the owner's go.

## What the scripts cannot cover

- **Anything that needs a flag on.** That is Phase B, below: a per-tenant key switches the flag on for the test tenant alone.
- **A merged student**, unless one is given: a merge needs `acadStudentMerge`.
- **The card letter for more than 100%:** a score above `maxMarks` cannot be entered.
- **The STUDENT version bump on an exit:** no response carries it.
- **A deterministic 409** on concurrent exits: the second call often arrives after the first has committed, and then gives 400.
- **Pilot data:** the scripts write, so they never run on the pilot. A7 (read-only) uses `smoke:academics-core`.
- **The role matrix beyond a 403** (A5), because it needs the persona tokens.

## Phase B: one sprint's flags on, test tenant first

Phase B uses the per-tenant override described in [wave-1-flags.md](wave-1-flags.md#per-tenant-override): key format, the 60 s cache, compact JSON, and the no-opt-out, rollback and removal rules. It starts only after the code that honours tenant keys is deployed. Take one sprint at a time, in the order of the flag table, and for each flag of the sprint:

1. **Tenant `on` on the test tenant.** Add `<flag>@tenant:<test-tenant-id>: on` to the flag's parameter (`identity` for `acadGradeBandOverlap`), and wait 60 s.
   - On the first key ever written, confirm the code is live and the id is right: see "Writing a key". After that, confirm one visible behaviour of the sprint's flag on the test tenant.
   - Run the sprint's e2e and QA scripts on the test tenant, with the same rules as Phase A (test tenant only, nothing identifying committed).
   - If a check fails, remove the tenant key and stop. Check the "Off after on safe?" column first; for a flag marked **No**, undo the QA data that depends on it while the key is still on (for `acadCourseArchive`, unarchive the QA courses).
2. **Global `warn`** for at least 1 school day, with the tenant key still `on`. Watch the flag's metric and logs. For a feature switch (no warn column), `warn` is the same as `off` and produces no signal; it is still a harmless step.
3. **Global `on`.** Honour the holds in wave-1-flags.md (A: `acadExitReasonCatalog` stays at `warn`; B: `acadTestRecords` stays `off`) until their condition is met.
4. **Remove the tenant key.** With the global value now `on`, this changes nothing for the test tenant.
   - **Exception: the two held flags.** `acadExitReasonCatalog` (global at most `warn`) and `acadTestRecords` (global `off`) do not reach a global `on` in this wave. Removing their tenant key returns the test tenant to the lower global value. Both are safe to turn off after on (see the flag table), so the removal is safe, but it is a real change for the test tenant.

Never leave a tenant key at `off` or `warn` under a higher global value, and remove every tenant key before any rollback to older code. The evidence for a step names the flag, the step and the result, never the tenant id.
