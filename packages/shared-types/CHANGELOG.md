# Changelog — `@aibrains/shared-types`

All notable changes to the package are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/), versioning follows [SemVer](https://semver.org/) — but note the `~3.24.4` zod pin in CLAUDE.md and the `~` pin convention for consumers (caret on a 0.x version is a footgun, see EdForge memory `edforge_shared_types_caret_pin`).

History before 0.39.0 lives in git log — this changelog starts at the release where per-release notes became a standing requirement (Sprint 1 of the dev-tenant-system project, ground rule from `docs/dev-tenant-system/SPRINT-PLAN.md`).

## [Unreleased]

### Added
- Paper check: `staff_id_card` in `CHECKABLE_PAPER_TYPES`.
- `samePerson` on the staff, account, parent-account, student-account and Give a login requests (`samePersonAnswerSchema`): the answer to “is this the same person?”.
- Paper check: `invoice`, `receipt`, `statement` and `credit_note` in `CHECKABLE_PAPER_TYPES`.
- Messaging: `lastSender` on a conversation summary (`you`, `office` or a member's name).
- Academics transport: the office records a missed drop or bus check after a trip; `recordedLateAt` on a trip check.
- Academics transport handovers: `notAtStop` and `staysOnBus` scan events, `handedToCollectorId`, `waitedSeconds`, the empty-bus check, and the matching ride and trip fields.
- Academics transport: the school's transport rules (`updateTransportRulesSchema`, `TransportRules`, `TransportRulesView`).
- Academics transport: `rules` and `aideMissing` on a my-trips item.
- Academics transport: `paperOverrideSchema`, `VEHICLE_PAPER_GATE_KINDS`.
- Academics residence passes: optional `collectorId` on create and mark-out; `collectorId`, `lateNoticeAt` and `familyLateNoticeAt` on the pass; `extendResidentialLeaveSchema`.
- Academics residence, family side: `familyResidentialLeaveSchema`, `familyLeaveAgreementSchema`, `FamilyResidentialPass`, `StudentRoomResponse`; `familyAgreement` on a residence pass.
- Academics transport: the Missing case (`raiseMissingSchema`, `closeMissingSchema`, `missingListQuerySchema`, `missingCaseSchema`).

## [0.131.0] — prepared 2026-12-25 (publish is an owner action)

### Added
- Academics transport: `TransportSettingsView`, read with `GET /academics/transport/settings?schoolId`.
- Residence leave: `collectorCheck` on a leave, and `collectedBy` on its exit (`residentialLeaveExitSchema`).
- Health room: `setHealthRoomSchema`, `place` on a visit, `readings` and `removeReadingAt`, `room` on the day view.
- Academics: the dashboard overview response (`dashboardOverviewSchema`, `DashboardOverviewDto` and its parts).
- Health room: `temperatureC` on a visit.
- `sectionTimetableQuerySchema`: `classOf`. `schoolLeaveQuerySchema`: `view=cover`.
- Academics transport: `landmark` on a route stop.

## [0.130.0] — prepared 2026-12-25 (publish is an owner action)

Contracts for backend release 4. No export is removed. Every new feature is behind a switch that is off unless a school has it on.

### Changed
- `inquiryListResponseSchema` gains list paging (#2584). Page through it rather than reading `items` as the whole list.
- Transport plan change is now a union of `notRiding` and `otherCollector`. Exhaustive switches on `kind` must handle both.
- Cover offer actions gain `release`. Exhaustive switches on the action must handle it.

### Added
- Academics: collectors and never-hand-to (`collectors.schema`, #2431); health room visits and medicine (`health-room.schema`, #2384); counselor watch list (`watch-list.schema`); muting a conversation, leaving a staff group and conversation recipients; guardian form reminders; correcting a class section's start date; `subjectPassed`.
- Academics transport: stop-reached events, stop times and unaccounted riders (#2436).
- Finance: counter payment method switches (#2358); one online payment for several bills (#2366); credit note history; section breakdown on the dashboard.
- Smaller optional fields on attendance, classroom stream, device, incident, notice, people tags, promotion, student, billing agreement, discount rule, fee structure, invoice, money request, refund, calendar date and staff access contracts.
- Academics: optional `unknownSessionIds` on the course usage summary (`courseUsageResponseSchema`), the sessions whose offerings are not counted.
- Academics transport: `bus` (label, colour, plate) on the student bus view; `vehicle.plate` and `vehicle.busColour` on my-trips; `notRiding` and `otherCollector` declared on my-trips riders. A running trip on my-trips now carries the same stop, delay and help fields as the live read, with `helpPhone`.
- Academics transport: plan change `kind: 'otherCollector'` with `collectorId`; `otherCollector` on the student bus view, route riders and my-trips riders, and `notRiding` on my-trips riders (#2432).
- Academics: cover offers take `action: 'release'` (cancel an accepted cover), with optional `version`; the offer answers `released` and `substituteNotified`.
- Identity: optional `leaveWaiting` on the staff summary (`staffSummarySchema`).
- Identity: optional `familiesSee` on a calendar event (`calendarEventSchema`). `false` hides the event from parents and students; absent reads as before.
- Academics transport: `crew.busLabel` on the student bus view; `driverFirstName` and `aideFirstName` per trip and `today` on the my-trips response.
- Academics: optional `studentId` on the day attendance list query (`attendanceListQuerySchema`).

## [0.129.0] — prepared 2026-12-24 (publish is an owner action)

Contracts for backend release 2. Additive except for the items under Changed. Every new feature is behind a switch that is off unless a school has it on.

### Changed
- `MESSAGE_OUTCOME_REASONS` widened with `register_not_final` (#2373). Exhaustive switches or label maps on the reason must handle it.
- `boardingScanSchema`: `code` is now optional, because a scan may carry `studentId` instead (#2403). Code that reads `code` from a parsed scan must handle `undefined`.
- `approvalNudgeRequestSchema` is now a union by `reason` (`marks_not_entered` or `attendance_not_taken`, #2420). Code that reads `examId` from `ApprovalNudgeRequestDto` must check `reason` first.

### Added
- Academics: classroom stream and its comments (`classroom-stream.schema`); exam score sheets, change requests and score history (`exam-score-sheet.schema`, #2380), with optional `expectedVersion` and `source` on score writes; cover offers and free staff (`cover-offer.schema`, #2392); incidents (`incident.schema`).
- Academics: lesson plan order, topic state and coverage (lesson log).
- Academics messaging: conversation office state (assign, close), attachment thumbnails and `attachmentIds`, `readOnly` on the WhatsApp queue.
- Academics notices: `allowComments`, readers list and remind result.
- Academics residence: room floor, position, who the room suits and out of use; hostel fee preview.
- Academics transport: bus colour and aide, rider days and directions, plan changes and not-riding entries, trip events, stand-in, settings, crew trips.
- Academics approvals: attendance nudge request, and `approvalNudgeResponseSchema` with each classroom's outcome (#2420).
- Finance: billed-twice decisions (`billed-twice.schema`) and draft duplicates (`draft-duplicates.schema`).
- School search (#2401): optional `student` facts (`gradeLevel`, `classSection`, `studentNumber`) and `invoice` facts (`studentName`, `billingPeriod`, `amountDue`, `currency`, `dueDate`, `status`, `isOverdue`, `daysLate`) on `globalSearchRowSchema` rows, so the page writes the row's second line in the reader's language.

## [0.128.0] — prepared 2026-12-24 (publish is an owner action)

Contracts for backend release 1. Additive except for the items under Changed. Every new feature is behind a switch that is off unless a school has it on.

### Changed
- `formatCurrency`: sign-style symbols in English sit right next to the amount, minus first: `$143,280.00`, `-$500.00`, `£0.00` (was `$ 143,280.00`, `$ -500.00`). Applies to USD, EUR, GBP, CAD and AUD in the full and `short` modes (`compact` already had no space). Rupees (NPR, INR, Nepali digits included) and currencies shown by code (e.g. `JPY 1,000.00`) are unchanged; a recorded table of 220 rupee outputs pins that. Printed papers use this function, so USD/GBP/EUR papers change the same way and rupee papers do not.
- Finance approvals: `FINANCE_APPROVAL_KINDS` widened from `refund | agreement` to also include `credit_note`, `invoice_void`, `payment_void`, `instalment_plan`, `cheque_bounce`, `discount_rule` and `discount_rule_change` (money requests, #2357; listed only while `finMoneyApprovals` is on). Exhaustive switches on `kind` must handle them.
- Finance instalment plans: `state` widened with `awaiting_family` (approved, waiting for the family to agree). Exhaustive switches on `state` must handle it.
- Identity roles: `TransportCrew` added to the school role list (and its `transport_crew` key, #2403). Exhaustive switches on role must handle it.
- Finance refunds: status widened with `withdrawn` (with `withdrawnAt`). On the create body, `invoiceId` and `amount` are now optional, because a request can name `bills` instead (#2363); the parsed values may be `undefined`.
- Finance credit notes: `creditNoteCreateTypeEnum` widened with `sibling_discount` and `charged_in_error` (#2364).
- Academics documents: `DOCUMENT_OWNER_TYPES` widened with `vehicle` (#2387).
- Academics documents: `EXPIRING_DEFAULT_DAYS` changed from 30 to 60 (#2388). Callers relying on the default see papers expiring within 60 days.
- Finance audit: entity type `MONEY_REQUEST` and actions `refund_request.withdrawn`, `money_request.created`, `money_request.approved`, `money_request.declined` and `money_request.withdrawn` added.
- Academics inquiries: closing a lead as lost takes `lostReasonCode` or the free-text `lostReason`; the refine now reports on `lostReasonCode`, and `lostReasonCode` is refused unless `stage` is `lost`.

### Added
- Academics: `attendanceFollowUpsResponseSchema` and `attendanceFollowUpItemSchema` (types `AttendanceFollowUpsResponse`, `AttendanceFollowUpItem`) for `GET /academics/attendance/follow-ups` (#2393).
- Academics: `dashboardOverviewFamilyCountSchema` (type `DashboardOverviewFamilyCount`), the optional `familyCount` on `GET /academics/dashboard/overview?include=families` (#2404).
- Academics approvals inbox (#2406): optional `notForCaller` and `switchedOff` kind lists on `approvalInboxResponseSchema`. A kind in either list, or in `unavailable`, has no items and its `counts` entry is not a true 0.
- Finance: money requests (`money-request.schema.ts`: create, decide, withdraw and read shapes, #2357); refund requests that name their bills and how the money goes back (#2363); `canWithdraw` / `withdraw` and `targetId` on approval items; instalment plan agreement (`agreeInstalmentPlanSchema`, `agreedAt`, `agreedBy`, `agreedVia`); credit note reasons `sibling_discount` and `charged_in_error`, named by each school (#2364, behind `finCreditNoteReasons`); audit additions.
- Academics: class teacher read (#2376); course offering copy (#2382); dismiss a duplicate candidate pair (#2449); inquiry source filter, `INQUIRY_LOST_REASON_CODES`, note authors and `guardianPickupToConfirm` (#2385); school and vehicle paper kinds, vehicle documents and the exam routine paper (#2387); paper expiry warnings at 60 and 30 days (#2388); public paper check fields and check codes (#2386); masked primary guardian phone on the students list (#2456).
- Identity: view-only review role (#2395); bus aide role (#2403); `emergencyContacts` on the staff response (#2354).
- Search: one search across the school (`schemas/search`, #2401).

## [0.127.0] — prepared 2026-12-18 (publish is an owner action)

Contracts for batches 8 to 11 (handshake #2200). Additive except for the two items under Changed.

### Changed
- Academics inquiries: the admit body (`admitInquirySchema`) now takes either `admission` (the full body) or `fromLead` (the server builds the admission from the lead). `admission` went from required to optional, so the parsed type is `admission | undefined`, and the schema refuses a body with both or neither. Callers that read `body.admission` must handle `undefined`.
- Academics messaging: `channel` on `recordMessageConsentSchema` and `messageConsentSchema` widened from the literal `'sms'` to `'sms' | 'whatsapp'`. Code that narrows on `channel === 'sms'` or switches exhaustively must handle `'whatsapp'`.

### Added
- Academics: notices to a tag or saved group and notice announcements; staff and school documents with an expiry list; class daily diary; lesson plan and syllabus-coverage log; public inquiry link and follow-up reminders; family and student conversations, school office inbox, conversation attachments, WhatsApp tap queue and `WHATSAPP_BLOCK_REASONS`; student photo 96px copy and own-photo upload; class grade-sheet print and merged PDF; bulk scan inbox matcher; parent-teacher teacher links.
- Identity: school list cursor and the opt-in current-year summary; education-organization hierarchy status filter.


## [0.126.0] — prepared 2026-12-18 (publish is an owner action)

Contracts for batches 4 to 7 (handshake #2200). Additive except for the currency change under Changed.

### Changed
- Finance: `currency` on `createFeeStructureSchema`, `createCreditNoteSchema` and `createBillingAgreementSchema` went from `.default('NPR')` to `.optional()`. The parsed value is now `string | undefined`, not `string`. The service writes the school's own currency when it is omitted, answers 400 `TENANT_CURRENCY_MISMATCH` when a different one is sent, and 503 `TENANT_CURRENCY_UNKNOWN` when the school's currency cannot be read. Consumers that read `currency` from a parsed create body must handle `undefined`.

### Added
- Academics: approvals inbox and nudges; guardian forms; student leave; parent-teacher meetings; staff and family messaging (system inbox, preferences, web push, conversations); device events and punches; bus boarding scans and the student `ride` view; student import additions; student document legal hold and replacement.
- Finance: approvals read; cheque clearance on payments; audit and dashboard additions.
- Identity: `featureSwitches` on the tenant settings response; school-branded PDF template schemas.

## [0.125.0] — prepared 2026-12-17 (publish is an owner action)

Batch 3 contracts for the frontend (handshake #2200). Additive only; no existing field changes shape.

### Added
- Academics
  - Admissions inquiries: request, response, activity, summary and admit schemas; `INQUIRY_STAGES`, `INQUIRY_SOURCES` and related constants.
  - Transport and live bus: vehicle, route, stop, assignment and rider schemas; bus consent (`BUS_LOCATION_CONSENT_VERSION`), trip, live board and student bus view.
  - Devices: registry, key rotation and credential mapping schemas; `DEVICE_*` constants. Device responses never carry the key hash.
  - Classroom copy into the next year: `copyYearSchema`, `copyYearUndoSchema`, `copyYearResultSchema`, `copyYearUndoResultSchema`.
  - Library: request schemas plus title, copy, loan, fine and loan summary responses; `LIBRARY_COPY_STATUSES`, `LIBRARY_BORROWER_TYPES`.
- Identity
  - Year rollover runs: start, report step, undo and plan schemas, run and refusal responses, `ROLLOVER_*` step constants.
  - School leave: `schoolLeaveQuerySchema` and `SchoolLeaveResponse` (list, per-day counts, involving me).
- Finance
  - Year dues proposal: `yearDuesQuerySchema`, `yearDuesProposalSchema`, `YEAR_DUES_MAX_LIMIT`.
- Also ships the schemas merged on main since 0.124.0 (residential, roll call, dining, hostel fees and others).

## [0.115.0] — 2026-12-12

Scheduling (#1638, #1627): shifts as bell sets, the whole-school timetable and calendar date ranges. Additive only; no existing field changes shape.

### Added
- Identity
  - Bell schedule: optional `gradeLevels`, `startTime`, `endTime`, `dayType`; a bell with grades is a shift for those grades.
  - `shiftProfileResponseSchema.gradeBells` — each grade set's own resolved bell; `gradeLevel` on the response.
  - `bulkUpdateCalendarDatesSchema` accepts a `{ from, to }` range as well as `dates`; `BULK_CALENDAR_DATES_MAX = 100`; `bulkCalendarDates()` names the days a request touches.
  - Class period: `periodSet` on create, update and response.
  - `calendarBlockDeleteResponseSchema` / `CalendarBlockDeleteResponse` — `{ deletedChildren }` from `DELETE /calendar-blocks/:id`.
- Academics
  - `sectionTimetableResponseSchema`: `scope=school` with `limit`/`cursor`, `teacherLoad[]` (periods, covering), `nextCursor`, and `coverUnavailable` when the leave read failed.
  - `sectionTimetableQuerySchema`: `scope`, `limit` and `cursor`.

### Changed
- `bulkUpdateCalendarDatesSchema` refuses a request that gives both `dates` and a range, or only one end of a range.

## [0.114.2] — prepared 2026-12-08 (publish is an owner action)

Scheduling (#1627, story R4B-11 of #1628). Additive only.

### Added
- Identity
  - `shiftBellSchema`; `shiftProfileResponseSchema.bell` — the date's resolved bell (`source`: `calendar_date` | `effective_default` | `class_periods`) with each period's `classPeriodId` (nullable), times and order.
  - Bell schedule embedded periods: optional `classPeriodId`. Bell schedule list query `effectiveOn`.
  - `leave.schema`: `LeaveCoverItem` for `GET /schools/{schoolId}/leave?involving=me`; optional `substituteStaffId` on the approve body.
- Academics
  - `timetable.schema`: the day's ordered timetable (`GET /academics/sections?view=timetable`).
  - `studentSectionResponseSchema`: optional `room`, `meetings`, `periodId` (`roomNumber` kept).
  - `SECTION_TEACHER_CLASH` / `SECTION_ROOM_CLASH` meta: optional `otherClassPeriodId`.

## [0.114.1] — prepared 2026-12-08 (publish is an owner action)

Round 4 V1 close-out, Wave 2 (#1628). Additive only: new optional fields and new schemas. Consumers on `^0.114.0` pick it up.

### Added
- Common
  - `addressLandmarkSchema`; optional `landmark` (max 120) on `addressSchema`. An address is anchored by `street1` or by `wardNumber` + `municipality` (#498).
- Identity
  - User address: `province`, `district`, `municipality`, `wardNumber`, `landmark`. User, staff and current-user responses: `photoVersion`, `photoUrl`. Photo upload and complete schemas.
  - Staff address `landmark`.
  - School: `archived` status, `transitionSchoolStatusSchema`, `schoolStatusFilterSchema`, `schoolPurgeCountsSchema`, `schoolPurgeResponseSchema`, address `landmark`, response `logoVersion`.
  - `calendar.schema`: calendar feed list and create DTOs.
- Academics
  - `school-calendar.schema`: optional `terms`, `exams`, `fees`, `leave` layers (each nullable when its read failed).

### Changed
- `securityOverviewSchema.mfaEnabled` is nullable: `null` when the two-step state could not be read.

## [0.114.0] — prepared 2026-12-08 (publish is an owner action)

Round 4 V1 close-out, Wave 1 (#1628). Every response addition is optional or a new schema. Consumers on `^0.113.x` must bump.

### Added
- Identity
  - `currentUserProfileSchema.archetype` (optional); `tenantName` is now filled on `GET /users/me`.
  - `schoolAssignmentSchema.schoolStatus` (optional). `GET /users/me` leaves out assignments at `inactive`, `closed` or `archived` schools.
  - `updateSchoolConfigSchema.attendanceBacklogDays` (int 1–30) and the matching response field; `DEFAULT_ATTENDANCE_BACKLOG_DAYS = 5`.
  - `checkPermissionSchema.anySchool` (optional): check a permission at any of the caller's schools.
- Academics
  - `sectionResponseSchema.teachingRole` (`primary | co | staff`, optional).
  - `sectionsSummaryQuerySchema.teacher` (`'me'`) and `include` (`'classwork'`); each item gains `teachingRole` and `classwork` (`sectionClassworkSummarySchema`, every member nullable; `null` when it could not be computed).
  - `guardianContactSchema`, `attendanceListQuerySchema`, `attendanceListItemSchema` (`guardianContact`); `attendanceListResponseSchema` uses the item schema.
  - `attendanceBacklogSectionSchema`, `attendanceBacklogDaySchema`, `attendanceBacklogResponseSchema` for `GET /academics/attendance/summary?view=backlog`.
- Finance
  - `dashboard.schema`: `cashToday`, `draftTotals`, `pastDuePartiallyPaid`, `agreementCoverage`, `filters.excludeDrafts`, `overdueAccounts.scope`, and `notDue` / `dueToday` on the aging `Current` bucket.
  - `student-account.schema`: `studentAccountsListQuerySchema` (`sort`, `minDaysLate`, `limit`, `include`); rows gain `oldestDueDate`, `daysLate`, `payerContact`.

### Changed
- `attendancePolicyResponseSchema.schoolId` is nullable: `GET /academics/attendance/policy` without a `schoolId` returns the tenant default.

## [0.113.0] — prepared 2026-12-08 (publish is an owner action)

Ed-Fi Contact + StudentContactAssociation + Family unification (#1625, refs #1477, #1602). Response additions are optional; consumers on `^0.112.x` must bump.

### Added
- Academics
  - `contact.schema`: `contactPhoneSchema`, `contactEmailSchema`, `contactStudentAssociationSchema`, `contactResponseSchema`, `contactListQuerySchema` (`search`, `familyId`, `missingPhone`, `portalLink`, `mode=list|candidateMatches`, `limit`, `cursor`), `contactCandidateMatchSchema`, `contactListPageSchema`, `CONTACT_LIST_MODES` for `GET /academics/schools/:schoolId/contacts[/:contactUniqueId]`.
  - `guardianSchema.contactId` (optional): stamped by the server on every guardian row; sent on a new guardian only to link an existing Contact.
  - `familyResponseSchema.payerContactId` (optional); `familyGuardianSummarySchema`, `familyDetailResponseSchema` (`GET …/families/:familyId` adds `guardians[]` with `isPayer`).
  - `createFamilySchema.payerContactId` and `updateFamilySchema.payerContactId` (`null` unlinks).

### Changed
- `createFamilySchema.primaryContact` is optional: a create names `primaryContact` or `payerContactId` (the service refuses neither with 400).

## [0.112.0] — prepared 2026-12-07 (publish is an owner action)

Backend V1 close-out API batch (#1550, #1551, #1555, #1511; frontend #853, #854, #867, #869, #871, #872, #873). Every addition is optional or a new schema. Consumers on `^0.111.x` must bump: a caret on 0.x does not cross minors.

### Added
- Identity
  - `staffSummarySchema`: optional `byRole` (`Record<StaffRole, { active, inactive }>`) and `byDepartment` (`{ departmentId, departmentName, active, inactive }[]`, ids and names nullable).
  - `userSummarySchema` / `UserSummaryDto`: `{ total, invited, expired, active, disabled }` for `GET /users/summary`.
  - `staffScheduledChangeSchema` / `StaffScheduledChangeDto` (`scheduledId, employmentStatus, effectiveDate, reason?, notes?, createdAt, dueAt`) and `staffScheduledChangeResponseSchema` (`{ item | null }`) for `GET /staff/:staffId/employment-status`.
- Academics
  - `sectionSummaryItemSchema`: optional `sectionName`, `sectionNumber`, `courseId`, `courseName`, `courseCode`, `primaryTeacherId`, `primaryTeacherName`; gradebook gains optional `assessmentCount`, `totalCells`, `enteredCells`, `blankCount`, `zeroOnEverythingCount`, `ready`. `sectionsSummaryResponseSchema.isSchoolDay` (`boolean | null`).
  - `chronicAbsenceResponseSchema.schoolDays` (`number | null`).
  - `schoolCalendarDaySchema.name`; `schoolCalendarResponseSchema.blocks`; new `SCHOOL_CALENDAR_INCLUDES`, `schoolCalendarIncludeSchema`, `schoolCalendarBlockSchema`.
  - `examResponseSchema`: `resultCardsDraftCount`, `resultCardsPublishedCount`.
- Finance
  - `invoiceTotalsMonthByEnum`, `invoiceTotalsQuerySchema`, `invoiceTotalsFigureSchema`, `invoiceTotalsResponseSchema` for `GET /finance/schools/:schoolId/invoices/totals`.
  - `feeStructureUsageQuerySchema`, `feeStructureUsageItemSchema`, `feeStructureUsageResponseSchema` for `GET /finance/schools/:schoolId/fee-structures/usage`.
  - `billing-resolution.schema`: optional `duplicateInvoice.status`.
  - `billingAccountResponseSchema.studentStatus`; `studentAccountFilterSchema.enrollment` (`'active'`).
  - `paymentFilterSchema.familyId`.

## [0.111.0] — prepared 2026-12-06 (publish is an owner action)

Students list opt-in enrichment (#1615) and exam `?schoolId=` query contract alignment. Every addition is strictly optional/additive. Consumers on `^0.110.x` must bump: a caret on 0.x does not cross minors.

### Added
- `student.schema`: `STUDENT_LIST_INCLUDES` (`sections`, `attendanceRate`), `studentListIncludeSchema`, `studentListSectionSchema`, `studentListAttendanceRateSchema`, and optional `sections` and `attendanceRate` fields on `studentListItemSchema` (inherited by `studentListItemLimitedSchema`).
- `exam-score.schema`: `examScoreQuerySchema` (`{ schoolId: uuid }`) and explicit `?schoolId=` query contract documentation on exam-score create/update/bulk schemas.

## [0.110.0] — prepared 2026-12-05 (publish is an owner action)

Phone experience backend, Tier 1 and 2 (frontend #756; #1610, #1611, #1612). Every addition is an optional response field. Consumers on `^0.109.x` must bump: a caret on 0.x does not cross minors.

### Added
- `attendanceOverviewResponseSchema`: `effectiveMode` (the school's attendance policy) and `sectionCompletion.sections[].presentCount`.
- `dailyAttendanceSummarySchema.byGradeLevel[grade].recordedCount`.
- `staffSummarySchema.byAccessStatusScope` (`'on_staff'`): `byAccessStatus` now counts people on staff only.
- Finance dashboard summary: `overdueAccounts { over30, asOf }`, `agingReport[].accountCount`, `agingDueNext7Days` (`dueSoonBucketSchema`), `paymentsByGatewayAmount`, `recentPayments[].gradeLevel`.
- `billingAccountResponseSchema`: `overdueAmount` and `openInvoiceCount` (list items).
- `examResponseSchema`: `publishedAt` and `papersTotal` (list items).

## [0.109.0] — prepared 2026-12-03 (publish is an owner action)

Bulk PR 1 (#752). Consumers on `^0.108.x` must bump: a caret on 0.x does not cross minors.

### Fixed
- `bikram-sambat`: BS 2082 and 2083 month lengths corrected to `[31,31,32,31,31,31,30,29,30,29,30,30]` (2083 was 366 days). 1 Baishakh 2084 is now 2027-04-14. The PABSON 2083/2084 holiday fixtures were re-derived from their BS dates.

### Added
- `examStatusTransitionSchema`: `overrideReason` (10–500 chars) to close an exam before its end date, and `acknowledgeIncompleteRemarks` to publish with result cards missing remark or conduct.
- Exam scores: `notTaking` on create, bulk, update and response; `rawScore` is optional when `notTaking` is true.
- `manualPaymentGatewayEnum` (`cash`, `bank_transfer`, `cheque`, `esewa`, `khalti`, `fonepay`, `connectips`) used by `recordManualPaymentSchema`.
- Finance dashboard summary: `previousBalanceOutstanding` and `previousBalanceAccounts`.
- `sections-summary.schema`: `sectionsSummaryQuerySchema`, `sectionSummaryItemSchema`, `sectionsSummaryResponseSchema`.
- `familyListItemSchema.memberStudentIds`.

## [0.108.0] — prepared 2026-11-29 (publish is an owner action)

Opt-in fee structures and student fee assignments (#1589). Consumers on `^0.107.x` must bump: a caret on 0.x does not cross minors.

### Added
- `feeAssignmentModeEnum` (`grade` | `opt_in`) and `assignmentMode` on `feeStructureResponseSchema` (defaults to `grade`), `createFeeStructureSchema` (defaults to `grade`) and `updateFeeStructureSchema` (optional).
- `student-fee-assignment.schema`: `studentFeeAssignmentSchema`, `studentFeeAssignmentStatusEnum`, `studentFeeAssignmentListQuerySchema`, `bulkStudentFeeAssignmentSchema` (`STUDENT_FEE_ASSIGNMENT_BULK_MAX` = 200), `bulkStudentFeeAssignmentResultSchema` and `studentFeeAssignmentFailureCodeEnum`.
- `feeNotApplicableReasonEnum` gains `not_assigned`: an opt-in fee with no assignment covering the billing date.
- `invoiceBlockerCodeEnum` gains `FEE_NOT_ASSIGNED`: an invoice preview names an opt-in fee the student is not assigned on the billing date.
- `ledgerAuditSubjectTypeEnum` gains `FEE_ASSIGNMENT`; `ledgerAuditActionEnum` gains `fee_assignment.assigned` and `fee_assignment.ended`.

## [0.106.0] — prepared 2026-11-21 (publish is an owner action)

Academics Core Wave 1 (ACADEMICS_CORE_WAVE_1, #1279). One release for every Academics Core sprint; 0.106.0–0.118.0 were prepared per sprint and never published, so they ship together here. Consumers on `^0.105.x` must bump: a caret on 0.x does not cross minors.

### Wave 1 QA follow-up (ACAD-QA-1, promote then close)

#### Added
- `promotionEvaluationResponseSchema.endedEnrollments` (optional): cohort associations that have already ended (exited, or graduated by the year-end close), each with `enrollmentId`, `studentId`, optional `studentName`, `status` and `reason`. They are no longer evaluated or offered a decision, because the commit refuses every decision on them; promote, then close the year.
- `promotionCommitResponseSchema.chunksSucceeded` is documented as the chunks whose every decision committed (no shape change).

### S1 (1.B12 policy maths, 1.B09–1.B11 attendance contracts)

#### Added (Academics Core S1, ACAD-1.B12)
- `utils/academic-policy`: the one definition of school-policy arithmetic (ADR-03). `roundPercent`, `passMark`, `numericBands`, `letterBandFor` (round once, then the best band whose floor the mark reaches; terminal-fail letters never match a percent), `bandPasses`, `markState` (scored, missing, excused, blank), `isPrePrimary` and `isPrePrimaryCourse`, `attendanceDay` (one student counted once at their best weight), `attendanceRate`, `chronicDayWeight`, `absenceStanding` and `MIN_RECORDED_SCHOOL_DAYS`.
- `utils/academic-policy.fixtures`: the shared cases (`NEB_POLICY`, `LEGACY_INTEGER_POLICY`, `LETTER_CASES`, `MARK_CASES`, `PRE_PRIMARY_CASES`, `ATTENDANCE_DAY_CASES`, `ABSENCE_CASES`) that the server and the tenant UI both run.

#### Added (Academics Core S1, ACAD-1.B09)
- `attendanceOverviewResponseSchema.sectionCompletion`: each classroom carries optional `takenBy` and `takenAt` (who took today's register and when), and `unavailable: true` marks a classroom read that failed, so the counts are unknown rather than zero.

#### Added (Academics Core S1, ACAD-1.B10)
- `chronicAbsenceResponseSchema` and `chronicAbsenceStudentSchema` for `GET /academics/attendance/chronic` (items, total, tooNewCount, chronicThresholdPct, minimumRecordedDays, paging and `partial`).
- `attendanceAlertsResponseSchema` and `attendanceAlertSchema` for `GET /academics/attendance/alerts`, with `partial: true` when a date could not be read.

#### Added (Academics Core S1, ACAD-1.B11)
- `attendanceAlertsResponseSchema` gains the paging fields `hasMore` and `lastEvaluatedKey` (the request takes `limit` and `cursor`); `totalAtRiskCount` stays the full count.

### S1 (1.B07 strict bodies)

#### Added (Academics Core S1, ACAD-1.B07)
- `updateCourseSchema.isActive`: a course PATCH can activate or deactivate the course (#1254.1). The server audits both transitions.
- `updateAttendanceSchema.expectedVersion`: the school attendance PATCH carries the version it read, so the server can refuse a stale correction with 409 once the body is validated.

### S2

#### Added (Academics Core S2, ACAD-2.B01; adopts PR #1164)
- `schemas/academics/course-rules.schema`: the course integrity contract shared by create, update and the dry run. Blocking codes `COURSE_CODE_TAKEN` (409), `COURSE_GRADE_NOT_OFFERED`, `COURSE_GRADE_HAS_SECTIONS`, `COURSE_PREREQ_CYCLE` (`meta.cycle`), `COURSE_PREREQ_COREQ_OVERLAP`, `COURSE_CREDIT_TYPE_MISMATCH`, `COURSE_HAS_ACTIVE_SECTIONS` (`meta.sectionCount`) and `SECTION_STUDENT_GRADE_NOT_IN_COURSE`; warnings `COURSE_POSSIBLE_DUPLICATE` and `COURSE_GRADE_OUTSIDE_BAND`; `courseRuleIssueSchema` (a union on `code`, each with its `meta`), `COURSE_ERROR_HTTP_STATUS`.
- Request and response schemas for `POST /academics/courses/validate`, `GET /academics/courses/code-availability` and `GET /academics/courses/:id/impact`.
- `validateCourseRequestSchema` names the school at the top level in both modes (`{ mode, schoolId, course }`); a create draft's own `course.schoolId`, when sent, must equal it. The permission guard reads that top-level school, so the school authorised is the school evaluated (ACAD-REVIEW-14).
- Helpers `allowedCreditTypes`, `defaultCreditType`, `subjectGradeBand`, `gradesOutsideBand`, `isSameGrade`, `isGradeInList`, `gradesNotIn`, `suggestCourseCode` and `COURSE_CODE_SUBJECT_MNEMONIC`.

#### Added (ACAD-2.B03)
- `courseWriteResponseSchema`: the course create and update response, with an optional `warnings[]` (`COURSE_POSSIBLE_DUPLICATE`, `COURSE_GRADE_OUTSIDE_BAND`) that never blocks the save (#1253.3).

#### Added (ACAD-2.B04)
- `courseUsageQuerySchema`, `courseUsageItemSchema` and `courseUsageResponseSchema` for `GET /academics/courses/usage`: offerings, active sections, distinct teachers and enrolled students per course for an academic year (#1253.2).

#### Added (ACAD-2.B08)
- `archetype/curriculum-config`: `ARCHETYPE_CURRICULUM_TABLE`, `getArchetypeCurriculum` and `curriculumBandForGrade` (ADR-10). PABSON carries the CDC NCF 2076 bands (pre-primary, 1–3, 4–8, 9–10, 11–12) with compulsory subjects by academic subject id, the Grades 9–10 optional group and the Grades 11–12 streams; GENERIC has empty defaults (#1256.1).
- `schemas/academics/grade-level-rules.schema`: `archetypeCurriculumSchema` and its parts, `gradeLevelRulesQuerySchema`, `gradeLevelRulesResponseSchema`, `localSubjectReplacementSchema` and `setLocalSubjectReplacementSchema` for `GET /academics/grade-level-rules` and `PUT /academics/grade-level-rules/local-subject` (#1256.2).

#### Added (ACAD-2.B05)
- `courseRequirementSchema` (`compulsory | optional | school_added`) and `deriveCourseRequirement`, the tenant UI's rule for courses saved without one (#1254.2). `createCourseSchema` and `updateCourseSchema` accept `requirement`; `courseResponseSchema.requirement` is always present (stored or derived). `courseTypeSchema` is documented as the level characteristic, with `required`, `elective` and `enrichment` kept as legacy requirement values.
- `ArchetypeCurriculum.requirementLabels` and `gradeLevelRulesResponseSchema.requirementLabels`: how each archetype names the requirements (PABSON Compulsory / Optional / School-added; GENERIC Required / Elective / School-added).

#### Added (ACAD-2.B06)
- `CurriculumBand.creditHourDefaults` (`curriculumCreditHoursSchema`) and `courseCreditExpectation`, which tells "not credit-bearing" (pre-primary), "defaults" and "no default" apart (#1254.3). PABSON carries a seed for Grades 4–5, 6–8 and 9–10, for the owner to confirm; Grades 1–3, 11–12 and GENERIC have none.
- Warning codes `COURSE_CREDITS_NOT_EXPECTED` and `COURSE_CREDITS_DIFFER_FROM_DEFAULT`, and the `credits` rule field.

#### Added (ACAD-2.B07)
- `updateCourseSchema.archived`, `courseResponseSchema.archived` (always present) and `archivedAt`, and `courseFilterSchema.archived` (`true` | `any`): an archived state separate from `isActive`, left out of course lists by default (#1254.4; POL-A6 recommended default).

#### Added (ACAD-2.B09)
- `reportingBandOverlaps` (and `ReportingBandOverlap`): reporting bands enabled beside the school labels that report as them (ECD with PG/NUR, PPC with LKG/UKG), by the GradeLevelDescriptor aliases (#1256.3).
- `updateSchoolGradeLevelsSchema.confirmBandOverlap`: accept such an overlap on purpose; not stored.

#### Added (ACAD-2.B10)
- `unplacedStudentsQuerySchema`, `unplacedStudentsGradeSchema` and `unplacedStudentsResponseSchema` for `GET /academics/grade-level-rules/unplaced-students`: per grade, students enrolled for the year and those in no active section (#1256.4).

### S3

#### Added (Academics Core S3, ACAD-3.B09)
- `schemas/academics/course-section.schema`: `meetings[]` (`{ dayOfWeek, classPeriodId }`, 0 = Sunday), `staff[]` (`{ staffId, classroomPosition }`, Ed-Fi ClassroomPositionDescriptor), `educationalEnvironment`, `instructionLanguage` (ISO 639-2) on section create and PATCH, `effectiveDate` on PATCH. The response always carries `meetings` and `staff`, plus `staffHistory`, `meetingHistory` and `meetingsBeginDate`. `sectionMeetings()` reads a legacy single period as every school day.
- `schemas/academics/section-rules.schema`: the classroom rule codes and their `meta` (`sectionRuleIssueSchema`, `SECTION_ERROR_HTTP_STATUS`), request and response schemas for `POST /academics/sections/check`, `GET /academics/sections/identifier-availability`, `GET /academics/sections/availability` and `GET /academics/sections/:id/impact`, and `sameSectionIdentifier`, `nextSectionIdentifier`, `SECTION_TEACHER_LOAD_LIMIT`.

#### Added (ACAD-3.B01)
- `sectionEnrollIssueSchema`: the enroll refusals `SECTION_COURSE_ALREADY_TAKEN` (`meta { sectionId }`) and `SECTION_STUDENT_CLASH` (`meta { sectionId, dayOfWeek, classPeriodId }`).

#### Added (ACAD-3.B02)
- `batchEnrollStudentsInSectionSchema` (`{ studentIds[] }`, 1–100) and `sectionBatchEnrollResponseSchema` (`{ results: [{ studentId, status: 'enrolled' | 'refused', code?, message? }] }`).

#### Added (ACAD-3.B04)
- `sectionDropReasonSchema` (`moved | added_by_mistake | other`) and `dropStudentFromSectionSchema` (`{ reason?, endDate? }`).

#### Added (ACAD-3.B03)
- `moveStudentBetweenSectionsSchema` (`{ toSectionId, reason?, effectiveDate? }`) and `sectionMoveResponseSchema`.

#### Added (ACAD-3.B06)
- `sectionStatusSchema` (`open | closed`), `sectionCloseReasonSchema`, `closeSectionSchema` (`{ endDate?, reason, note?, moves?, endRemaining }`), `closeSectionResponseSchema` (`{ section, moved, ended }`) and `reopenSectionSchema`; the section response carries `status`, `closedAt`, `endDate`, `closeReason`, and the filter takes `status`.

#### Added (ACAD-3.B10)
- `sectionLockIssueSchema`: `SECTION_CLOSED` (`meta { sectionId, endDate? }`), the write-lock refusal of a closed classroom.

#### Added (ACAD-3.B07)
- `sectionEligibleStudentsQuerySchema` and `sectionEligibleStudentsResponseSchema` (`{ sectionId, courseGrades, items: [{ studentId, …, eligible, reason?, meta? }], total }`).
- `sectionEligibleStudentSchema.reason` also takes `STUDENT_NOT_ACTIVE`, the enroll's code for an inactive or withdrawn student (review finding ACAD-REVIEW-23).

#### Added (ACAD-3.B05)
- `sectionRosterPdfQuerySchema` (`schoolId, include?, order, students?, printedOn?`) for `GET /academics/sections/:id/roster.pdf`.

#### Added (ACAD-3.B08)
- `sectionGradeMismatchQuerySchema` and `sectionGradeMismatchReportSchema` for `GET /academics/sections/grade-mismatches`.

### S4

#### Added (Academics Core S4, ACAD-4.B02)
- `schemas/academics/section-attendance.schema`: `sectionAttendanceRangeQuerySchema` and `sectionAttendanceRangeResponseSchema` for `GET /academics/section-attendance?sectionId&schoolId&from&to` (records grouped by date, dates with records only, oldest first), and `SECTION_ATTENDANCE_RANGE_MAX_DAYS` (62).

#### Added (ACAD-4.B04)
- `schemas/academics/grade.schema`: `bulkUnfinalizeParamsSchema` (`{ sectionId, termId, schoolId, reason? }`) and `bulkUnfinalizeResponseSchema` (`{ unfinalized, notFinal, errors[] }`) for `POST /academics/grades/unfinalize/bulk`.

#### Added (ACAD-4.B07)
- `schemas/academics/section-rules.schema`: `termLockIssueSchema` (`TERM_FINALIZED`, `meta { sectionId, courseId, termId }`), `courseLockIssueSchema` (`COURSE_ARCHIVED`, `meta { courseId }`) and `academicLockIssueSchema`, the union of the three write-lock refusals with `SECTION_CLOSED`.

#### Added (ACAD-4.B03)
- `schemas/academics/grade.schema`: `assessmentRefSchema` (`{ schoolId, sectionId, courseId, termId }`), `updateAssessmentSchema` (the reference plus `assignmentName?`, `possiblePoints?`, `dueDate?` with `null` clearing it; at least one change) and `assessmentChangeResponseSchema` (`{ assignmentId, changed, errors[] }`) for `PATCH` and `DELETE /academics/grades/assessments/:assignmentId`.

### S5

#### Added (Academics Core S5, ACAD-5.B01)
- `schemas/academics/student.schema`: `STUDENT_LIST_SORTS`, `studentListSortSchema` and `StudentListSort` for `GET /academics/students?sort=name|grade|enrollmentDate` (the list then carries `total`).

#### Added (ACAD-5.B02)
- `guardianListItemSchema.hasPhone`: whether a list guardian has a phone on record (non-PII; the number stays off the list).

#### Added (ACAD-5.B05)
- `schemas/academics/student.schema`: `studentDuplicateCheckSchema` (adds optional `guardianPhones`), `studentDuplicateMatchSchema` and `studentDuplicateCheckResponseSchema` (a match carries `status`, `exitYear` and `reasonCodes`), `duplicateCandidateGroupSchema` and `duplicateCandidatesResponseSchema` for `GET /academics/students/duplicate-candidates`, and `STUDENT_MATCH_REASONS`.

#### Added (ACAD-5.B04)
- `schemas/enrollment/enrollment.schema`: `reEnrollStudentSchema` (`gradeLevel`, `entryDate`, `enrollmentType: 'returning'`, optional `previousSchoolName` and `notes`) and `RE_ENROLLABLE_STUDENT_STATUSES` for `POST …/students/:studentId/re-enroll`.

#### Added (ACAD-5.B08)
- `schemas/enrollment/admission.schema`: `admissionSchema` (`requestId?`, `student` or `reEnrollStudentId`, `enrollment`, `family?` as `{ familyId }` or `{ create }`, `confirmNewStudent?`), `admissionEnrollmentSchema`, `admissionFamilySchema` and `admissionResponseSchema` (`{ studentId, studentNumber, enrollmentId, familyId?, outcome }`) for `POST /academics/schools/:schoolId/years/:yearId/admissions`.

#### Added (ACAD-5.B06)
- `schemas/academics/student.schema`: `studentMergeSchema` and `studentMergeResultSchema` for `POST /academics/students/:id/merge`, and `studentResponseSchema.mergedIntoStudentId`.

#### Added (ACAD-5.B10)
- `schemas/academics/student.schema`: `residency` (`STUDENT_RESIDENCIES` = `day_scholar | boarder`), `transportRouteId` (free text), `fatherName` and `motherName` on create, update (partial) and the response.
- `schemas/enrollment/enrollment.schema`: `lastGradePassed` on `createEnrollmentSchema` (a transfer-in only) and the enrollment response.

#### Added (ACAD-5.B09, POL-A1 recommended default: needs sign-off)
- `schemas/academics/course-section.schema`: `sectionRollNumbersSchema`, `sectionRollNumbersResponseSchema` and `ROLL_NUMBER_MAX_LENGTH` for `PUT /academics/sections/:id/roll-numbers`, and `studentSectionResponseSchema.rollNumber`.

#### Added (ACAD-5.B11)
- `schemas/enrollment/enrollment.schema`: `transferStudentSchema.exitWithdrawTypeDescriptor` (optional) and `markNoShowSchema` (`exitWithdrawTypeDescriptor?`, `notes?`) for the no-show body.

#### Added (ACAD-5.B12)
- `schemas/enrollment/enrollment.schema`: `movementsQuerySchema`, `movementSchema`, `movementsResponseSchema` and `MOVEMENTS_MAX_DAYS` (400) for `GET /academics/schools/:schoolId/movements?from&to`.

#### Added (ACAD-5.B07, POL-A6 recommended default: needs sign-off)
- `schemas/academics/student.schema`: `studentTestRecordSchema` for `PUT /academics/students/:id/test-record`, and `isTestRecord` on the student and enrollment responses.

### S6

#### Added (Academics Core S6, ACAD-6.B01)
- `schemas/academics/student.schema`: optional `isLegalGuardian`, `isLocalGuardian` and `isEmergencyContact` on `guardianSchema` (and so on the guardian response and list item); relationships `local_guardian` and `elder_sibling`.

#### Added (ACAD-6.B02)
- `schemas/academics/shared-contact.schema` (new): `linkSharedContactSchema`, `updateSharedContactSchema`, `sharedContactResponseSchema`, `SHARED_CONTACT_MAX_MEMBERS` for `POST /academics/schools/:schoolId/contacts` and `PATCH …/contacts/:contactUniqueId`.
- `guardianResponseSchema.contactUniqueId` (and so on the list item): the shared contact a guardian row is linked to.

#### Added (ACAD-6.B03)
- `schemas/academics/family.schema`: `familySearchQuerySchema`, `familySearchItemSchema`, `familySearchPageSchema`, `FAMILY_SEARCH_MATCHES` for `GET /academics/schools/:schoolId/families/search`.

#### Added (ACAD-6.B05)
- `schemas/academics/family.schema`: `createSiblingDismissalSchema`, `siblingDismissalResponseSchema`, `siblingDismissalListSchema`, `SIBLING_DISMISSAL_MAX_STUDENTS` for `POST`/`GET /academics/schools/:schoolId/sibling-dismissals`.

#### Added (ACAD-6.B06)
- `schemas/academics/student-import.schema` (new): `genericStudentImportSchema` (`dryRun`, `background`, `enrollInAcademicYearId`), `importRowResultSchema`, `IMPORT_ROW_OUTCOMES`, `IMPORT_ROW_REASON_CODES`, `genericImportResultSchema`, `genericImportJobAckSchema`, `GENERIC_IMPORT_SYNC_MAX_ROWS`, `GENERIC_IMPORT_MAX_ROWS` for `POST /academics/students/import` and `GET /academics/students/import/jobs/:jobId`.

#### Added (ACAD-6.B07)
- `IMPORT_ROW_REASON_CODES`: `returning_student`, `returning_needs_year`, `ambiguous_match`, `reenroll_failed` (a returning student is an `update` row).

#### Added (ACAD-6.B08)
- `schemas/academics/student-import.schema`: `IMPORT_MAPPING_FIELDS`, `importMappingSourceSchema`, `saveImportMappingSchema`, `importMappingResponseSchema`, `importMappingListSchema` for `GET /academics/schools/:schoolId/import-mappings` and `PUT …/import-mappings/:source`.

### S7

#### Changed (Academics Core S7, ACAD-7.B09)
- `schemas/academics/promotion-evaluation.schema`: retention reason `attendance_unavailable`; `details.attendancePct` is nullable (null when the attendance read failed, never 0); the evaluation response may carry `missingEnrollmentIds` (requested ids outside the cohort).

#### Added (ACAD-7.B01)
- `schemas/academics/school-calendar.schema` (new): `calendarMonthSchema`, `schoolCalendarResponseSchema` (days with `isInstructionalDay`, `reason`, `source`; the school's months), `dayStatusSchema` for the overview's top-level day status, `SCHOOL_CALENDAR_SYSTEMS`, `NON_INSTRUCTIONAL_REASONS`.

#### Added (ACAD-7.B06)
- `schemas/academics/monthly-attendance-report.schema` (new): `monthlyAttendanceReportResponseSchema` and its row for `GET /academics/attendance/monthly-report?calendarMonth=`.

#### Added (ACAD-7.B08)
- `schemas/academics/course-section.schema`: optional `keepsDailyRegister` on section create, PATCH (via the partial) and the response (POL-A5 register classrooms).

#### Added (ACAD-7.B02)
- `schemas/academics/monthly-attendance-report.schema`: per-row `schoolDays` (instructional days from entry to exit); top-level `throughDate`, `schoolDays`, `missingClassroomDays` and `excludedTestRecords`.

#### Added (ACAD-7.B03)
- `ed-fi/descriptors`: `schoolGradeToCanonical` (moved unchanged from the analytics report-aggregator transforms, so the Flash I/II generators and the academics monthly report share one projection).
- `schemas/academics/monthly-attendance-report.schema`: per-row `reportingId` and `reportingGradeLevel`; top-level `reportingIdMissingCount` and `reportingGradeUnmappedCount`.

#### Added (ACAD-7.B04)
- `archetype/reporting-templates` (new): `IEMIS_NPL_MONTHLY_ATTENDANCE`, `GENERIC_MONTHLY_ATTENDANCE`, `MONTHLY_ATTENDANCE_TEMPLATE_BY_ARCHETYPE`, `monthlyAttendanceTemplateFor`, `renderMonthlyAttendanceCsv`. Review fix: `renderMonthlyAttendanceCsv` prefixes a text cell that starts with `=`, `+`, `-`, `@`, tab or CR with an apostrophe, so a spreadsheet does not run it as a formula.
- `schemas/academics/monthly-attendance-report.schema`: optional `file` on the response; `MONTHLY_REPORT_FORMATS` / `monthlyReportFormatSchema`.

#### Added (ACAD-7.B01, ACAD-7.B07, ACAD-7.B08 — review fix)
- `schemas/academics/attendance.schema`: `attendanceOverviewResponseSchema` carries the fields the overview already returns: top-level `isInstructionalDay` and `reason` (from `dayStatusSchema`), optional `breakdowns` (`attendanceBreakdownsSchema`, type `AttendanceBreakdownsDto`: `from`, `to`, `byGrade[]`, `byWeekday[]`, null rate when nothing was recorded), and `meetsToday`, `keepsDailyRegister` and `expected` on each `sectionCompletion.sections[]`.

#### Added (ACAD-7.B05)
- `schemas/academics/monthly-attendance-report.schema`: `monthlyReportDownloadSchema` and `monthlyReportDownloadsResponseSchema` for `GET /academics/attendance/monthly-report/downloads`.

### S8

#### Added (Academics Core S8, ACAD-8.B01)
- `schemas/academics/learning-standard.schema` (new): `standardsSchoolQuerySchema` (`?schoolId=` on every standards route), `createContentStandardSchema`, `updateContentStandardSchema`, `contentStandardResponseSchema`, `contentStandardListSchema` for `GET|POST /academics/content-standards` and `GET|PATCH /academics/content-standards/:id`.

#### Added (ACAD-8.B02)
- `schemas/academics/learning-standard.schema`: `LEARNING_STANDARD_CATEGORIES`, `createLearningStandardSchema`, `updateLearningStandardSchema`, `learningStandardsQuerySchema`, `learningStandardResponseSchema`, `learningStandardListSchema` for `GET|POST /academics/learning-standards` and `GET|PATCH /academics/learning-standards/:id`.

#### Added (ACAD-8.B03)
- `schemas/academics/learning-standard.schema`: `LEARNING_STANDARD_IMPORT_MAX_ROWS`, `learningStandardImportRowSchema`, `learningStandardImportSchema`, `LEARNING_STANDARD_IMPORT_ERROR_CODES`, `learningStandardImportResponseSchema` for `POST /academics/content-standards/:id/import`; `contentStandardResponseSchema.lastImport`.

#### Added (ACAD-8.B04)
- `schemas/academics/course.schema`: optional `learningStandardIds` (uuid[], up to 100) on course create, PATCH (via the partial) and the response (Ed-Fi CourseLearningStandard).
- `schemas/academics/learning-standard.schema`: `courseStandardsMigrationSchema`, `courseStandardsMigrationResponseSchema` for `POST /academics/courses/standards/migrate`.
- Review fix: `courseStandardsMigrationSchema` takes `confirm` (boolean) instead of `dryRun`; the migration is a dry run unless the body says `confirm: true`.

#### Added (ACAD-8.B05)
- `schemas/academics/classwork.schema`: optional `learningStandardIds` on classwork item create (up to 20), update (nullable) and the response (the GradebookEntry's alignment).
- `schemas/academics/exam-course.schema`: optional `learningStandardIds` on exam-course create, update (up to 50) and the response.

#### Added (ACAD-8.B06)
- `schemas/academics/learning-standard.schema`: `standardsCoverageQuerySchema`, `standardsCoverageResponseSchema` for `GET /academics/learning-standards/coverage`.

#### Added (ACAD-8.B07)
- `schemas/academics/learning-standard.schema`: `LEARNING_STANDARD_EQUIVALENCE_STRENGTHS`, `createLearningStandardEquivalenceSchema`, `learningStandardEquivalenceResponseSchema`, `learningStandardEquivalenceListSchema` for `GET|POST /academics/learning-standards/:id/equivalences` and `DELETE …/equivalences/:targetId`.

#### Added (ACAD-8.B08)
- `schemas/academics/classwork.schema`: optional `scheduledAt` on classwork item create and update (nullable); `classworkAttachmentSchema` gains `kind` (`file` | `link`) and `fileUrl` becomes optional (a file has none; the list signs a `downloadUrl`); `classworkItemScopeQuerySchema`, `ATTACHMENT_CONTENT_TYPES`, `ATTACHMENT_MAX_BYTES`, `CLASSWORK_MAX_ATTACHMENTS`, `addClassworkAttachmentSchema`, `addClassworkAttachmentResponseSchema`, `classworkAttachmentListSchema` for `GET|POST /academics/classwork/:itemId/attachments`, `POST …/:attachmentId/complete` and `DELETE …/:attachmentId`.

#### Added (ACAD-8.B09)
- `schemas/enrollment/enrollment.schema`: `transferCertificateSchema` (`transferCertificateNumber`, `issueDate`), optional `transferCertificate` on `withdrawStudentSchema` and `transferStudentSchema`; the enrollment response carries `transferCertificateNumber` and `transferCertificateIssueDate`.
- `schemas/academics/student-document.schema` (new): `STUDENT_DOCUMENT_TYPES`, `STUDENT_DOCUMENT_CONTENT_TYPES`, `studentDocumentQuerySchema`, `addStudentDocumentSchema`, `studentDocumentResponseSchema`, `addStudentDocumentResponseSchema`, `studentDocumentListSchema` for `GET|POST /academics/students/:studentId/documents`, `POST …/:documentId/complete` and `DELETE …/:documentId`.

### S9 (dormant)

#### Added (Academics Core S9, ACAD-9.B01)
- `schemas/academics/messaging.schema` (new): `sendStaffMessageSchema`, `staffMessageSendSchema` (the send log with one outcome per recipient and channel), `messageInboxQuerySchema`, `messageInboxSchema`, `updateMessagingSettingsSchema`, `messagingSettingsSchema`, `messagingSchoolQuerySchema`, the channel, status and reason enums, for `POST /messages/staff`, `GET /messages/staff/:sendId`, `GET /messages/inbox` and `GET|PUT /messages/settings`.

#### Added (Academics Core S9, ACAD-9.B02)
- `schemas/academics/messaging.schema`: `sendAbsenceTextSchema`, `absenceTextSendSchema`, `guardianMessageRecipientSchema`, `updateAbsenceTemplateSchema` / `absenceTemplateSchema` (placeholders `{studentFirstName}`, `{date}`), `recordMessageConsentSchema`, `messageConsentQuerySchema`, `messageConsentSchema`, `messageConsentListSchema`; the outcome reasons gain the guardian rules (`not_absent`, `no_primary_guardian`, `contact_restricted`, `no_phone`, `no_consent`, `consent_withdrawn`, `consent_phone_changed`). For `POST /messages/guardians/absence`, `GET /messages/guardians/absence/:sendId`, `GET|PUT /messages/guardians/absence/template` and `GET|PUT /messages/consents`.

### S10

#### Added (Academics Core S10, ACAD-10.B01)
- `schemas/academics/academic-audit.schema` (new): `academicAuditEventSchema`, `academicAuditChangeSchema`, `academicAuditQuerySchema` (`schoolId`, `entity`, `id`, `action`, `from`, `to`, `limit`, `cursor`) and `academicAuditListResponseSchema`, for `GET /academics/audit`. Review fix: the event carries no `changedByName` (older rows hold the actor's email there; the read leaves it out), and `from`/`to` are compared as full ISO instants, so a bound without milliseconds keeps the rows of its first second.

#### Added (Academics Core S10, ACAD-10.B03)
- `schemas/academics/academic-repair.schema` (new): `repairSectionCountersSchema`, `repairGradeMismatchSchema`, `repairDuplicatesSchema`, `repairExamScoreStudentsSchema` and `academicRepairResultSchema`, for `POST /academics/repairs/{section-counters,grade-mismatch,duplicates,exam-score-students}`.

### Final cross-cutting review fixes

#### Changed (ACAD-5.B09, ACAD-REVIEW-90)
- `sectionRollNumbersSchema.items` takes at most `SECTION_ROLL_NUMBERS_MAX_ITEMS` (98, new export), so the section token, every roll and the audit row fit one 100-item transaction. 99 rolls are now a 400 instead of a 500.

#### Changed (ACAD-8.B04, ACAD-REVIEW-93)
- `courseStandardsMigrationResponseSchema` answers with counts (`matched`, `notFound`, `ambiguous`, plus the existing `coursesWithCopiedStandards` and `migrated`); the per-course `courses` report (course ids, codes, standard codes) is now optional and returned only when the request sets the new `courseStandardsMigrationSchema.detail: true`.

## [0.105.0] — prepared 2026-11-17 (publish is an owner action)

Consumers on `^0.104.0` must bump: a caret on 0.x does not cross minors.

### Added (Platform Core S11, CORE-11.B00)
- `guardianSchema.contactRestricted` (CORE-11.B07, POL-12) and `studentResponseSchema.hasLogin` (CORE-11.B06).
- `guardianDirectoryQuerySchema`, `guardianDirectoryStudentSchema`, `guardianDirectoryItemSchema` and `guardianDirectoryPageSchema` for `GET /academics/schools/:schoolId/guardians` (CORE-11.B05; GP-08).
- `historicalEnrollmentSchema` and `historicalStudentSchema`, the view a school the student left may read (CORE-11.B03; XM-04, POL-05).
- `createStudentLoginSchema` and `studentLoginResultSchema` for `POST /academics/students/:id/account` (CORE-11.B06; GP-10, POL-06).

## [0.104.0] — prepared 2026-11-17 (publish is an owner action)

Consumers on `^0.103.0` must bump: a caret on 0.x does not cross minors.

### Added (Platform Core S10, CORE-10.B00)
- `userTimelineEntrySchema` (a union on `kind`: `audit` with the people audit event and `actorName`, `invitation` with `sentByName`, `sign_in` with its outcome and device, `sessions_revoked` with a count and reason), `userTimelineQuerySchema` (limit and cursor), `userTimelinePageSchema` (with `incomplete` sources) and `userTimelineSourceSchema` for `GET /users/:id/timeline` (CORE-10.B01; DATA-01).

## [0.103.0] — prepared 2026-11-17 (publish is an owner action)

Consumers on `^0.102.0` must bump: a caret on 0.x does not cross minors.

### Added (Platform Core S8, CORE-8.B00)
- `accountStatusSchema` (`invited`, `expired`, `active`, `disabled`); `userResponseSchema` gains optional `accountStatus` and `lastInvitedAt` (CORE-8.B01, B03; LC-10).
- `userSchoolRolesSchema`, `userListItemSchema` (with `schoolRoles` and a required `accountStatus`), `userListPageSchema` and `userListQuerySchema` (server-side filters, including `accountStatus`, and a cursor) for `GET /users` (CORE-8.B09; UX-07, UX-09).
- `invitationKindSchema` (`created`, `resent`, `reissued`), `userInvitationSchema`, `userInvitationListSchema`, `sendInvitationSchema` (no fields) and `sendInvitationResultSchema` for `GET`/`POST /users/:id/invitations` (CORE-8.B03, B04; LC-09).

## [0.102.0] — prepared 2026-11-17 (publish is an owner action)

Consumers on `^0.101.0` must bump: a caret on 0.x does not cross minors.

### Added (Platform Core S7, CORE-7.B00)
- `staffAccessStatusSchema` (`none`, `invited`, `active`, `disabled`) and optional `accessStatus` on `staffResponseSchema` (CORE-7.B04, UX-02).
- `staffSummaryQuerySchema` and `staffSummarySchema` for `GET /staff/summary?schoolId=`: a total plus counts by employment status, employment type and access status, every key present (CORE-7.B05).
- `createStaffAccountSchema` (optional `temporaryPassword`) and `staffAccountResultSchema` (`created` or `linked`) for `POST /staff/:staffId/account` (CORE-7.B02).

## [0.101.0] — prepared 2026-11-17 (publish is an owner action)

Consumers on `^0.100.0` must bump: a caret on 0.x does not cross minors.

### Added (Platform Core S6, CORE-6.B00)
- `staffLifecycleEffectSchema` (`end_assignment`, `remove_staff_grant`, `keep_grant`, `disable_login`, `enable_login`, `end_sessions`, `demote_tenant_admin`, `clear_termination`; account effects may be `deferred` by the `lifecycleRevoke` flag), `staffLifecyclePlanSchema`, `staffLifecycleResultSchema` (`planned`, `applied`, `scheduled`) and `staffLifecycleQuerySchema` (`?dryRun=true`) for `PATCH /staff/:staffId/employment-status` (CORE-6.B01–B06).
- `employmentHistoryResponseSchema` gains optional `effects` and `executedAt` (CORE-6.B05, B06).
- `staffResponseSchema` gains optional `archivedAt` (CORE-6.B08, POL-07).
- `peopleAuditTargetTypeSchema` gains `STAFF`: a staff lifecycle transition's audit row (CORE-6.B05).

## [0.100.0] — prepared 2026-11-17 (publish is an owner action)

Consumers on `^0.99.0` must bump: a caret on 0.x does not cross minors.

### Added (Platform Core S5, CORE-5.B02)
- `guardianLinkStatusSchema` (`linked`, `invited`, `missing`, `failed`) and `guardianResponseSchema` (the guardian input plus server-set `linkStatus` / `linkFailureCode`). `studentResponseSchema.guardians` and `guardianListItemSchema` use it (CORE-5.B09).
- `guardianLinkResultSchema`: the repair-link response and a provisioning job's result (CORE-5.B08, B11).
- `parentAccountResponseSchema` gains optional `reused` and `inviteSent` (CORE-5.B12).
- `schoolUserLookupResponseSchema`: `{ userId, accountStatus }` for `GET /schools/:schoolId/users/lookup` (CORE-5.B10).

## [0.99.0] — prepared 2026-11-17 (publish is an owner action)

Consumers on `^0.98.0` must bump: a caret on 0.x does not cross minors.

### Added (Platform Core S4, CORE-4.B00)
- `roleGrantSchema` / `RoleGrantDto` and `roleGrantSourceSchema` (`admin`, `staff`, `guardian`, `student`, `legacy`): why a role is held at a school. `roleAssignmentResponseSchema` gains optional `grants` (CORE-4.B01).
- `userPermissionsResponseSchema` / `UserPermissionsResponseDto` with `schools: [{ schoolId, roles, permissions }]`, the per-school union for `GET /users/me/permissions` (CORE-4.B06). The old `schoolPermissions` shape is kept for one release (`legacySchoolPermissionsSchema`).
- `roleDefaultsResponseSchema` / `RoleDefaultsResponseDto` for `GET /roles/defaults` (CORE-4.B07).
- `peopleAuditEventSchema`, `peopleAuditQuerySchema`, `peopleAuditListResponseSchema`, `peopleAuditTargetTypeSchema` (`ROLE_ASSIGNMENT`, `USER`): the people audit trail and `GET /audit/people` (CORE-4.B10–B13).

## [0.98.0] — prepared 2026-11-17 (publish is an owner action)

Consumers on `^0.97.0` must bump: a caret on 0.x does not cross minors.

### Added (Platform Core S2, CORE-2.B00)
- `staffDirectoryItemSchema` / `StaffDirectoryItemDto`: the directory projection of a staff record (POL-03, SEC-13) — `staffId`, `userId`, names, work `email`, `primarySchoolId`/`Name`, `schoolAssignments`, `role`, department, `title`, `status`, and `projection: 'directory'`. Returned by `GET /staff/:id` to staff who may not read the full HR record (CORE-2.B05/B06).
- `studentListItemLimitedSchema` / `StudentListItemLimitedDto` and `STUDENT_SENSITIVE_LIST_FIELDS`: the student list item without `medicalInfo`, `disabilities`, `accommodations`, `specialPrograms` and `notes`, for roles without `students:medical` (POL-13, CORE-2.B03).

## [0.97.0] — prepared 2026-11-15 (publish is an owner action)

Consumers on `^0.96.0` must bump: a caret on 0.x does not cross minors.

### Added (finance Sprint AG Wave 3 and loose ends)
- Student agreement summary schema (`GET /finance/students/:studentId/agreements/summary`): per agreement `allocation`, `billed`, `notYetBilled`, `paid`, `outstanding`, `termsVersion`, `agreementChainId` (FIN-AG.10).
- Agreement list response: optional `summary` (`studentsCovered`, `activeCount`, `draftCount`, `asOf`) (FIN-AG.14).
- Agreement detail: optional `students[]`, `relatedInvoices[]`, `auditTrail[]`; audit actions `created | updated | activated | versioned | cancelled | overridden` (FIN-AG.12/AG.15).

### Added (finance Sprint AG Wave 1, FIN-AG.1)
- Agreement date rules (AG-D8): `agreementDateRefusal(dates, today?)` returns the first hard rule a term breaks (`AGREEMENT_DATE_OUT_OF_RANGE`: not a real day, or outside the BS converter's range 1943-04-14..2034-04-14, which catches a BS date typed as AD; `AGREEMENT_DATE_ORDER`; `AGREEMENT_TERM_TOO_LONG`, more than `AGREEMENT_MAX_TERM_DAYS` = 400 days counting both ends; `AGREEMENT_ALREADY_ENDED`, only when the school's `today` is given). `agreementDateWarnings(dates, today)` lists dates more than `AGREEMENT_DATE_WARNING_YEARS` = 2 years from today; a warning is not a refusal.
- `createBillingAgreementSchema` / `updateBillingAgreementSchema`: the clock-free rules are refined in (each date on its own, order and term length when both are present); the custom issue carries `params.code`. Both gain optional `acknowledgeDateWarning`. The response schema is unchanged, so stored mis-dated agreements still parse.

### Added (finance Sprint AG Wave 2)
- `invoiceNoticeSchema.code` gains `ALREADY_PRICED_BY_AGREEMENT` (FIN-AG.5): covered fees the family agreement already priced this term are left out of the invoice, which still bills the rest.
- `invoiceBlockerCodeEnum` gains `FEE_PRICED_BY_AGREEMENT` (FIN-AG.8): a live agreement invoice already covers the fee for the year (annual, one-time) or the period, so it is not billed again at catalog, even after the agreement is cancelled.
- Billing agreement response: optional `termsVersion` (chain position of the terms: 1 at activation, +1 per financial re-version; a title edit keeps it) and `approvedAt` (FIN-AG.9).
- Invoice response: optional `agreementTermsVersion`, `agreementTermsHash` (sha256 hex of the financial terms as priced), `agreementApprovedBy`, `agreementApprovedAt` on agreement-priced invoices (FIN-AG.9).

## [0.96.0] — prepared 2026-11-15 (publish is an owner action)

Consumers on `^0.95.0` must bump: a caret on 0.x does not cross minors.

### Added (finance Sprint 11 Phase 2)
- `createPaginatedResponseSchema`: optional `partial`. True when the server's read budget ran out before `limit` matches: the page is short, not the end; resume with `lastEvaluatedKey` ("Continue searching"). Every list built from it gains the field (students, enrollments, sections, users, staff, …); finance list responses that are not built from it carry it too.
- `receiptSchema`: optional `status` (`completed` | `cancelled` | `refunded` | `partially_refunded`), `voidedAt`, `voidReason`, `refundedAmount`, `refundedAt`. A receipt now exists for every payment that completed, including one voided (`cancelled`) or refunded since.

## [0.95.0] — prepared 2026-11-15 (publish is an owner action)

Consumers on `^0.94.0` must bump: a caret on 0.x does not cross minors.

### Added (finance Sprint 11 Phase 1)
- `paymentTargetSchema` / `PaymentTarget`: what a payment went to, resolved by the server — an invoice (`kind: 'invoice'`, with number, student and amount) or a student's previous balance (`kind: 'previous_balance'`, with student, optional `asOf` and amount). Response-only.
- Payment response `targets` (optional, in application order) and `studentId` (when the payment touched exactly one student). Clients fall back to `studentName` / `invoiceNumber` when `targets` is absent.

### Changed
- Payment response `invoiceNumber` is now nullable: null when the payment went to no invoice or to several.

## [0.94.0] — prepared 2026-11-14 (publish is an owner action)

The registry's latest is 0.93.0, published before most of the finance hardening
work; this release is the first to carry it. Consumers on `^0.93.0` must bump:
a caret on 0.x does not cross minors.

### Added (finance Sprint 8)
- `accountStatementResponseSchema` (FIN-8.1, D-11): optional `grossCharges`, `adjustments`, `writeOffs`, `grossReceipts`, `creditAdjustments`, `voids`, `refunds`. They are signed as on the ledger, so `periodCharges = grossCharges + adjustments + writeOffs` and `periodPayments = grossReceipts + creditAdjustments + voids + refunds`. `creditAdjustments` is a credit-side reduction that is not a payment (pre-FIN-6.2 opening revisions).
- `accountStatementResponseSchema.statementDate` (FIN-8.4): the school's calendar day of generation (tenant timezone).
- `paymentsSummaryResponseSchema` / `PaymentsSummary` (FIN-8.7) for `GET /finance/schools/:schoolId/payments/summary` (FIN-8.8); `truncated` is true when the server's read budget stopped it short.
- `dashboardSummarySchema` (FIN-8.10): optional `outstandingSource: 'invoices'` and `truncated`.

### Also first published here (already in main since 0.93.0)
- Statement lines and ledger entries carry `effectiveDate` (FIN-6.4); `setOpeningBalanceSchema.confirmExistingHistory` (FIN-6.3).
- Invoice `amountCredited`, `balanceBroughtForward` / `balanceBroughtForwardAsOf`; charge adjustment and refund-with-adjustment contracts (FIN-5.x).
- Required idempotency keys on refunds (FIN-3.8) and credit-note apply.
- Request money amounts are limited to two decimals (FIN-3.13–3.15). A payment's `paidDate` must be a real date, not in the future (FIN-3.3).
- Previous-balance payment legs name their student; the dashboard reports `previousBalanceCollected`.

### Added (billing resolution)
- `schemas/finance/billing-resolution.schema.ts`: response contracts for server-side billing resolution — `billableFeesResponseSchema` (GET `students/:studentId/billable-fees`), `invoicePreviewResponseSchema` with `invoiceBlockerSchema` (POST `invoices/preview`), `bulkPreviewStudentDetailSchema` and `bulkPreviewTotalsSchema` (`bulk-preview?detail=lines`), and `bulkGenerateSyncResultSchema` with `bulkSkippedStudentSchema`.

### Changed
- The sync bulk-generate result's `errors` is `{ studentId, reason }[]` (`bulkGenerateErrorSchema`); it was `string[]`.
- `applyCreditNoteSchema` requires `idempotencyKey` (uuid). A client that applies credit notes sends one per apply and reuses it on retry.
- `createCreditNoteSchema.type` accepts only `scholarship`, `grant` and `fee_waiver` (`creditNoteCreateTypeEnum`). `creditNoteTypeEnum` keeps `refund` and `adjustment`, so older notes still parse.

### Notes for consumers
- Breaking for request builders: refunds and credit-note applies must send `idempotencyKey`, and amounts must have at most two decimals. The finance FE bump is FIN-8.11.
- The finance service resolves the workspace copy; this publish is for the frontend and other registry consumers.

## [0.39.0] — 2026-05-07

### Added
- `tenantTagSchema` enum in `schemas/identity/tenant.schema.ts` distinguishing tenant lifecycle classes: `'production' | 'internal-dev' | 'internal-dev-rehearsal'`. Foundation for the dev-tenant-system project — lets the same prod infra host real customer tenants alongside internal R&D tenants without ambiguity.
- `tenantTag` field on `tenantResponseSchema` (optional during the Sprint 1 transition window; tightened to required in a follow-up after Saraswati's backfill ships).
- Schema-layer immutability reject for `tenantTag` on `updateTenantSchema` via the existing `immutableField` helper — PATCH attempts surface a targeted `'tenantTag is immutable — set at provisioning, cannot be changed'` message rather than silently stripping.
- Field-governance entry: `tenantTag` added to `FIELD_MUTABILITY.immutable` for defense in depth alongside the API-layer reject. Block-comment explains the rationale (silent mutation would defeat operator dashboard hygiene + the deprovision tag-gate).
- Tests: 21 new specs across `tenant.schema.spec.ts` and `field-governance.spec.ts` covering enum acceptance/rejection, schema-level immutability with targeted error messages, response-with-and-without-tag parsing, and field-governance classification (`isFieldLocked`, `classifyUpdateFields`, `getFieldMutability`).

### Notes for consumers
- **No silent default at the schema layer.** The default `'production'` is applied at the controller in `POST /tenants` (T1.6), not in this schema, so a missing value at the API surface is an explicit business decision.
- **AdminWeb consumes this release.** Per the AdminWeb publish-gate (CLAUDE.md), the jsdom bundle sim must pass before `controlplane-stack` redeploy — see Sprint 1 T1.11 in the dev-tenant-system sprint plan.
- **Identity service consumes this release at runtime** via the tenant-seeder Lambda (T1.5) and ControlPlane API (T1.6). After publish, deploy `controlplane-stack` (re-bundles tenant-seeder + AdminWeb), then ECR push + ECS roll for `identitybasic`.
