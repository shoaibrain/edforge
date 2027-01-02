# ACADEMICS_CORE_WAVE_1: flag table (after the final cross-cutting review fixes)

Taken from the cross-cutting review's flag-safety table and corrected for the fixes on `acad/wave-1`. The flags-off QA scripts and how to run them are in [wave-1-qa.md](wave-1-qa.md).

## How to read the values

- Every flag below reads SSM `/edforge/core-flags/academics`. The exceptions are `acadGradeBandOverlap`, `acadStaffSelfLeave`, `acadStaffLeaveSheets`, `acadStaffAttendanceLeaveCheck`, `acadCoarseActivity`, `acadStaffNamesRead` and `acadLoginRole`, which read `/edforge/core-flags/identity`.
- `acadSchoolSearch` is the one flag read by three services, each from its own parameter: `/edforge/core-flags/identity`, `/edforge/core-flags/academics` and `/edforge/core-flags/finance`. Set it (and any tenant key) in all three.
- The default is `off` for every flag.
- **Since the fix for ACAD-REVIEW-89, `on` and `enforce` mean the same thing for every `acad*` flag.** Both give the full behaviour.
  - All reads go through `academicFlag` / `academicFlagOn` in `libs/common-utils/src/academic-flags.ts`.
  - The runbook step "warn → on" is therefore correct for every flag.
- Any other value reads as `off`, and the service logs one warning per key and value. For example, `ON` or `true` read as `off`.
- Platform Core flags are not affected. `flag()` and `flaggedRefusal` are unchanged.
- A flag can be switched on for one tenant first: see [Per-tenant override](#per-tenant-override).
- For a feature switch (the flags with "—" in the warn column), `warn` behaves exactly like `off`. Flipping to warn is harmless, but it produces no signal.

## Per-tenant override

Any flag in the table can be set for one tenant before it is set for all of them, so `on` can be tried on the internal test tenant first. Platform Core flags have no override.

### Key format and precedence

- The override is an extra key in the **same** SSM parameter as the flag: `<flag>@tenant:<tenantId>`. For `acadGradeBandOverlap`, `acadStaffSelfLeave`, `acadStaffLeaveSheets`, `acadStaffAttendanceLeaveCheck`, `acadCoarseActivity`, `acadStaffNamesRead` and `acadLoginRole` it goes in `/edforge/core-flags/identity`; for every other flag, in `/edforge/core-flags/academics`. A tenant key in the wrong parameter has no effect.
- The tenant key wins over the global key. Without a tenant key (or with an empty one), the tenant reads the global key, and without that, `off`, as today.
- Tenant values read like global values: `on` and `enforce` give the full behaviour, `warn` counts, and anything else reads `off` with one log line naming the tenant-qualified key. An unknown tenant value does **not** fall back to the global value.
- The tenant is the one in the caller's verified token, or the job's own tenant for queued work. The `x-tenant-id` header never selects an override.
- The id must match exactly (case and spaces included). A typo is silently ignored and the tenant reads the global value, so always confirm one visible behaviour after writing a key (see below).

### Writing a key

The parameter is one JSON map, so every flip reads the whole map, changes it, and writes it back. Write it as compact JSON (`jq -c`): a Standard-tier parameter holds at most 4 KB, and tenant keys are meant to be short-lived. Keep tenant ids out of commits, PRs, issues and deploy evidence.

```bash
set -euo pipefail
umask 077
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
aws ssm get-parameter --name /edforge/core-flags/academics --query Parameter.Value --output text > "$WORK/before.json"
jq -c '. + {"acadRollNumbers@tenant:<test-tenant-id>": "on"}' "$WORK/before.json" > "$WORK/after.json"
test "$(wc -c < "$WORK/after.json")" -lt 4096
aws ssm put-parameter --name /edforge/core-flags/academics --type String --overwrite --value "$(cat "$WORK/after.json")"
aws ssm get-parameter --name /edforge/core-flags/academics --query Parameter.Value --output text | jq -e '."acadRollNumbers@tenant:<test-tenant-id>" == "on"' > /dev/null
# The map after the write, for example: {"acadStrictDtos":"off","acadRollNumbers":"off","acadRollNumbers@tenant:<test-tenant-id>":"on"}
```

- Each function instance caches the map for 60 s, so a write, a change or a removal takes up to 60 s. Wait at least 60 s before checking.
- **Write no tenant key until the deployed code is shown to honour them.** The first key is a feature switch on the test tenant, for example `acadRollNumbers`: once `PUT /academics/sections/{id}/roll-numbers` stops returning 409 `ROLL_NUMBERS_DISABLED` for the test tenant, the code is live and the id is right. If it still returns 409 after 60 s, remove the key and stop.

### Rules

- **No opt-outs.** A tenant key is only ever used to switch a flag on early for the test tenant. Never set a global `on` (or `warn`) with a tenant `off`: code older than this override ignores tenant keys, so a rollback would silently switch the flag on for that tenant.
- **Rollback.** Before redeploying code older than this override (for example the Wave 1 release `250e8d86`), remove every tenant key. Removing one is an off-after-on change for that tenant, so check the next rule first.
- **Removing a key** returns the tenant to the global value. When the global value is lower than the tenant's, this is an off-after-on change and follows the "Off after on safe?" column. For example, removing a tenant `on` for `acadCourseArchive` while the global value is `off` is **not** safe: the test tenant's archived courses stay archived and cannot be unarchived. The normal order is to promote the global value first, so that removing the key changes nothing.
- The holds below (A and B) govern the global value. A tenant key for the test tenant is allowed; its effect on the test tenant's own analytics output is expected.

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
| acadStaffSelfLeave | identity | — | A staff member asks for their own leave (`POST /staff/{staffId}/leave`, lands pending) and withdraws it while pending (`PATCH /staff/{staffId}/leave/{leaveId}/cancel`; 403 LEAVE_SELF_DECIDED once decided), #2374. Off = 403 STAFF_WRITE_FORBIDDEN unless tenant admin or the school's principal | Yes. Requests already made stay pending for the principal to decide |
| acadStaffLeaveSheets | identity | — | Whoever decides staff leave may reopen an approved or rejected request (`PATCH /staff/{staffId}/leave/{leaveId}/reopen`) and name a cover teacher per date, class and period (`PUT /staff/{staffId}/leave/{leaveId}/cover`), #2696. Off = 404 LEAVE_SHEETS_DISABLED | Yes. Reopened requests stay pending; cover already named keeps applying |
| acadLeaveSheetReads | academics | — | The ranged timetable takes `staffId` in place of `scope`, and the student leave queue carries each student's name and class, #2696. Off = 409 for `staffId`, queue unchanged | Yes |
| acadStaffAttendanceLeaveCheck | identity | — | Marking a staff day (`PUT /schools/{schoolId}/staff-attendance/{date}`) refuses `present`, `late` or `half_day` for someone on approved full-day leave that date: 409 STAFF_ON_APPROVED_LEAVE with `staffIds`. Only entries that are new or whose status changed versus the stored day are checked; half-day and hours leave are not refused, #2429 | Yes. Days already marked stay as they are |
| acadCoarseActivity | identity | — | `GET /users/summary?view=presence` adds `activityBand` (`now`, `today`, `yesterday`, `earlier`; days in the tenant's timezone) to every item, and a caller who asks for their own id gets their own row with its exact `lastSeenAt`. Colleagues' exact times stay leader-only either way | Yes (read-time only) |
| acadStaffNamesRead | identity | — | `GET /schools/{schoolId}/staff/names?ids=` answers name and role only for up to 50 named staff ids who are current staff at the school, to anyone holding an active role there (families included). Off = 404 STAFF_NAMES_DISABLED | Yes (read-time only) |
| acadLoginRole | identity | — | `POST /staff/{staffId}/account` takes an optional `role` (a staff role) and `schoolId`, and gives it with the login through the same role assignment, checks and audit row as the role screen. Off = 400 LOGIN_ROLE_DISABLED when a role is sent; without one nothing changes | Yes (roles already given stay) |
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
| acadResidenceRoomRules | academics | — | Room floor, corridor place, who a room suits and an out-of-use reason (`PUT .../residences/{id}/rooms/{roomId}`, occupancy, #2440). Giving a bed outside the room's rule answers 200 with a `ROOM_RULE_MISMATCH` warning (`ROOM_RULE_UNKNOWN` when the gender or grade cannot be read); an out-of-use room refuses with 409 ROOM_OUT_OF_USE. Needs `acadResidential` on. Off = saving the new fields is 409 RESIDENCE_ROOM_RULES_DISABLED, no warnings, the fields are not returned | Yes. Saved fields stay on the room and show again when it is turned back on |
| acadBusTracking | academics | — | Live bus location from the driver's phone with the driver's own consent (`/academics/transport/location-consent`, `/routes/{id}/trips`, `/live`, `/students/{id}/bus`, #1935 C4.8). Needs `acadTransport` on. Off = 404 BUS_TRACKING_DISABLED | Yes. Only the latest fix of a running trip is kept; nothing remains after the trip |
| acadTransportStopTimes | academics | — | Stop times from real trips (#2436): the driver's phone, or the first scan at a rider's stop, says when the bus reached and left each stop (`POST /routes/{id}/trips/{tripId}/stops`); the trip view gains `stops` and `lateMinutes`; `GET /routes/{id}/stop-times` gives the median per stop over the route's last 20 trips; a trip nobody ends closes 30 minutes after its last stop (never later than 4 hours). Needs `acadTransport` and `acadBusTracking` on. Off = 404 TRANSPORT_STOP_TIMES_DISABLED, no new fields, no early close | Yes. Stop ids and times only, never a position; kept as long as ride rows (90 days) |
| acadTransportTripEvents | academics | — | The driver reports a delay or asks for help on a running trip (`/routes/{id}/trips/{tripId}/events`), the transport office sets a stand-in bus for one day and direction (`/routes/{id}/stand-in`) and the help phone (`/transport/settings`), vehicles take a bus colour, and a family's bus view names the crew by first name with the plate (#2435). Needs `acadTransport` and `acadBusTracking` on. Off = the new routes and `busColour` answer 404 TRANSPORT_TRIP_EVENTS_DISABLED and trips read as before | Yes. Delays and help live on the trip row and go with it; a stand-in row goes two days after its date |
| acadTransportFees | academics | — | A route's transport fee bills each rider through finance (#1935). Off = routes still link a fee, nothing is billed; closing a period still happens, so turning it off cannot leave a student billed. Needs `acadTransport` on and the route's fee to be an active opt-in transport fee | Money: yes. Writes finance fee assignments from the first day on the route to the day before a move to another fee, or through the day the student is taken off |
| acadTransportRiderDays | academics | — | A rider's trip directions (`to_school`, `from_school`) and weekdays (0 Sunday to 6 Saturday) (#2437): `directions` and `days` on `PUT /academics/transport/assignments/{studentId}` and on each rider and assignment read, `direction` and `date` on `GET /routes/{id}/riders`, `ridersByDirection` and `ridersByDay` on routes (everyone assigned, not one date), seats checked per direction and weekday. Needs `acadTransport` on. Off = directions and days on a write and the riders filters are 409 TRANSPORT_RIDER_DAYS_DISABLED, and the counts are absent; a rider's stored directions and days are kept | No. A rider with none stored rides both directions every day; a fee bills the assignment whatever its directions and days |
| acadBusAides | academics | — | A bus aide: a staff member assigned to a vehicle or route (`aideStaffId`) who rides the bus, reads only their own bus at `/academics/transport/my-trips` and records boarding on its running trip, by card or by a tap on the child (`studentId`) (#2403). Needs `acadTransport` and `acadBusTracking` on. Off = 409 TRANSPORT_AIDES_DISABLED on an aide write, 404 TRANSPORT_AIDES_DISABLED on my-trips, aide and tapped scans refused | Yes. The aide sees the names and stops of their own bus's riders only; no family contacts or fees |
| acadTransportPlanChanges | academics | — | A guardian or the school says a child is not riding a trip (`POST` and `DELETE /academics/transport/students/{id}/plan-changes`, #2432). The student's bus view and the route's riders show `notRiding`. Needs `acadTransport` on. Off = 404 TRANSPORT_PLAN_CHANGES_DISABLED and no `notRiding` field | Yes. A change is removed a day after its last date |
| acadTransportPush | academics | — | Bus alerts to guardians also go as a push ("There is an update about the school bus.", no child, route or stop named). Needs `acadSystemMessages` on. Off = in-app only | Yes |
| acadQrScan | academics | — | QR scan station marks (`POST /academics/section-attendance/scans`, #1934). Needs `acadDayState` on | Yes. Scanned marks stay and read like any other |
| acadDevices | academics | — | Attendance devices: register RFID readers, biometric terminals and QR stations with a per-device key, and map card UIDs or enrolment numbers to students and staff (`/academics/devices`, #1934 follow-up). `POST /academics/devices/events` turns a device's reads into present marks through the QR scan path, so it needs `acadDayState` on; every resolved read, staff and exits included, is also kept on a per-person day log (first in, last out; 400-day expiry) read at `GET /academics/devices/punches`. No biometric data is stored | Yes |
| acadCollectors | academics | — | Who may collect a student and who must never be handed the student (`/academics/students/{id}/collectors`, `/collectors/photo-uploads`, `/collectors/friend-candidates`, `/collectors/{collectorId}/photo`, `/collector-requests`, `/never-hand-to`, and the gate's `/academics/transport/collectors`, which also needs `acadTransport`; #2431). A guardian adds dated collectors (1 to 7 dates in the next 14 days) for their own child, with a scanned photo and a classmate's family by one-day token; the school administration keeps the standing and never-hand-to lists; a warden reads the boarders of their residences (needs `acadWardens` on). A guardian never sees never-hand-to; a collector matching it is left out of every hand-over read and shows as `needsOfficeCheck`. Names, relationships and photos only, never contact details. Off = 404 COLLECTORS_DISABLED A collector's photo file is deleted 30 days after the collector is removed or their days end, or the student leaves (every stored version; needs the tenant-template stack deploy for the worker's permission). | Yes. Dated entries stop counting after their last date and expire two days later; removed entries stay as tombstones; photo uploads, classmate tokens and repeat keys expire after a day or two |
| acadAttendanceNudge | academics | — | Remind a teacher whose attendance register is missing: `POST /academics/approvals/nudges` with `reason: attendance_not_taken` (#2420). Admin, principal and vice principal only. Needs `acadApprovalsInbox` on; sends through `acadSystemMessages` | Yes. Reminders already sent stay in the inbox |
| acadScoreSheets | academics | — | Score sheets per paper, classroom and part: entering, submitted, checked, locked, with who and when (`/academics/exams/{examId}/score-sheets`, #2380). A mark on a sheet that is not entering is refused (409 SCORE_SHEET_NOT_OPEN); after checking it changes only through an approved change request (`/score-change-requests`). Score writes name the version read (409 SCORE_VERSION_CONFLICT with who changed it), keep their source and a per-version history (`/scores/{scoreId}/history`). Off = the routes are 404 SCORE_SHEETS_DISABLED and score writes behave as before | Yes. Sheet, change request and history rows stay; at off they are not read and marks are writable again in any sheet state |
| acadScoreSharing | academics | — | A teacher shares one gradebook assignment (`PUT`/`DELETE /academics/grades/section/{sectionId}/shares/{assignmentId}`); students and their families read their own score on shared assignments (`GET /academics/grades/shared-scores`) before the term grade is final. Comments are not included. Off: the routes answer 404. |
| acadResultsRead | academics | — | Published result cards on `GET /academics/result-cards` and `/{cardId}` (with `schoolId`) for callers without `result-cards:view`: a parent reads their own child's, a student their own, a class teacher their class's for the current school year. Drafts are never returned; a family gets no rank or class figures. Off = 403 as before | Yes. A read only |
| acadCoverOffers | academics | — | Cover a class for one day (`/academics/cover-offers`, #2392): who is free in a period, offer it to free teachers, the first to accept becomes that day's substitute (a dated staff-section link; the classroom's staff is not changed). With it on, the timetable read shows accepted cover and the substitute's classroom scope includes the covered classroom that day. Off = 404 COVER_OFFERS_DISABLED | Yes. Cover links stay stored and are read again when it is back on |
| acadCoverAssign | academics | acadCoverOffers | Adds to class cover: give a period to one free teacher at once (`assign`), ask again (`remind`, once in ten minutes), and tell a teacher who is asked or assigned (app inbox and push, needs `acadSystemMessages`). Off = 404 COVER_ASSIGN_DISABLED for assign and remind; asking sends nothing | Yes. Assigned cover stays and can be cancelled |
| acadLeaveNotice | academics | acadSystemMessages | Tells a staff member (app inbox and push) that their leave was approved or declined, within about five minutes. Off = nothing is sent | Yes |
| acadCardAttendance | academics | — | Publishing a result card keeps the term's attendance on it (`attendance` on the card): days marked, present, absent, late, excused, half days, the rate and the school days expected. A scheduled publish uses the term dates and school days as they were when its time was set, so a time set while this was off keeps no attendance. It does not change after publish. Off = no `attendance` field | Yes. Cards already published keep what they have |
| acadResultsSchedule | academics | — | Set, change and cancel the time an exam's results publish on their own (`/academics/exams/{examId}/results-schedule`, #2381). At that time the worker runs the same bulk publish as `POST /academics/result-cards?action=publish`. Off = 409 RESULTS_SCHEDULE_DISABLED on set or change; reading and cancelling still work | Mostly. See note F |
| acadClassroomStream | academics | — | The classroom stream and its comment routes (404 STREAM_DISABLED when off) | Yes. Comments stay stored and are unreadable until it is on again |
| acadLessonPlan | academics | — | The ordered lesson plan per classroom (`GET /academics/sections/{id}/lessons/plan`, `PUT .../lessons/order`) and the leaders' coverage summary (`GET /academics/lesson-coverage`, #2389). Needs `acadLessonLog` on. Off = 404 LESSON_PLAN_DISABLED; the lesson log routes are unchanged | Yes. A saved order stays and is read again when the flag returns |
| acadIncidents | academics | — | Incidents (`/academics/incidents`, #2419): report, list, open, edit, note, close and tell the family, one child at a time, with the family's "I've read it". Rights follow the privacy review's table: leaders and the counselor read all at their school, teachers, office staff and nurses only their own reports, a warden (needs `acadWardens` on) the incidents of students in their own residences; a family with a live guardian link sees only the message the school sent about its own child. Telling the family sends an in-app note and a push with a neutral preview through `acadSystemMessages` (no text in it, no SMS); with that off the notice is still recorded. Needs the `incidents` permission resource from the roles change. Off = 404 INCIDENTS_DISABLED | Yes. Incident rows stay and read again when switched back on; nothing is deleted |
| acadHealthRoom | academics | — | Health room (`/academics/health-room`, #2384, #2542): visits, medicine orders and doses (nurse, tenant admin and the child's own family only), the nurse's day view, a teacher's presence list and what a family was told. The nurse and the tenant admin read and write; the principal and vice principal see who, since when and what next; a teacher only that a student of theirs is there; a family with a live guardian link only the words the school sent about its own child; nobody else. Full reads and writes are audited. Off = 404 HEALTH_ROOM_DISABLED; never turned on by the test tenants' all-on list | Yes. Rows stay and read again when switched back on; nothing is deleted |
| acadCounselorFollowUps | academics | — | The counselor's follow-ups: students with an absence over the last school days that nothing explains (`GET /academics/attendance/follow-ups`, #2393). Counselor and Principal at the school only. Off = 404 FOLLOW_UPS_DISABLED before any role check or read. Scope is per tenant: there is no per-school override yet, so `acadCounselorFollowUps@tenant:<id>` turns it on for every school of that tenant | Yes. Read-only; nothing is written |
| acadWatchList | academics | — | The counselor's watch list (`/academics/watch-list`, #2499): students a counselor (or the tenant admin) adds and students matching a line the school sets. Counselors and the tenant admin see it; a principal or vice principal only when the school lists the role. Off = 404 WATCH_LIST_DISABLED before any role check or read. Scope is per tenant | Yes. Entries, settings and their audit rows stay; nothing else reads them |
| acadSchoolSearch | identity, academics, finance | — | The school search (#2401): `GET /schools/{schoolId}/search` (identity, staff), `GET /academics/schools/{schoolId}/search` (students, contacts, classes), `GET /finance/schools/{schoolId}/search` (invoices, receipts). Each service reads the key from its own parameter. Off = 404 `FEATURE_DISABLED` with the flag name, before any permission check; a service left off only drops its own groups. Shown in `GET /academics/flags/my` from the academics parameter | Yes. Read-only |
| acadStudentEntrySource | academics | — | `entrySource` (`admission`, `transfer`, `import`) on the student list and single read for staff, from the year's enrollment, so imported pupils are not listed as new. Off = field absent | Yes. Read only |
| acadClassTeacherRead | academics | — | Read who is class teacher of which classes (`GET /academics/sections/class-teachers`, #2376). Off = 404 CLASS_TEACHER_READ_DISABLED | Yes. Read only |
| acadClassDay | academics | — | A class's whole day for any of its teachers (`GET /academics/sections?view=timetable&classOf={sectionId}`). Off = 404 CLASS_DAY_DISABLED |
| acadAttendanceDaySheets | academics | — | Overview, trend, dashboard, alerts, chronic absence, student trends, list rates and the monthly report read a stored copy of each school day (`ATTDAYSHEET#`) while that day has not changed. Off = they read the rows; answers are the same either way. Switch-on steps: [attendance-day-sheets.md](attendance-day-sheets.md) | Yes. Stored days stay and are not read |
| acadStaffCoverRead | identity | — | Staff read who covers whom, names and dates only (`GET /schools/:schoolId/leave?view=cover`), so a class's day shows cover. Needed with acadClassDay; off = the day says cover is unavailable |
| acadFamilyHomeroomName | academics | — | The child's homeroom teacher's name on a guardian's leave list (`GET /academics/students/:studentId/leave-requests`). Off = field absent | Yes. Read only |
| acadFamilyDueWork | academics | — | A student's or guardian's due work across classrooms (`GET /academics/classwork/due`, #2679). Off = 404 CLASSWORK_DUE_DISABLED | Yes. Read only |
| acadFamilyCount | academics | — | `GET /academics/dashboard/overview?include=families` adds `familyCount`, the households with a child enrolled on the day (#2404). School-wide staff only. Off = 404 FAMILY_COUNT_DISABLED for that include; the overview without it is unchanged. Clients read the switch from `GET /academics/flags/my` before asking. Per tenant at the finest: there is no per-school override | Yes (read-time only) |
| acadAttendanceMarkerName | academics | — | `GET /academics/students/:id/attendance` adds `markedByName` on marks other than present, for staff only; a parent or student never gets it | off |
| acadAddClass | academics | — | A whole class in one save (`POST /academics/sections?mode=add-class`): one classroom per subject of another class of the grade, with its subject teachers, all written or none. Tenant admin and principal only; a repeat of the same `requestId` returns the first answer. Off = 404 ADD_CLASS_DISABLED. Per tenant at the finest | Yes. Classrooms it made are ordinary classrooms and stay |
| acadExamPaperSetters | academics | — | Who writes each exam paper: `setterStaffId` on PATCH `/academics/exams/:examId/courses/:examCourseId` (#2426). Off = 409 EXAM_PAPER_SETTERS_DISABLED | Yes. Chosen names stay and are still returned |
| acadHealthAlert | academics | — | The nurse can write a student's short health alert (`PUT /academics/students/:id/health-alert`). Reading alerts (`GET /academics/schools/:schoolId/health-alerts`) is not switched | Yes (written alerts stay readable) |
| acadClassFix | academics | — | `POST /academics/schools/{schoolId}/students/{studentId}/class-move` (leave every classroom of one class and join every classroom of another, all written or none) and `/grade-correction` (grade on the student record and the year's enrollment together). `enrollment:edit`; a repeat of the same `requestId` returns the first answer. No family message. Off = 404 CLASS_FIX_DISABLED. Per tenant at the finest | Yes. Memberships and grades it wrote stay |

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

### F. `acadResultsSchedule` off after on (#2381)

- Off is the emergency stop: a time already set does not publish while the switch is off (or cannot be read). At that time the schedule is marked failed with RESULTS_SCHEDULE_SWITCHED_OFF and the school's leaders get an in-app message; they can publish by hand. This differs from scheduled classwork (note D).
- Cancelling and reading the schedule work at off; setting or changing a time does not.
- Published result cards stay published: publishing is one-way.
