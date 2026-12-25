# 2. Academics Core Wave 1

**Status:** merged to `main` (#1523, `9a16e0f7`) and deployed to production, with **every `acad*` flag off**. The flags flip S1→S10 after the backend freeze, one sprint at a time, test tenant first; S9 stays off. Use the flag table in §1 to see what each screen must handle **before** its flag flips. Some contract changes apply now, with every flag off: see §3.


**Scope.** Wave 1 merged as `9a16e0f7` (#1523). The diff against `9a16e0f7^1` is 456 files, +60,187/−6,507. The tracker (#1279, 2026-11-22) says `main` matches prod and the backend is frozen for 1–2 days: no deploys, no flag flips. Every `acad*` SSM key is absent, so every flag reads `off`. The per-tenant override (`<flag>@tenant:<id>`) is already in the code at `libs/common-utils/src/academic-flags.ts:62-84`.

**Path prefixes.**
- **A** = `server/application/microservices/academics/src`
- **I** = `server/application/microservices/identity/src`
- **ST** = `packages/shared-types/src/schemas`
- **API** = `server/lib/tenant-api-prod.json`

Controller line numbers point at the route decorator.

**Docs.** There is no `docs/academics/` folder. The docs are in `docs/academics-core/`:
- `wave-1-flags.md` (flag table and holds);
- `wave-1-flags-off-changes.md` (what changes with flags off; accepted by the owner, with 2 corrections);
- `wave-1-qa.md`;
- `decisions.md` (POL-A1, A3, A4, A5 and A6 signed; A2 parked);
- `BACKEND_AGENT_HANDOFF.md`, the doc added by #1280.

**Routes.**
- +80 operations in API, none removed. Line numbers are listed per area below.
- `server/lib/route-map.json:24` adds one prefix: `"messages"` → `academicsFn`.

**shared-types.**
- `packages/shared-types/package.json:3` = **0.106.0**. It is built but **not published**. The owner publishes it (2FA) when the frontend needs it.
- It is cut from 0.105.1 and folds in the 0.106–0.118 sprint work.
- A caret on 0.x does not cross minors, so the UI must pin **`^0.106.0`**.
- `@aibrains/pdf-renderer` 0.13.0 depends on it and publishes after it.

## 0. Cross-cutting contract

**Error envelope** (`server/application/libs/exceptions/src/global-exception.filter.ts:143-157`, unchanged in the wave):
- Shape: `{ statusCode, errorCode, code?, message, errors?, details, …domain, timestamp, requestId, path }`.
- `meta` is not an envelope key, so it is forwarded at the **top level**. Read `body.meta`.
- Wave 1 services throw `{ code, message, meta }`. **Switch on `code`, never on `message`.** Many refusals that used to be message-only now carry a `code`.

**Zod body failures:**
- 400, with `errors[] { path[], message, code }` and `details.validationErrors[] { path: 'a.b', message, code }`.
- A custom issue can lift a domain `code` into the envelope (`zodIssueDomainCode`, filter `:27-31`).

**Strict bodies.** `@StrictBody` is at `A/common/dto/strict-body.ts:54-80`.
- **Unknown fields:**
  - off: stripped silently;
  - warn: counted;
  - on: 400 `UNKNOWN_FIELDS`, with `meta.fields[] { field, message }`.
- **Required fields and formats are enforced in every mode.** The global `ZodValidationPipe` validates the new `*DtoZ` classes (`A/common/dto/zod-dtos.ts`, end of file), and this is not gated by any flag (ACAD-REVIEW-6, open on #1479).
- Bodies now validated: grading-policy create/PATCH, `grades/record` (single and bulk), `finalize/bulk`, `unfinalize/bulk`, the assessment PATCH, section-attendance create/bulk/PATCH, classwork item/topic create/PATCH/reorder, and the school attendance bodies. `.uuid()` ids are enforced on classwork and section attendance.

**Paging conventions:**
- Wrapped lists: `{ items, lastEvaluatedKey?, hasMore, total?, partial? }`. `lastEvaluatedKey` is an opaque cursor; send it back as `cursor`.
- `partial: true` means the read budget ran out, so continue from the cursor.
- Some lists are `{ items }` only, with no paging. The areas below say which.

## 1. Flag register (`libs/common-utils/src/academic-flags.ts`)

**How modes read:**
- `on` and `enforce` both give the full behaviour (`:52-60`).
- Any other value, `ON` and `true` included, reads `off`.
- For a feature switch (marked "feature" below), `warn` = `off`.
- The SSM parameter is `/edforge/core-flags/academics`. `acadGradeBandOverlap` lives in `/edforge/core-flags/identity`.
- A flip reaches every tenant within about 60 s (cache).

**Flip order:** S1 → S10, one sprint at a time, test tenant first through the per-tenant key. **S9 stays off.**

**Holds:**
- `acadExitReasonCatalog` stays at or below `warn` until `analytics-stack` deploys with `61053c59`.
- `acadTestRecords` stays `off` until the same deploy.
- `acadCourseArchive` is the only flag that is not safe to turn off after `on`: archived courses stay archived.

| Flag (line) | Sprint | Kind | What `on` does | Before the flip, the UI must… |
|---|---|---|---|---|
| acadStrictDtos (:13) | S1 | refusal | 400 `UNKNOWN_FIELDS` | Send only schema fields on every academic write; surface `meta.fields` |
| acadSectionWriteScope (:16) | S1 | refusal | 403 `SECTION_OUT_OF_SCOPE` on classwork and section-attendance writes outside scope | Hide write controls for classrooms outside the user's scope; handle 403 |
| acadPrePrimaryUnjudged (:28) | S1 | feature | ECD, PPC and K/KG not judged pass/fail in the grade overview | Show pre-primary as "not judged", not as a fail. Waits on ACAD-REVIEW-8 |
| acadCourseRules (:18) | S2 | refusal | Course rule errors refused (400/409); `creditType` re-defaulted on a type change | Call `POST /courses/validate` while the form is filled; render `errors[]`/`warnings[]` by `field` |
| acadEnrollGradeCheck (:21) | S2 | refusal | 400 `SECTION_STUDENT_GRADE_NOT_IN_COURSE` (`meta { studentGrade, courseGrades }`) | Filter the enroll picker by grade (use `eligible-students`) |
| acadGradeBandOverlap (:43, **identity**) | S2 | refusal | 400 `GRADE_BAND_OVERLAP` (`meta.overlaps`) | Show a confirm step; resend `PATCH /schools/:id/grade-levels` with `confirmBandOverlap: true`. Caveat: `PATCH /schools/:id` never confirms (`I/schools/schools.service.ts:831`, `confirmed=false`), so edit grades through `/grade-levels` only |
| acadCourseArchive (:19) | S2 | feature | `PATCH /courses/:id {archived}` allowed | **Not reversible.** Ship the archive/unarchive UI and the archived filter first. Until then, never send `archived` (see §3) |
| acadSectionRules (:20) | S3 | refusal | Teacher and room clash, case-insensitive identifier, legacy staff duplicates refused | Use `/sections/check` and `/availability` live in the form |
| acadEnrollRosterChecks (:22) | S3 | refusal | 409 `SECTION_COURSE_ALREADY_TAKEN` / `SECTION_STUDENT_CLASH` on enroll, batch, move | Show per-row reasons; use `eligible-students` |
| acadSectionClosedLock (:14) | S3 | refusal | 409 `SECTION_CLOSED` on every write to a closed classroom | **Must reach `on` before the UI ships a Close button.** #1532 must be fixed first. Make closed classrooms read-only |
| acadSectionStaffWrite (:17) | S4 | feature-ish (warn still refuses) | Classroom staff may write classwork, marks and section attendance without the role permission | Show write controls to classroom staff; handle 403 `GRADE_OTHER_SECTION` and 403 `SECTION_STUDENT_NOT_ENROLLED`. Waits on the Teacher/VicePrincipal role default (#1476) |
| acadTermCourseLock (:15) | S4 | refusal | 409 `TERM_FINALIZED` (grade and classwork writes in a finalized classroom term); 409 `COURSE_ARCHIVED` (new classroom or offering of an archived course) | Lock gradebook columns after finalize; offer "Unfinalize". #1532 first |
| acadRederiveLetters (:27) | S4 | rewrite | Non-final letters rewritten after a policy change (not reversible) | Warn on a policy save that letters will be re-derived |
| acadRollNumbers (:34) | S5 | feature | `PUT /sections/:id/roll-numbers` | Before `on`, handle 409 `ROLL_NUMBERS_DISABLED`; at most 98 rolls per request |
| acadExitReasonCatalog (:25) | S5 | refusal **HOLD ≤ warn** | 400 `EXIT_REASON_UNKNOWN`; stores the catalog URI | Pick the exit type from the ExitWithdrawTypeDescriptor catalog, not free text |
| acadTestRecords (:39) | S5 | feature **HOLD off** | `PUT /students/:id/test-record` (mark) | Handle 409 `TEST_RECORDS_DISABLED`. Unmark is always allowed |
| acadStudentMerge (:38) | S5 | feature | `POST /students/:id/merge` (dry run always allowed) | Before `on`, handle 409 `STUDENT_MERGE_DISABLED`. A merge is permanent, so show the dry-run result first |
| acadSharedContacts (:36) | S6 | feature | `POST`/`PATCH /schools/:s/contacts` | Handle 409 `SHARED_CONTACTS_DISABLED`. Platform Core sign-off on the guardian fields is pending |
| acadImportRepeatedRows (:26) | S6 | refusal | Repeated rows held as outcome `fix` | Render `rows[].outcome='fix'` with `repeated_in_file` |
| acadImportReturningMatch (:40) | S6 | feature | Import re-enrolls leavers (`update` rows) | Render `returning_student` / `ambiguous_match` |
| acadExamScoreEnrollment (:23) | S7 (S4/S5 in some docs) | refusal | 404 `EXAM_SCORE_ENROLLMENT_NOT_FOUND` (`meta.enrollmentIds`) | Score only enrollments from the exam's school and year |
| acadRegisterSections (:30) | S7 | feature | The daily-register designation (`keepsDailyRegister`) drives "expected" and `missingClassroomDays` | Expose the `keepsDailyRegister` toggle in the classroom form |
| acadStandards (:35) | S8 | feature | Framework, standard, import, equivalence and alignment writes; migration apply | Handle 409 `STANDARDS_DISABLED`. Resending stored `learningStandardIds` is allowed at off |
| acadStandardIds (:24) | S8 | refusal | 400 `COURSE_STANDARDS_COPIED` for free-text `standards[]` on courses | Move the course form to `learningStandardIds` |
| acadClassworkSchedule (:32) | S8 | feature | `scheduledAt` accepted | Handle 409 `CLASSWORK_SCHEDULE_DISABLED` |
| acadClassworkAttachments (:31) | S8 | feature | Attach, complete, remove | Handle 409 `CLASSWORK_ATTACHMENTS_DISABLED`. The list is always readable |
| acadTransferCertificate (:33) | S8 (listed under S5 in one place) | feature | `transferCertificate` on withdraw and transfer | Handle 409 `TRANSFER_CERTIFICATE_DISABLED` |
| acadStudentDocuments (:37) | S8 (listed under S5 in one place) | feature | Add, complete, remove | Handle 409 `STUDENT_DOCUMENTS_DISABLED` |
| acadStaffMessages (:41), acadAbsenceTexts (:42) | S9 | feature **PARKED** | Sends | Do not build. Reads and dry runs are ungated |
| acadAuditCoverage (:29) | S10 | feature | Audit rows for marks, attendance, enroll and policy | None. The audit view gets more rows |

## 2. Feature areas

### 2.1 Academic years, terms, calendars, bell schedules, grade bands (identity, S7 7.B09, S2 2.B09)

**What changed.** There are **no new identity routes**.
- These three switches are now one atomic transaction each, with a lock row `SCHOOL#…#HOLDER#…` (`I/common/services/single-holder.ts`):
  - "make current year";
  - "make default bell schedule";
  - "default calendar per school and year".
- Lists still filter by `entityType`, so the lock rows never show.
- Reads are fully paged. The old 100-year, 50-schedule and 400-date caps are gone.

| Endpoint | Perm | Change |
|---|---|---|
| `POST /schools/:schoolId/academic-years` (`I/academic-years/academic-years.controller.ts:56`) | scheduling:create | A new year becomes current only if `setAsCurrent:true`, or if no year of the school is current. Same rule as before, decided atomically |
| `PUT /schools/:schoolId/academic-years/:yearId/set-current` (`:113`) | scheduling:edit | Atomic. Can return 409 `SINGLE_HOLDER_CONTENDED` |
| `GET …/academic-years/current` (`:97`) | — | Reads every page |
| `POST /schools/:schoolId/bell-schedules/:id/set-default` (`I/schools/bell-schedule.controller.ts:157`); create/PATCH with `isDefault:true` | scheduling:edit | Atomic. A PATCH with `isDefault:true` no longer writes the flag directly |
| Calendar create/PATCH `isDefault` (`I/schools/calendar.controller.ts:42,94`); get-or-create default | — | Atomic. A get-or-create race returns the winner, or a plain 409 "The default calendar changed while it was being created; retry." with no code (`I/schools/calendar.service.ts:150`) |
| `PATCH /schools/:schoolId/grade-levels` (`I/schools/schools.controller.ts:337`) | gradelevels:edit | Body `confirmBandOverlap?: boolean` (not stored). Under the flag: 400 `GRADE_BAND_OVERLAP` (`schools.service.ts:66-85`) |

**Errors:**
- `SINGLE_HOLDER_CONTENDED` (409, `single-holder.ts:118`): retry once with a toast.
- `SINGLE_HOLDER_TOO_MANY` (409, `:77`): data needs cleanup; show it to an admin.
- `GRADE_BAND_OVERLAP` (400): show a confirm dialog listing `meta.overlaps[].band/labels`.

**School calendar service** (academics, S7 7.B01, no flag):
- Route: `GET /academics/attendance/school-calendar?schoolId&academicYearId?&calendarMonth?=YYYY-MM&from?&to?`. Perm attendance:view. Defined at `A/attendance/attendance.controller.ts:103`, API:13664.
- Response `schoolCalendarResponseSchema`:
  - `{ schoolId, academicYearId, calendarSystem, schoolWeek[0-6], startDate, endDate, calendarMonth, days[{ date, isInstructionalDay, reason, source }], months[] }`.
- `calendarMonth` is in the **school's** calendar: a Bikram Sambat (BS) month for PABSON schools, for example `2083-08`. An AD month on a BS school reads the wrong dates.
- Errors:
  - 400 `INVALID_CALENDAR_MONTH`, `INVALID_DATE_RANGE`;
  - 404 `ACADEMIC_YEAR_NOT_FOUND`, `NO_CURRENT_AY`;
  - 503 `SCHOOL_CALENDAR_INCOMPLETE` (identity's date cap was hit; retry or narrow the range).

**shared-types:**
- `reportingBandOverlaps`, `ReportingBandOverlap`;
- `updateSchoolGradeLevelsSchema.confirmBandOverlap`;
- `school-calendar.schema` (`calendarMonthSchema`, `schoolCalendarResponseSchema`, `dayStatusSchema`, `SCHOOL_CALENDAR_SYSTEMS`, `NON_INSTRUCTIONAL_REASONS`).

### 2.2 Courses, curriculum and course versions (S1 1.B07/B08, S2)

| Endpoint (API line) | Perm | Request / response | Shape |
|---|---|---|---|
| `GET /academics/courses` (`A/courses/courses.controller.ts:92`) | courses:view | New queries: `gradeLevel`, `academicSubject`, `curriculumRef`, `archived=true\|any` (archived courses left out by default). **Now returns `total`** and `partial?`. Rows are filtered `entityType = COURSE`, so course-offering rows no longer leak into the list or its total | wrapped `{items, lastEvaluatedKey, hasMore, total?, partial?}` |
| `POST /academics/courses` (:74), `PATCH /academics/courses/:id` (:252) | courses:create / edit | Response is `courseWriteResponseSchema` = course + `warnings[]` (`COURSE_POSSIBLE_DUPLICATE`, `COURSE_GRADE_OUTSIDE_BAND`, `COURSE_CREDITS_*`; never blocking). New fields: `requirement` (`compulsory\|optional\|school_added`, always present on reads), `archived` (always present), `archivedAt`, `isActive` (PATCH can now reactivate; both directions audited), `learningStandardIds` (S8) | object |
| `POST /academics/courses/validate` (:145, API:14431) | courses:view | `{ mode:'create'\|'update', schoolId, course, courseId? }` → `{ errors[], warnings[] }`. Issues carry `code, severity, field, message, meta`. 400 `SCHOOL_MISMATCH` when a query/path `schoolId` differs from the body | object |
| `GET /academics/courses/code-availability?schoolId&code` (:184, API:14502) | courses:view | `{ available, existingCourseId?, suggestion? }` | object |
| `GET /academics/courses/usage?schoolId&academicYearId` (:201, API:14573) | courses:view | `{ academicYearId, items[{ courseId, offerings, activeSections, teachers, enrolledStudents }], unknownSessionIds? }` (verify the exact item field names in ST `course-rules.schema.ts:278-305`). `unknownSessionIds` is present only when some offering's session was not found; those offerings are not counted | `{items}`, not paged |
| `GET /academics/courses/:id/impact` (:217, API:14869) | courses:view | `{ activeSectionCount, activeSectionsByGrade[], exams…, … }` | object |
| `GET /academics/grade-level-rules?schoolId` (`A/courses/grade-level-rules.controller.ts:26`, API:18682) | courses:view | `{ schoolId, archetype\|null, version, curriculumRef?, bands[…], requirementLabels, localSubject…, … }` | object |
| `PUT /academics/grade-level-rules/local-subject` (:55, API:18753) | courses:edit | `{ replacedBy: {…}\|null, expectedVersion? }`. **`expectedVersion` is required once a setting exists** (`versionCheck` is on). Live, no flag | object |
| `GET /academics/grade-level-rules/unplaced-students?schoolId&academicYearId` (:42, API:18824) | **students:view** | `{ academicYearId, grades[{ grade, enrolled, unplaced… }] }` | object |

**Flags:** `acadCourseRules`, `acadCourseArchive`, `acadTermCourseLock` (COURSE_ARCHIVED), `acadStandardIds`/`acadStandards` (S8).

**Errors** (statuses from `COURSE_ERROR_HTTP_STATUS`, `ST/academics/course-rules.schema.ts:55`):

| Code | Status | Mode | UI handling |
|---|---|---|---|
| `COURSE_CODE_TAKEN` | 409 | **always** (pre-existing rule, now with a code) | Offer `suggestion` from code-availability |
| `COURSE_GRADE_NOT_OFFERED`, `COURSE_GRADE_HAS_SECTIONS`, `COURSE_PREREQ_COREQ_OVERLAP`, `COURSE_CREDIT_TYPE_MISMATCH` | 400 | flagged | Mark the issue's `field` |
| `COURSE_PREREQ_CYCLE` | 400 | self-prerequisite always (`A/courses/courses.service.ts:379`); a cycle is flagged | Show `meta.cycle` |
| `COURSE_HAS_ACTIVE_SECTIONS` | 400 | **always** on PATCH `isActive:false` or archive (`:602`) | Show `meta.sectionCount`; link to the classrooms |
| `COURSE_ARCHIVE_NOT_ENABLED` | 400 | when `archived` changes and the flag is off (`:618`) | Hide the archive control |
| `VERSION_CONFLICT` | 409 | lifecycle PATCH (`isActive` or `archived`) lost a race (`:648`); local-subject stale `expectedVersion` | Reload and retry |
| `LOCAL_SUBJECT_COURSE_NOT_FOUND` | 400 | — | Choose another course |

**shared-types:**
- `course-rules.schema`: issue unions, `COURSE_ERROR_HTTP_STATUS`, validate/code-availability/impact/usage schemas, `courseWriteResponseSchema`;
- helpers `allowedCreditTypes`, `defaultCreditType`, `subjectGradeBand`, `gradesOutsideBand`, `isSameGrade`, `isGradeInList`, `gradesNotIn`, `suggestCourseCode`;
- `courseRequirementSchema`, `deriveCourseRequirement`;
- `grade-level-rules.schema`;
- `ARCHETYPE_CURRICULUM_TABLE`, `getArchetypeCurriculum`, `curriculumBandForGrade`, `courseCreditExpectation`;
- `course.schema` additions: `isActive`, `requirement`, `archived`, `archivedAt`, `learningStandardIds`.

### 2.3 Sections (classrooms): form, lifecycle, rosters (S3, S5 5.B09)

**Form fields** (`ST/academics/course-section.schema.ts`), on create and PATCH:
- `meetings[]` = `{ dayOfWeek 0=Sun, classPeriodId }`;
- `staff[]` = `{ staffId, classroomPosition: TeacherOfRecord|AssistantTeacher|SupportTeacher|SubstituteTeacher }`;
- `educationalEnvironment` (Classroom|Laboratory|Virtual/Online|Independent study);
- `instructionLanguage` (ISO 639-2, 3 letters);
- `keepsDailyRegister`;
- `effectiveDate` (PATCH only).

**Section response, additive:**
- always `status: 'open'|'closed'`, `meetings`, `staff`;
- plus `staffHistory`, `meetingHistory`, `meetingsBeginDate`, `closedAt`, `endDate`, `closeReason`;
- `sectionMeetings()` reads a legacy single period as every school day.

**Rule changes with flags off:**
- Bad meeting and staff input in the new fields **always** refuses. `SECTION_TEACHER_OF_RECORD_REQUIRED` and `SECTION_STAFF_CONFLICT` are probably in this group (verify which codes are "input issues").
- An exact identifier duplicate **always** gives 409 `SECTION_IDENTIFIER_TAKEN`.
- Identifier uniqueness is now **per course + academic year**. Main checked it per course; verify whether this loosens it across years.
- Clashes and case-insensitive identifier matches are behind `acadSectionRules` (`A/sections/section-rules.service.ts:208-226`).

| Endpoint (controller line in `A/sections/sections.controller.ts`, API line) | Perm | Request → response | Shape |
|---|---|---|---|
| `GET /academics/sections` (:127) | scheduling:view | New `status` filter (`open`\|`closed`) | wrapped (existing) |
| `POST /academics/sections/check` (:176, API:17395) | scheduling:edit | `{mode:'create', section}` or `{mode:'update', schoolId, sectionId, section}` → `{ errors[], warnings[] }` (`sectionRuleIssueSchema`) | object |
| `GET /academics/sections/identifier-availability?schoolId&courseId&academicYearId&identifier?&excludeSectionId?` (:196, API:17466) | scheduling:view + staff-only guard | `{ available?, existingSectionId?, nextIdentifier }` | object |
| `GET /academics/sections/availability?schoolId&academicYearId&termId?&staffIds?(csv)&locationId?&excludeSectionId?` (:212, API:17537) | scheduling:view + staff-only | `{ schoolDays[], classPeriods[], busy[], free… }` | object |
| `GET /academics/sections/:id/impact` (:244, API:17934) | scheduling:view + staff-only | `{ sectionId, enrolledStudents, attendanceDays, gradeRecords, classworkItems, … }`. **Slow on big tenants** (ACAD-REVIEW-26) | object |
| `GET /academics/sections/grade-mismatches?schoolId&academicYearId?` (:228, API:17324) | scheduling:view + staff-only | `{ schoolId, academicYearId?, sectionsChecked, studentsChecked, mismatchCount, sections[…] }` | object |
| `POST /academics/sections/:id/close` (:318, API:17762) | **scheduling:delete** | `{ endDate?, reason: end_of_year\|merged\|created_by_mistake\|other, note?, moves?[{studentIds[], toSectionId}]≤20, endRemaining=true }` → `{ section, moved, ended }`. **Live, no flag. Ends every membership. Reopen does NOT restore them.** The owner decided the UI keeps Close as backend-pending | object |
| `POST /academics/sections/:id/reopen` (:338, API:17848) | scheduling:delete | `{ note? }` → section. A replay gives 409 `SECTION_NOT_CLOSED` | object |
| `POST /academics/sections/:id/students` (:362) | scheduling:edit | Enroll (existing). New codes and checks, below | object |
| `POST /academics/sections/:id/students/batch` (:382, API:18398) | scheduling:edit | `{ studentIds[1..100] }` → `{ results[{ studentId, status:'enrolled'\|'refused', code?, message? }] }`, HTTP 200. Each student has its own transaction; classroom-level problems refuse the whole request | object |
| `POST /academics/sections/:id/students/:studentId/move` (:483, API:18583) | scheduling:edit | `{ toSectionId, reason?, effectiveDate? }` → `{ studentId, fromSectionId, toSectionId, effectiveDate }` | object |
| `DELETE /academics/sections/:id/students/:studentId` (:504) | scheduling:delete | **Now takes a body** `{ reason?: moved\|added_by_mistake\|other, endDate? }`, 204 | — |
| `GET /academics/sections/:id/eligible-students?schoolId&search?` (:402, API:18312) | **scheduling:edit** | `{ sectionId, courseGrades[], items[{ studentId, studentName?, studentNumber?, currentGradeLevel?, enrollmentStatus, eligible, reason?, meta? }], total }`. `reason` uses the same codes as enroll: `STUDENT_NOT_ACTIVE`, `STUDENT_NOT_ENROLLED_FOR_YEAR`, `SECTION_COURSE_ALREADY_TAKEN`, `SECTION_STUDENT_CLASH`. Pending enrollments count as eligible | `{items,total}`, not paged |
| `GET /academics/sections/:id/roster.pdf?schoolId&include=studentId,grade&order=name\|studentId\|grade&students=csv&printedOn` (:421, API:18226) | scheduling:view | **The client must send `Accept: application/pdf`** (API Gateway binary). Returns an inline PDF | binary |
| `GET /academics/sections/:id/students` (:446) | scheduling:view | `{ sectionId, courseName?, sectionNumber?, students[], totalCount }`. `students[].rollNumber` is new | object |
| `PUT /academics/sections/:id/roll-numbers` (:464, API:18140) | scheduling:edit | `{ items[{ studentId, rollNumber: string(≤10)\|null }] 1..98 }` → `{ sectionId, updated, items[] }`. **acadRollNumbers** | object |

**Errors** (section enroll at `A/sections/section-enrollment.service.ts:186-380`; lifecycle at `section-lifecycle.service.ts`):

| Code | Status | Mode | UI handling |
|---|---|---|---|
| `SECTION_NOT_FOUND` | 404 | always | Back to the list |
| `SECTION_INACTIVE`, `SECTION_AT_CAPACITY` | 400 | always (now with codes) | Show the capacity |
| `SECTION_OUT_OF_SCOPE` | 403 | always on enroll, drop and move; flagged on classwork and attendance | Hide the action |
| `STUDENT_NOT_FOUND` / `STUDENT_NOT_ACTIVE` | 404 / 400 | always | — |
| `STUDENT_NOT_ENROLLED_FOR_YEAR` | 400 | **always**. Three cases: no school enrollment for the year, an ended status, or an exit date in the past (`:244-268`) | "Enroll the student at the school for this year first"; link to admission or enrollment |
| `SECTION_STUDENT_ALREADY_ENROLLED` | 409 | always | Treat as an idempotent success in batch and replay |
| `ENROLLMENT_CHANGED` | 409 | **always**, new: the school enrollment ended while the add was in flight (`:356-361`) | Reload the student |
| `SECTION_STUDENT_GRADE_NOT_IN_COURSE` | 400 | acadEnrollGradeCheck | — |
| `SECTION_COURSE_ALREADY_TAKEN` / `SECTION_STUDENT_CLASH` | 409 | acadEnrollRosterChecks | Show `meta.sectionId`, plus day and period for a clash |
| `SECTION_CLOSED` | 409 | acadSectionClosedLock | Read-only banner |
| `ENROLL_FAILED` | in batch rows | always | Retry that row |
| `SECTION_STUDENT_NOT_ENROLLED` | 404 (drop/move), 400 (roll numbers), 403 (staff grant) | — | — |
| `SECTION_ENROLLMENT_CHANGED` | 409 | always | Reload the roster |
| `SECTION_END_DATE_INVALID`, `SECTION_MOVE_SAME_SECTION`, `SECTION_MOVE_DIFFERENT_COURSE` | 400 | always | Form validation |
| `SECTION_CLOSE_STUDENTS_REMAIN` (when `endRemaining:false`), `SECTION_CLOSE_STUDENT_LISTED_TWICE` | 400 | always | — |
| `SECTION_NOT_CLOSED`, `SECTION_STATE_CHANGED` | 409 | always | Reload |
| `ROLL_NUMBERS_DISABLED` | 409 | flag off | Hide the roll editor |
| `ROLL_NUMBER_TAKEN` (`meta.taken`), `ROLL_NUMBERS_CHANGED` | 409 | — | — |
| `ROLL_NUMBER_STUDENT_REPEATED` | 400 | — | — |
| Section rule codes: `SECTION_YEAR_CLOSED`, `SECTION_COURSE_INACTIVE`, `COURSE_ARCHIVED`, `SECTION_STAFF_DUPLICATE`, `SECTION_TEACHER_OF_RECORD_REQUIRED`, `SECTION_STAFF_CONFLICT`, `SECTION_MEETING_DUPLICATE`, `SECTION_MEETING_NOT_SCHOOL_DAY`, `SECTION_TEACHER_CLASH`, `SECTION_ROOM_CLASH`, `SECTION_CAPACITY_BELOW_ENROLLMENT`, `SECTION_EFFECTIVE_DATE_IN_FUTURE` | 400 (`SECTION_IDENTIFIER_TAKEN` 409; `ST/academics/section-rules.schema.ts:244`) | mixed, see above | Mark the issue's `field` |
| Warnings: `SECTION_MEETINGS_DIFFER_FROM_COURSE`, `SECTION_TEACHER_OVERLOADED` (`SECTION_TEACHER_LOAD_LIMIT`) | — | never block | Show as warnings |

**shared-types:**
- `section-rules.schema` (all issue unions, `SECTION_ERROR_HTTP_STATUS`, check/identifier/availability/impact/eligible/grade-mismatch/roster-pdf schemas, `sameSectionIdentifier`, `nextSectionIdentifier`, `SECTION_TEACHER_LOAD_LIMIT`, `sectionEnrollIssueSchema`, `sectionLockIssueSchema`, `termLockIssueSchema`, `courseLockIssueSchema`, `academicLockIssueSchema`);
- `course-section.schema` additions: `sectionMeetingSchema`, `classroomPositionSchema`, `sectionStaffSchema`, `educationalEnvironmentSchema`, `instructionLanguageSchema`, `sectionStatusSchema`, `sectionCloseReasonSchema`, `closeSectionSchema`, `closeSectionResponseSchema`, `reopenSectionSchema`, `batchEnrollStudentsInSectionSchema`, `sectionBatchEnrollResponseSchema`, `sectionDropReasonSchema`, `dropStudentFromSectionSchema`, `moveStudentBetweenSectionsSchema`, `sectionMoveResponseSchema`, `sectionRollNumbersSchema`, `sectionRollNumbersResponseSchema`, `ROLL_NUMBER_MAX_LENGTH`=10, `SECTION_ROLL_NUMBERS_MAX_ITEMS`=98, `keepsDailyRegister`;
- pdf-renderer 0.13.0 `ClassListPdf`.

### 2.4 Staff assignments: classroom staff and write authority (S3 3.B09, S4 4.B01)

**What changed:**
- Classroom staff are now an Ed-Fi StaffSectionAssociation embedded on the section: `staff[]`, with dated `staffHistory`. The legacy `primaryTeacherId` and `coTeacherIds` are still read.
- `@SectionStaffWrite()` (`A/common/decorators/section-staff-write.decorator.ts`) is on these routes:
  - classwork item, topic and reorder writes (`A/classwork/classwork.controller.ts:88-332`);
  - attachments;
  - `grades/record` and `record/bulk` (`A/grades/grades.controller.ts:53,72`);
  - assessment PATCH and DELETE (`:215,234`);
  - section-attendance create, bulk, PATCH and DELETE (`A/section-attendance/section-attendance.controller.ts:58-187`).

**How the grant works** (`A/common/guards/permission.guard.ts:189-216`, `A/common/services/section-staff-authority.service.ts:39-48`):
- When the role permission says no and `acadSectionStaffWrite` is `on`, staff currently listed on the classroom named by `sectionId` are let through.
- The `sectionId`, `schoolId` and `courseId` in the path, query and body must agree.
- Parent and Student roles are never granted.

**Errors under the grant:**
- 403 `GRADE_OTHER_SECTION`: the grade belongs to another classroom.
- 403 `SECTION_STUDENT_NOT_ENROLLED`: the student is not in this classroom (`A/grades/grades.service.ts:186-195,413-428`).

**Off vs on:**
- off: Teacher gets the plain 403 "Permission denied: grades:create" as today.
- on: the classroom's own staff can write.

**Platform Core staff assignments are not Wave 1.** `DELETE /staff/{id}/assignments/{id}` returns 500 in prod (#1527).

### 2.5 School enrollment, year rules, students, families, import (S5, S6)

| Endpoint (API line) | Perm | Request → response | Flag |
|---|---|---|---|
| `POST /academics/schools/:s/years/:y/admissions` (`A/students/admissions.controller.ts:22`, API:26815) | students:create | `{ requestId?(uuid, idempotent), student (createStudentSchema) XOR reEnrollStudentId, enrollment, family?: {familyId}\|{create}, confirmNewStudent? }` → `{ studentId, studentNumber, enrollmentId, familyId?, outcome:'admitted'\|'re-enrolled' }`. One transaction | none (live) |
| `POST /academics/schools/:s/years/:y/students/:id/re-enroll` (`A/enrollment/enrollment.controller.ts:234`, API:35345) | enrollment:create | `{ gradeLevel, entryDate, enrollmentType:'returning', previousSchoolName?, notes? }` → enrollment | none (live) |
| `POST …/students/:id/withdraw` (:212), `/transfer` (:255), `/no-show` (:277) | enrollment:edit | Withdraw/transfer add `transferCertificate?: { transferCertificateNumber ≤40, issueDate }`. Transfer adds `exitWithdrawTypeDescriptor?`. No-show takes a body `{ exitWithdrawTypeDescriptor?, notes? }`. Enrollment response adds `transferCertificateNumber`, `transferCertificateIssueDate`, `lastGradePassed`, `isTestRecord` | TC: acadTransferCertificate; reason: acadExitReasonCatalog |
| `GET /academics/schools/:s/movements?from&to&limit≤200&cursor` (:116, API:5481) | enrollment:view (staff only) | `createPaginatedResponseSchema(movement)` + `{ schoolId, from, to, counts{ entries, exits } }`. Range ≤ 400 days | none |
| `POST /academics/schools/:s/years/:y/enrollments/close-year` (:302) | enrollment:edit | **Promote before closing.** The close graduates with `End of school year` | — |
| `GET /academics/students` (`A/students/students.controller.ts:128`) | students:view | New `sort=name\|grade\|enrollmentDate`, `total=true` → `total`. A sorted cursor is valid only for the same sort and filters. Search now matches guardian name and phone. List guardians carry `hasPhone` | wrapped |
| `GET /academics/students/duplicate-candidates` (:269, API:12304) | students:edit | Paginated groups (`duplicateCandidatesResponseSchema`) | wrapped |
| `POST /academics/students/duplicate-candidates/dismiss` (:402, API:21202) | students:edit (leaders only) | `{ schoolId, studentIds:[a,b] }` → `{ schoolId, studentIds, dismissedAt }` | acadDuplicateDismiss (off by default) |
| `POST /academics/students/check-duplicate` (:224) | students:create | Adds `guardianPhones?`; matches carry `status`, `exitYear`, `reasonCodes` | object |
| `POST /academics/students/:id/merge` (:865, API:10839) | **students:delete** | `{ schoolId, duplicateStudentId, reason?, dryRun? }` → `studentMergeResultSchema`. Response field `mergedIntoStudentId` | acadStudentMerge |
| `PUT /academics/students/:id/test-record` (:845, API:11922) | students:delete | `{ schoolId, isTestRecord, reason? }` | acadTestRecords (HOLD) |
| `GET/POST /academics/students/:id/documents`, `POST …/:docId/complete`, `DELETE …/:docId` (`A/students/student-documents.controller.ts:26-65`, API:10925-11144) | students:view / edit | Add `{ documentType: photo\|birth_certificate\|transfer_certificate\|other, fileName, fileType, fileSize ≤20MB, issuerDocumentIdentificationCode?, documentTitle? }` → `{ document, uploadUrl, uploadExpiresIn }`. PUT the bytes to the presigned URL with the same Content-Type, then call complete. The list is `{items}` (not paged) | acadStudentDocuments |
| `POST /academics/schools/:s/contacts`, `PATCH …/contacts/:contactUniqueId` (`A/students/shared-contacts.controller.ts:21,36`, API:5296,5382) | students:edit | Link `{ members[2..20] }`; update with guardian fields, nullable to clear → `sharedContactResponseSchema`. Guardians carry `contactUniqueId` | acadSharedContacts |
| `GET /academics/schools/:s/families/search?q(≥2)&limit≤50&cursor` (`A/families/families.controller.ts:128`, API:21781) | students:view (staff only) | `{ items, lastEvaluatedKey?, hasMore, total }` | FamilyGroups only |
| `GET/POST /academics/schools/:s/sibling-dismissals` (`A/families/sibling-dismissals.controller.ts:23,38`, API:21867,21901) | students:view / edit | POST `{ studentIds[2..10] }` → `{ key, studentIds, dismissedBy, dismissedAt }`; GET `{ items, total }` | FamilyGroups only (live) |
| `POST /academics/students/import` (:296) | students:create | Adds `dryRun?`, `background?`, `enrollInAcademicYearId?` (needs `background:true`). Sync ≤200 rows, background/dry run ≤1000. Response is a superset of `{ imported, skipped, errors, duplicates }` plus `dryRun`, `enrolled`, `rows[{ outcome: new\|update\|fix\|skip, reasons }]`, `counts`. Background → `{ jobId, status:'queued', totalRows, … }` | acadImportRepeatedRows, acadImportReturningMatch |
| `GET /academics/students/import/jobs`, `/jobs/:jobId` (:348,375, API:12517,12588) | students:view | Job list and job result | — |
| `GET/PUT /academics/schools/:s/import-mappings[/:source]` (`A/students/import-mappings.controller.ts:21,30`, API:5111,5197) | students:create | `source` = lowercase slug ≤40; `{ label?, columns{ firstName…guardianEmail } }`. List is `{items}` | none (live) |

**Student fields, additive:**
- `residency` (`day_scholar|boarder`), `transportRouteId`, `fatherName`, `motherName`;
- guardian `isLegalGuardian`, `isLocalGuardian`, `isEmergencyContact` (derived from primary when absent);
- relationships `local_guardian` and `elder_sibling`;
- `lastGradePassed` on createEnrollment (transfer-in only; otherwise 400 `LAST_GRADE_PASSED_TRANSFER_ONLY`).

**Exit behaviour that changed with flags off** (`A/enrollment/enrollment.service.ts:84-101`, `A/enrollment/exit-association.ts`):
- Withdraw, transfer and no-show are each one audited transaction, guarded by status and version.
- New error responses:
  - 409 `ENROLLMENT_CHANGED`;
  - 409 `STUDENT_CHANGED`;
  - 404 "Student not found";
  - 409 `TRANSFER_DESTINATION_EXISTS`.
- **An exit now also ends the student's classroom memberships at the exiting school** (#1525). The year-end close and promotion "graduated" leave classrooms in place.
- The STUDENT version is bumped on every exit, so an open student-edit form can get `VERSION_CONFLICT`.

**Errors:**

| Code | Status | Meaning → UI |
|---|---|---|
| `STUDENT_NOT_LEFT` | 409 | Re-enroll of an active student → use enroll instead |
| `REENROLL_SAME_YEAR` | 409 | Same-year re-entry is not supported (data-model gap) → explain |
| `STUDENT_ALREADY_MERGED` | 409 | → open the survivor via `mergedIntoStudentId` |
| `EMIS_ID_MISMATCH` | 409 | → confirm it is the same child |
| `STUDENT_OTHER_SCHOOL` | 403 | — |
| `ADMISSION_POSSIBLE_DUPLICATE` | 409 | → show the matches; resend with `confirmNewStudent:true` |
| `ADMISSION_ALREADY_MADE` | 409? (status unverified) | Replay with another `requestId` |
| `ADMISSION_SCHOOL_ONLY` | 403 | — |
| `FAMILY_NOT_FOUND` | 404 | — |
| `STUDENT_IN_OTHER_FAMILY` | 409 | — |
| `FAMILY_CHANGED` | 409? (status unverified) | — |
| `FAMILY_GROUPS_DISABLED` | 400 | — |
| `EXIT_REASON_UNKNOWN` | 400 | Flagged → pick from the catalog |
| `TRANSFER_CERTIFICATE_DISABLED` | 409 | Flag off → hide the TC fields |
| `TRANSFER_CERTIFICATE_NUMBER_TAKEN` | 409 | — |
| `MOVEMENTS_RANGE_INVALID` | 400 | — |
| `MOVEMENTS_STAFF_ONLY` | 403 | — |
| `STUDENT_LIST_SORT_INVALID` | 400 | — |
| `MERGE_SAME_STUDENT` | 400 | — |
| `MERGE_NOT_A_MATCH`, `MERGE_CONFLICT`, `MERGE_CHANGED`, `MERGE_TOO_LARGE` | 409 | — |
| `MERGE_SCHOOL_ONLY` | 403 | — |
| `STUDENT_MERGE_DISABLED` | 409 | — |
| `TEST_RECORDS_DISABLED` | 409 | — |
| `TEST_RECORD_SCHOOL_ONLY` | 403 | — |
| `DOCUMENT_NOT_FOUND` | 404 | — |
| `DOCUMENT_NOT_UPLOADED`, `DOCUMENT_UPLOAD_MISMATCH`, `DOCUMENT_CHANGED` | 409 | Upload again, then complete |
| `STUDENT_DOCUMENTS_DISABLED` | 409 | — |
| `STUDENT_NOT_IN_SCOPE` | 403 | — |
| `CONTACT_NOT_FOUND` | 404 | — |
| `CONTACT_MEMBER_REPEATED` | 400 | — |
| `CONTACT_TOO_MANY_MEMBERS`, `CONTACT_MEMBERS_SPLIT`, `CONTACT_EMAIL_ACCOUNT_OWNED` | 409 | — |
| `SHARED_CONTACTS_DISABLED` | 409 | — |
| `SHARED_CONTACT_SCHOOL_ONLY` | 403 | — |
| `GUARDIAN_NOT_FOUND` | 404 | — |
| `FAMILY_SEARCH_STAFF_ONLY` | 403 | — |
| `SIBLING_DISMISSAL_NEEDS_TWO` | 400 | — |
| `IMPORT_ENROLL_NEEDS_BACKGROUND` | 400 | — |
| `IMPORT_MAPPING_SOURCE_INVALID`, `IMPORT_MAPPING_EMPTY` | 400 | — |
| `IMPORT_JOB_NOT_FOUND` | 404 | — |
| `DUPLICATE_CANDIDATES_SCHOOL_ONLY` | 403 | — |

**shared-types:**
- `enrollment/admission.schema` (new): `admissionSchema`, `admissionEnrollmentSchema`, `admissionFamilySchema`, `admissionResponseSchema`;
- `enrollment.schema` additions: `reEnrollStudentSchema`, `RE_ENROLLABLE_STUDENT_STATUSES`, `markNoShowSchema`, `transferCertificateSchema`, `movementsQuerySchema`, `movementSchema`, `movementsResponseSchema`, `MOVEMENTS_MAX_DAYS`, `lastGradePassed`;
- `student.schema` additions: `STUDENT_LIST_SORTS`, `studentListSortSchema`, `studentDuplicateCheckSchema`, `studentDuplicateMatchSchema`, `studentDuplicateCheckResponseSchema`, `duplicateCandidateGroupSchema`, `duplicateCandidatesResponseSchema`, `STUDENT_MATCH_REASONS`, `studentMergeSchema`, `studentMergeResultSchema`, `studentTestRecordSchema`, `STUDENT_RESIDENCIES`, `hasPhone`, guardian role flags, `mergedIntoStudentId`, `isTestRecord`;
- `shared-contact.schema` (new);
- `family.schema` additions: `familySearchQuerySchema`, `familySearchItemSchema`, `familySearchPageSchema`, `FAMILY_SEARCH_MATCHES`, `createSiblingDismissalSchema`, `siblingDismissalResponseSchema`, `siblingDismissalListSchema`, `SIBLING_DISMISSAL_MAX_STUDENTS`;
- `student-import.schema` (new): `genericStudentImportSchema`, `importRowResultSchema`, `IMPORT_ROW_OUTCOMES`, `IMPORT_ROW_REASON_CODES`, `genericImportResultSchema`, `genericImportJobAckSchema`, the sync and max row limits (200/1000), the mapping schemas, `IMPORT_MAPPING_FIELDS`;
- `student-document.schema` (new).

### 2.6 Attendance: school, section, reports (S1 1.B09–B11, S4 4.B02/B05, S7)

| Endpoint (`A/attendance/attendance.controller.ts` line, API line) | Perm | Request / response | Shape |
|---|---|---|---|
| `GET /academics/attendance/overview?schoolId&academicYearId&date` (:371) | attendance:view | Classrooms for the year, every page. Each classroom counts its own records. Rates follow the counting policy (archetype default). New fields: top-level `isInstructionalDay`/`reason`; `sectionCompletion.sections[]` gains `takenBy`, `takenAt`, `unavailable`, `meetsToday`, `keepsDailyRegister`, `expected`; `breakdowns{ from, to, byGrade[], byWeekday[] }` (rate `null` when nothing was recorded) | object |
| `GET /academics/attendance/chronic?schoolId&academicYearId&startDate&endDate&limit&cursor` (:445, API:14191) | attendance:view | `{ items, total, tooNewCount, chronicThresholdPct, minimumRecordedDays, hasMore, lastEvaluatedKey?, partial? }` | wrapped |
| `GET /academics/attendance/alerts?…&threshold&limit&cursor` (:413) | attendance:view | `{ alerts[], totalAtRiskCount, hasMore, lastEvaluatedKey?, partial? }`. The default first page is unchanged. **The key is `alerts`, not `items`** | wrapped (custom key) |
| `GET /academics/attendance/monthly-report?schoolId&academicYearId?&calendarMonth=YYYY-MM&format=json\|auto` (:199, API:13824) | **attendance:export** | `monthlyAttendanceReportResponseSchema`: rows with `schoolDays`, `reportingId`, `reportingGradeLevel`; top-level `throughDate`, `schoolDays`, `missingClassroomDays`, `excludedTestRecords`, `reportingIdMissingCount`, `reportingGradeUnmappedCount`; `file` when `format=auto` (CSV by archetype). **The frontend stub uses `/attendance/reports/monthly`; the route that shipped is `/attendance/monthly-report`.** `calendarMonth` is in the school calendar (BS) | object |
| `GET /academics/attendance/monthly-report/downloads?schoolId&academicYearId` (:179, API:13895) | attendance:export | `{ schoolId, academicYearId, items[] (newest first), latestByMonth{ [calendarMonth]: download } }` | object |
| `GET /academics/attendance/school-calendar` | see §2.1 | — | — |
| `PATCH /academics/attendance/:date/:studentId` (:498) | attendance:edit | Body now validated; carries `expectedVersion` → 409 "Record was modified by another user" (no code; `A/attendance/attendance.service.ts:1119-1146`) | object |
| `GET /academics/section-attendance?sectionId&schoolId&from&to` (`A/section-attendance/section-attendance.controller.ts:97`) | attendance:view | With `from`/`to` (≤62 days): `{ sectionId, schoolId, from, to, dates[{ date, items[] }] }`, dates that have records only, oldest first. Without them: the existing single-date list | union |
| `DELETE /academics/section-attendance/:date/:sectionId/:studentId?schoolId` (:187, API:26604) | attendance:edit (+ staff grant) | Clears one mark, 204. A replay gives 404 `SECTION_ATTENDANCE_NOT_FOUND`. **Live, no flag** | — |

**Errors:**
- `SECTION_ATTENDANCE_RANGE_INVALID` (400);
- `SECTION_ATTENDANCE_NOT_FOUND` (404);
- `SECTION_CLOSED` (409, lock flag);
- `SECTION_OUT_OF_SCOPE` (403, scope flag);
- `ACADEMIC_YEAR_REQUIRED`, `INVALID_CALENDAR_MONTH` (400);
- 503 `MONTHLY_REPORT_INCOMPLETE` / `SCHOOL_CALENDAR_INCOMPLETE` / `ARCHETYPE_UNAVAILABLE` → "try again", never show zeros.

**Flags:** `acadRegisterSections` (register designation), `acadSectionClosedLock`, `acadSectionWriteScope`, `acadSectionStaffWrite`, `acadAuditCoverage`.

**shared-types:**
- `attendance.schema` additions: `chronicAbsenceResponseSchema`, `chronicAbsenceStudentSchema`, `attendanceAlertsResponseSchema`, `attendanceAlertSchema`, overview fields, `attendanceBreakdownsSchema`, `updateAttendanceSchema.expectedVersion`;
- `section-attendance.schema` additions: `sectionAttendanceRangeQuerySchema`, `sectionAttendanceRangeResponseSchema`, `SECTION_ATTENDANCE_RANGE_MAX_DAYS`=62;
- `monthly-attendance-report.schema` (new, incl. `MONTHLY_REPORT_FORMATS`, the download schemas);
- `archetype/reporting-templates` (`renderMonthlyAttendanceCsv` and others);
- `schoolGradeToCanonical`;
- `utils/academic-policy` attendance helpers: `attendanceDay`, `attendanceRate`, `chronicDayWeight`, `absenceStanding`, `MIN_RECORDED_SCHOOL_DAYS`.

### 2.7 Grades and grading policies (S1, S4)

| Endpoint (`A/grades/grades.controller.ts` line, API line) | Perm | Notes | Shape |
|---|---|---|---|
| `GET /academics/grades/overview?schoolId&academicYearId&termId?` (:111) | grades:view | Recomputed: policy pass mark, blank and excused excluded, distinct students, full paging. **The numbers differ from before.** Cached up to 2 min | object |
| `GET /academics/grades/section/:sectionId?schoolId&termId&limit?&cursor?` (:136) | grades:view | **A bare array by default** (all pages). With `limit`/`cursor`, a paginated object | array \| wrapped |
| `GET /academics/grades?studentId&courseId&termId` (:91) | grades:view | **One grade object**, not a list (unchanged) | object |
| `POST /academics/grades/record`, `/record/bulk` (:53,72) | grades:create (+ staff grant) | Body now strictly validated | object |
| `POST /academics/grades/finalize/bulk` (:164) | grades:edit | Reads every page before writing | object |
| `POST /academics/grades/unfinalize/bulk` (:194, API:19274) | grades:edit | `{ sectionId, termId, schoolId, reason? }` → `{ unfinalized, notFinal, errors[] }`. Live | object |
| `PATCH /academics/grades/assessments/:assignmentId` (:215, API:19345) | grades:edit (+ staff grant) | `{ schoolId, sectionId, courseId, termId, assignmentName?, possiblePoints?, dueDate?\|null }` (at least one change) → `{ assignmentId, changed, errors[] }`. Does not rename the linked classwork item | object |
| `DELETE /academics/grades/assessments/:assignmentId?schoolId&sectionId&courseId&termId` (:234, API:19379) | grades:edit | Same response shape | object |
| `POST/PATCH /academics/grading-policies[/:id]` (`A/grades/grading-policy.controller.ts:41,94`) | grades:create / edit | `gpaScale`, `schemeType` and `divisions` round-trip; terminal (NG) letters; new defaults are named "Standard grading policy" | object |

**Grade and policy errors:**

| Code | Status | Mode | UI handling |
|---|---|---|---|
| `INVALID_GRADING_POLICY_FIELDS` | 400 (`A/grades/grading-policy.service.ts:112`) | always | Show `errors[]` and `meta.fields[]` |
| `POLICY_DEFAULT_REQUIRED` | 400 (`:572`) | **always**: the active default cannot be unset or deactivated | "Select another default first" |
| `POLICY_DEFAULT_INACTIVE` | 400 (`:579`) | always | — |
| `POLICY_DEFAULT_CONFLICT` | 409 (`:143`) | always | Reload |
| `ASSESSMENT_NOT_FOUND` | 404 | always | — |
| `GRADE_FINALIZED` | 409 (`meta.studentIds`) | always | Offer unfinalize |
| `ASSESSMENT_POINTS_BELOW_MARK` | 400 | always | — |
| `TERM_FINALIZED` | 409 | acadTermCourseLock | — |
| `SECTION_CLOSED` | 409 | acadSectionClosedLock | — |
| `GRADE_OTHER_SECTION`, `SECTION_STUDENT_NOT_ENROLLED` | 403 | staff grant | — |

**Flags:** `acadPrePrimaryUnjudged` (off means pre-primary is still judged, `A/grades/grades.service.ts:1070`), `acadRederiveLetters`, the lock flags, `acadAuditCoverage`.

**shared-types:**
- `bulkUnfinalizeParamsSchema`, `bulkUnfinalizeResponseSchema`, `assessmentRefSchema`, `updateAssessmentSchema`, `assessmentChangeResponseSchema`;
- `utils/academic-policy` (`roundPercent`, `passMark`, `numericBands`, `letterBandFor`, `bandPasses`, `markState`, `isPrePrimary`, `isPrePrimaryCourse`);
- `utils/academic-policy.fixtures` (`NEB_POLICY`, `LEGACY_INTEGER_POLICY`, `LETTER_CASES`, `MARK_CASES`, `PRE_PRIMARY_CASES`, `ATTENDANCE_DAY_CASES`, `ABSENCE_CASES`). The UI should run these same fixtures (UI rounding alignment is filed in the frontend repo).

### 2.8 Exams and result cards (S7 7.B09, S1 1.B05/B06/B12)

**No new exam routes.**

**Result cards** (result-batch Lambda, live with flags off; applies to exams **closed after the deploy**):
- A letter is the best band whose floor the percentage reaches, with one rounding at 2 decimals.
- NG (terminal-fail) bands are never matched by a percentage.
- The default policy comes from the `GRADEPOLICYDEFAULT#` selector.
- Issued cards never change.
- **Gap: the policy's `roundingRule` is not applied.** Every card rounds `nearest`. `server/lib/result-generation/lambda/result-batch/handler.ts:569-578` builds `gradingPolicy` without `roundingRule`. The fix is deferred to Wave 2.

**Exam scores:**
- A score now resolves the student from the enrollment. Under the flag, an unknown enrollment gives 404 `EXAM_SCORE_ENROLLMENT_NOT_FOUND` (`A/exams/exam-scores.service.ts:630-638`). With the flag off, the old `studentId:'unknown'` placeholder is kept.
- `SCORE_EXCEEDS_MAX` (400) is pre-existing.
- Exam courses gain `learningStandardIds` (≤50).
- Board exam listing reads every page.

**Known data issue:** course grade codes like `06` vs school codes `6` raise `EXAM_COURSE_GRADE_MISMATCH` (pre-existing; fix in Wave 2).

### 2.9 Promotion (S7 7.B09, ACAD-QA-1)

**Routes** (unchanged):
- `POST /academics/schools/:s/academic-years/:fromAyId/promote-from` (`A/promotion/promotion-batch.controller.ts:57`);
- `POST …/promote-from/:targetAyId/commit` (`:83`).

**Changes:**
- Evaluate gains:
  - `endedEnrollments[{ enrollmentId, studentId, studentName?, status, reason }]` (associations no longer offered a decision);
  - `missingEnrollmentIds`;
  - retention reason `attendance_unavailable`, with `details.attendancePct` nullable.
- Commit refuses per row with a reason in `failures` (texts in `docs/academics-core/wave-1-qa.md` §Promotion). The other rows still commit.
- `chunksSucceeded` counts only chunks with no refused row.
- Chunks hold at most 100 transaction items. This fixes the >50-promoted chunk failure.

**UI:** show `endedEnrollments` and `failures`, and **promote before closing the year**.

**shared-types:** `promotion-evaluation.schema` additions.

### 2.10 Classwork: scheduling, attachments, alignment (S1 1.B14, S8 8.B05/B08)

- Item create/update take `scheduledAt` (nullable; flag `acadClassworkSchedule`) and `learningStandardIds` (≤20).
- Publish fires at the next outbox sweep, up to 5 minutes late.
- **Attachments** (`A/classwork/classwork-attachments.controller.ts:26-67`, API:33971-34190), each with `?schoolId&sectionId`:
  - `GET /academics/classwork/:itemId/attachments` (scheduling:view) → `{ items[ …, downloadUrl? ] }`;
  - `POST` (scheduling:edit) with `{ kind: file|link, fileName?, fileType?, fileSize ≤20MB?, title?, url (https)? }` → `{ attachment, uploadUrl?, uploadExpiresIn? }`;
  - `POST …/:attachmentId/complete` (200);
  - `DELETE …/:attachmentId` (204);
  - at most 10 attachments per item.
- **Errors:**
  - `CLASSWORK_SCHEDULE_DISABLED` (409);
  - `CLASSWORK_SCHEDULE_REQUIRED`, `CLASSWORK_SCHEDULE_STATUS`, `CLASSWORK_SCHEDULE_PAST` (400);
  - `CLASSWORK_ATTACHMENTS_DISABLED`, `CLASSWORK_ATTACHMENTS_FULL`, `ATTACHMENT_NOT_UPLOADED`, `ATTACHMENT_UPLOAD_MISMATCH`, `CLASSWORK_ITEM_CHANGED` (409);
  - `ATTACHMENT_NOT_FOUND`, `CLASSWORK_ITEM_NOT_FOUND` (404).
- **Reorder** (`PATCH /academics/classwork/reorder`) now has `@StrictBody` and returns 204 with an empty body; don't parse JSON.
- **shared-types:** `classworkItemScopeQuerySchema`, `ATTACHMENT_CONTENT_TYPES`, `ATTACHMENT_MAX_BYTES`, `CLASSWORK_MAX_ATTACHMENTS`, `addClassworkAttachmentSchema`, `addClassworkAttachmentResponseSchema`, `classworkAttachmentListSchema`, `classworkAttachmentSchema.kind`.

### 2.11 Standards (S8; feature flag `acadStandards`)

**Routes.** Every one takes `?schoolId=`. Standards are held per school. Line numbers are API lines.

| Route | Perm |
|---|---|
| `GET/POST /academics/content-standards`, `GET/PATCH …/:id` (14955-15087) | courses:view / create / edit |
| `POST …/content-standards/:id/import` (15173) | courses:create; body `{ format: json\|csv, standards[]≤2000 \| csv, dryRun? }` |
| `GET/POST /academics/learning-standards?contentStandardId&gradeLevel&academicSubjectDescriptor&parentLearningStandardId`, `GET/PATCH …/:id` (15259-15462) | courses:view / create / edit |
| `GET /academics/learning-standards/coverage?schoolId&academicYearId&courseId?&gradeLevel?` (15357) | courses:view |
| `GET/POST/DELETE …/learning-standards/:id/equivalences[/:targetId]` (15548-15668) | courses:view / edit |
| `POST /academics/courses/standards/migrate?schoolId=` (14644) | courses:edit; **`schoolId` is a query parameter**; body `{ confirm?, detail? }`; a dry run unless `confirm:true` |

**List shape:** all lists are `{items}`, not paged.

**Errors:**
- `STANDARDS_DISABLED` (409);
- `CONTENT_STANDARD_EXISTS`, `CONTENT_STANDARD_CHANGED`, `CONTENT_STANDARD_DATES_INVALID`, `LEARNING_STANDARD_CODE_TAKEN`, `LEARNING_STANDARD_CHANGED`, `LEARNING_STANDARD_IMPORT_CONFLICT`, `COURSE_CHANGED` (409);
- `LEARNING_STANDARD_PARENT_CYCLE`, `LEARNING_STANDARD_PARENT_INVALID`, `LEARNING_STANDARD_UNKNOWN`, `LEARNING_STANDARD_IMPORT_INVALID`, `EQUIVALENCE_SAME_STANDARD`, `EQUIVALENCE_SAME_FRAMEWORK`, `COURSE_STANDARDS_COPIED` (400);
- `CONTENT_STANDARD_NOT_FOUND`, `LEARNING_STANDARD_NOT_FOUND` (404).

**shared-types:** `learning-standard.schema` (new, all of it).

### 2.12 Locks (ADR-06; `A/common/section-state.ts`)

| Lock | Flag | Code / `meta` | Lifted by |
|---|---|---|---|
| Closed classroom (`:23-70`) | acadSectionClosedLock | 409 `SECTION_CLOSED` `{ sectionId, endDate? }`. Covers enroll, move, section attendance, grades (incl. single finalize), classwork, classroom edits | `POST …/reopen` |
| Finalized term (`:107-149`) | acadTermCourseLock | 409 `TERM_FINALIZED` `{ sectionId, courseId, termId }`. Covers grade and classwork writes for that classroom term | `POST /grades/unfinalize/bulk` |
| Archived course (`:85-105`) | acadTermCourseLock | 409 `COURSE_ARCHIVED` `{ courseId }`. Covers new classrooms and offerings | Unarchive (needs acadCourseArchive) |

**Order:** `SECTION_CLOSED` wins over `TERM_FINALIZED`.

**Known bypass:** a fake `sectionId` on `grades/record` skips both locks (#1532). It must be fixed before either lock goes `on`.

**shared-types:** `academicLockIssueSchema` (the union of the three).

### 2.13 Write scopes and strict bodies

- **acadSectionWriteScope** (`A/common/services/data-scope.service.ts:523-547`): classwork, attachments and section-attendance writes outside the caller's classroom scope → 403 `SECTION_OUT_OF_SCOPE`. Teacher scope reads every page.
- **Always enforced:** enroll, drop, move, roll-numbers and roster.pdf scope (403 `SECTION_OUT_OF_SCOPE`).
- **acadStrictDtos:** see §0.

### 2.14 Audit, repairs, reconcile (S10)

- **`GET /academics/audit`** (`A/audit/academic-audit.controller.ts:16`, API:13090):
  - perm **reports:view**;
  - query: `schoolId` (required), `entity?`, `id?`, `action?` (UPPER_SNAKE), `from?`/`to?` (ISO instants), `limit ≤100`, `cursor`;
  - response `{ items[{ auditId, schoolId, changedAt, action, target{ type, id }, changedBy, changes[], before?, after?, reason? }], lastEvaluatedKey?, hasMore, partial }`, wrapped;
  - no `changedByName`;
  - errors: `AUDIT_QUERY_INVALID` (400), `ACADEMIC_AUDIT_SCHOOL_ONLY` (403);
  - action names include `SECTION_CLOSED`, `SECTION_STUDENT_DROPPED`, `SECTION_STUDENT_MOVED`, `GRADE_UNFINALIZED`, `ASSESSMENT_UPDATED`, `ASSESSMENT_DELETED`, `SECTION_ATTENDANCE_CLEARED`, `STUDENT_ADMITTED`, `STUDENT_REENROLLED`, `CURRICULUM_LOCAL_SUBJECT_REPLACED`, `COURSE_ACTIVATED`, `COURSE_DEACTIVATED`, `GRADING_POLICY_UPDATED`, the exit actions, and more.
- **`POST /academics/repairs/{section-counters|grade-mismatch|duplicates|exam-score-students}`** (`A/repairs/academic-repairs.controller.ts:33-66`):
  - students:edit + TenantAdmin only;
  - body `{ schoolId, apply?, confirm?, … }`; a dry run by default;
  - an apply works only on internal-dev tenants: `REPAIR_TENANT_NOT_INTERNAL` (409), `REPAIR_TENANT_ADMIN_ONLY` (403), `REPAIR_CONFIRM_REQUIRED` and `REPAIR_ITEMS_REQUIRED` (400);
  - response `{ repair, schoolId, dryRun, items[], unresolved, counts{ planned, applied, skipped } }`;
  - an operator tool; no UI is needed now.
- **Nightly reconcile Lambda:** read-only, metrics only, nothing for the UI.

**shared-types:** `academic-audit.schema`, `academic-repair.schema`.

### 2.15 Messaging (S9): parked, do not build

There are 11 `/messages/*` operations (API:11243-11851). The prefix routes to `academicsFn`.
- `POST /messages/staff` (scheduling:edit) and `GET /messages/staff/:sendId`;
- `GET /messages/inbox` (scheduling:view);
- `GET/PUT /messages/settings`;
- `POST /messages/guardians/absence`, `GET …/absence/:sendId`, `GET/PUT …/absence/template`, `GET/PUT /messages/consents` (students:edit).

Sends are refused with `STAFF_MESSAGES_DISABLED` / `ABSENCE_TEXTS_DISABLED` (status not verified; likely 409). Dry runs and reads work. There is no email or SMS delivery: recipients are recorded `not_sent`.

**shared-types:** `messaging.schema`.

## 3. Contract changes that break current frontend assumptions, even with every flag off

1. **Required fields and formats on newly validated bodies** (ACAD-REVIEW-6).
   - Affected: grading-policy create/PATCH, `grades/record(/bulk)`, `finalize/bulk`, section-attendance create/bulk/PATCH, classwork item/topic/reorder, school attendance.
   - These now give a Zod 400 on missing or ill-formed fields (for example non-uuid ids on classwork and section attendance, or missing policy-create fields). Before, they were accepted.
   - Grading-policy invalid fields give 400 `INVALID_GRADING_POLICY_FIELDS`.
2. **Roster add** (`POST …/sections/:id/students`, batch, move).
   - The rule "active school enrollment for the section's year" is **not new**; main had it as a message-only 400 (`9a16e0f7^1` `section-enrollment.service.ts:110-140`).
   - What is new:
     - the stable code `STUDENT_NOT_ENROLLED_FOR_YEAR`;
     - **409 `ENROLLMENT_CHANGED`** from an in-transaction ConditionCheck against an exit in flight (`A/sections/section-enrollment.service.ts:330-360`);
     - every enroll refusal now carries a `code`.
   - QA suites that rostered students without a school enrollment failed on this.
3. **Exits** (withdraw, transfer, no-show):
   - new 409 `ENROLLMENT_CHANGED` / `STUDENT_CHANGED` / `TRANSFER_DESTINATION_EXISTS`, and a 404 when the student row is missing;
   - **the exit now ends the student's classroom memberships at that school** (rosters shrink, counters drop);
   - the STUDENT version is bumped, so an open student form can get `VERSION_CONFLICT`.
4. **Section close/reopen are live.** Close ends every membership. **Reopen does not restore them.** Keep Close hidden until `acadSectionClosedLock` is `on`.
5. **Course list:**
   - offering rows are gone (`entityType` filter);
   - archived courses are excluded by default;
   - `total` is now returned.
   - Lists and counts can shrink.
6. **Course PATCH:**
   - sending `archived` with a changed value gives 400 `COURSE_ARCHIVE_NOT_ENABLED`, so don't send `archived` from the form;
   - `isActive:false` with active sections gives 400 `COURSE_HAS_ACTIVE_SECTIONS`;
   - a lifecycle race gives 409 `VERSION_CONFLICT`;
   - a code clash is now 409 `COURSE_CODE_TAKEN` with a code.
7. **Section form:**
   - a new section response shape (`status`, `staff`, `meetings`, histories);
   - an exact identifier duplicate is 409 `SECTION_IDENTIFIER_TAKEN`, now per course + year;
   - invalid `meetings`/`staff` input always refuses.
8. **Grading policy:**
   - unsetting or deactivating the active default gives 400 `POLICY_DEFAULT_REQUIRED`;
   - making an inactive policy the default gives 400 `POLICY_DEFAULT_INACTIVE`;
   - a default race gives 409 `POLICY_DEFAULT_CONFLICT`.
9. **Numbers change:**
   - grade overview (policy maths, full paging);
   - attendance overview and rates (counting policy, year's classrooms);
   - result-card letters for exams closed after the deploy (best band, NG excluded; rounding stays `nearest`).
10. **Identity:** set-current year, set-default bell schedule and default calendar can return 409 `SINGLE_HOLDER_CONTENDED` (or `SINGLE_HOLDER_TOO_MANY`). They used to always succeed.
11. **Local-subject PUT** needs `expectedVersion` once a setting exists (`versionCheck` on), otherwise 409 `VERSION_CONFLICT`.
12. **Small shape changes:**
    - the drop route now takes an optional body;
    - classwork reorder is 204 with an empty body;
    - `GET /grades?studentId&courseId&termId` is one object, not a list (pre-existing; QA tripped on it);
    - the section gradebook is a bare array unless `limit`/`cursor` is sent.
13. **Additive fields** (low risk unless the client parses strictly):
    - Student: guardian role flags, `fatherName`/`motherName`, `residency`, `transportRouteId`, `contactUniqueId`, `hasPhone`, `mergedIntoStudentId`, `isTestRecord`;
    - Section: `status`/`staff`/`meetings`;
    - Course: `requirement` and `archived:false`;
    - import result superset;
    - promotion `endedEnrollments`.
14. **Monthly report path:** `/academics/attendance/monthly-report`, not `/attendance/reports/monthly`. `calendarMonth` is a school-calendar (BS) month.
15. **shared-types:** consumers must move from `^0.105.x` to `^0.106.0` once it is published (it isn't yet).

## 4. Known gaps and Wave 2 deferred work

| Item | Effect on the UI | Blocks |
|---|---|---|
| **Rounding rule on result cards** (`result-batch/handler.ts:569-578`) | `up`/`down` policies print `nearest`. Accepted; Wave 2 one-line fix plus a deploy | — |
| **#1527** (P1): identity `transactWrite` runs on the Lambda role | Ending a staff assignment returns 500 in prod; ABAC defence-in-depth missing on single-holder claims | First after the freeze |
| **#1528** (P2): course rename not propagated to sections or section enrollments (fire-and-forget) | Classrooms and schedules show the old course name | — |
| **#1530** (P2): a transfer skips the date-in-session check and reuses the source school's year id | — | — |
| **#1532** (P2): `grades/record` accepts a non-existent `sectionId`, bypassing the closed and term locks | — | **Must land before the S3/S4 lock flags go `on`** |
| **#1533**: QA script fixes only | None | — |
| Leading-zero grade codes (`06` ≠ `6`) in `canonicalGrade`/`isSameGrade` and the exam-course check | Can block exams. Moves to the front of Wave 2 if the pilot is affected | — |
| Same-year re-entry (association key has no entry date) | `REENROLL_SAME_YEAR` | — |
| Promotion "withdrawn" has no reason or date (stores `Other` and the commit date) | Owner decision | — |
| `repairs/exam-score-students` cannot list unresolved ids | — | — |
| `/sections/:id/impact` slow (ACAD-REVIEW-26, needs an index) | — | — |
| Exit classroom cascade is best-effort after commit (no retry) | — | — |
| Future-dated withdrawal ends the association and classrooms at commit | — | — |
| Merge leftovers (finance, monthly rollups, IEMIS staging, portal rows, enrollment-keyed exam rows) | — | — |
| TC with Finance dues (warn/override not built); TC printed later has no write | — | — |
| `early_departure` weight: server 0 vs UI 1 | — | — |
| ACAD-REVIEW-6 (unflagged Zod required-field enforcement) | — | — |
| ACAD-REVIEW-8 (pre-primary alias table) | — | Before acadPrePrimaryUnjudged |
| ACAD-REVIEW-12/13 (cursor binding, `UnprocessedKeys`) | — | — |
| Single-holder backoff and throttling; deleted target gives 409 instead of 404 | — | — |
| `getAcademicYears` returns 20 by default; identity calendar-dates 5×400 cap | — | — |
| Platform Core role default for Teacher/VicePrincipal `grades:create` (#1476) | — | Before acadSectionStaffWrite |
| Analytics-stack deploy with `61053c59` and the `reader.ts` test-record filter | — | Lifts the acadExitReasonCatalog and acadTestRecords holds |

## 5. Not verified in this catalog

- **Response fields and statuses:**
  - the exact item fields of `courseUsageResponseSchema`, `courseImpactResponseSchema` and `unplacedStudentsGradeSchema` (I read only the heads of the schemas);
  - the HTTP status of `ADMISSION_ALREADY_MADE`, `FAMILY_CHANGED` and the messaging `*_DISABLED` codes.
- **Section rules:**
  - which section rule codes count as always-refused "input issues";
  - whether identifier uniqueness per course + year loosens main's rule.
- **Missing details:**
  - the identity route that serves the default-calendar get-or-create;
  - promotion `failures` item fields.
- **Not checked at all:** UI payloads against the new DTOs.
- **Taken from the docs and issue comments, not re-run:**
  - the sprint for `acadExamScoreEnrollment`, `acadTransferCertificate` and `acadStudentDocuments`, where the docs disagree;
  - all test counts.
