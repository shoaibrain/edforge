# 4. Frontend coverage: what exists, what is stubbed, what is missing

This is a snapshot of the frontend repo at `main` `8196d7b5` (2026-11-22). Matching frontend calls to backend routes was done on path literals, so a URL built from variables may be missed. Check before deleting anything.

## 4a. Screens per app

### finance (`apps/finance/src/router.tsx`, base `/finance`)

| Path | Screen |
|---|---|
| `/` | Overview |
| `/invoices`, `/invoices/$invoiceId`, `/invoices/generate` (`mode=batch`) | Invoices list, detail, generate |
| `/payments`, `/payments/record`, `/payments/$paymentId/receipt` | Payments list, take a payment (`take-payment/TakePaymentPage`), receipt |
| `/accounts`, `/accounts/$studentId` | Student accounts |
| `/agreements`, `/agreements/create`, `/agreements/$agreementId`, `/agreements/$agreementId/change` | Family agreements |
| `/configuration/fee-structures`, `/new`, `/$feeId/edit`, `/$feeId/price` | Fee structures |
| `/configuration/payment-gateways` | Payment gateways |

### academics (`apps/academics/src/router.tsx`, base `/academics`)

| Path | Screen |
|---|---|
| `/` | Overview |
| `/students`, `/students/new`, `/students/import`, `/students/reports`, `/students/enrollment`, `/students/$studentId`, `/students/profiles` | Students |
| `/teachers` | Teachers |
| `/calendar` | Calendar |
| `/classrooms/`, `/create`, `/report-card`, `/$sectionId`, `/$sectionId/edit` | Classrooms |
| `/exams`, `/exams/$examId` | Exams |
| `/sections/$sectionId/roster`, `/rostering` | Rosters |
| `/curriculum`, `/curriculum/$courseId`, `/create`, `/$courseId/edit` | Curriculum (courses) |

### people (`apps/people/src/router.tsx`, base `/people`)

| Path | Screen |
|---|---|
| `/` | Overview |
| `/staff`, `/staff/new`, `/staff/$staffId` | Staff |
| `/new` | New person |

### shell (`apps/shell/src/router.tsx`)

- **Auth:** `/login`, `/forgot-password`, `/auth/callback`, `/onboarding`.
- **Home:** `/home`.
- **Settings** (`/settings/*`): account, preferences, security, general, workspace, access, security-policies, branding, organization, organization schools.
- **Student portal:** `/student-portal`, with grades, attendance and schedule.
- **Parent portal:** `/parent-portal`, with grades, attendance, schedule and fees.
- **Analytics** is parked: `/analytics/$` shows a placeholder.

## 4b. Stubbed endpoints (`backendPending`)

Stubs are declared in `apps/finance/src/lib/backend-pending.ts` and `apps/academics/src/lib/backend-pending.ts`.

### Academics stubs whose backend now exists: wire these

| Stub | Backend route (academics service) | Screen |
|---|---|---|
| course validate, code availability, impact | `courses.controller.ts`: `POST /academics/courses/validate`, `GET …/code-availability`, `GET …/:id/impact` | `CourseFormPage.tsx` |
| section check, identifier availability, availability, impact | `sections.controller.ts`: `POST /academics/sections/check`, `GET …/identifier-availability`, `GET …/availability`, `GET …/:id/impact` | `ClassroomFormPage.tsx` |
| close a classroom | `POST /academics/sections/:id/close`. **Keep it hidden until `acadSectionClosedLock` is on and #1532 is fixed** | `ClassroomFormPage.tsx`, `CloseClassroomPage.tsx` |
| roster PDF | `GET /academics/sections/:id/roster.pdf` | `RosterWorkspace.tsx`, `ClassroomsTab.tsx` |
| move a student | `POST /academics/sections/:id/students/:studentId/move` | `AddStudentsWorkspace.tsx` |
| meetings, staff positions, environment and language, effective date | the new section shape (02 §2.3) | `ClassroomFormPage.tsx` |
| delete section attendance | `DELETE /academics/section-attendance/:date/:sectionId/:studentId` | `TakeAttendanceStep.tsx` |
| monthly attendance report | `GET /academics/attendance/monthly-report`, **a different path from the stub's** | `MonthlyReport.tsx` |
| learning standards | `GET /academics/learning-standards`; writes are behind `acadStandards` | `StandardsTab.tsx` |
| grade-level rules | `GET /academics/grade-level-rules` | declared, no call site |
| re-enroll | `enrollment.controller.ts` re-enroll | `AddStudentPage.tsx`, `StudentQuickLook.tsx` |
| admissions | `students/admissions.controller.ts` | `AddStudentPage.tsx` |
| import dry run | `POST /academics/students/import` (dry run) | `ImportStudentsPage.tsx` |
| messages | `/messages/*`. **Do not build: parked (S9)** | attendance, students, quick look, classrooms |

### Finance stubs: still no backend, keep the stub

| Stub | Screen |
|---|---|
| `POST …/payments/day-close`, `POST …/drawer-closes` (#1504) | Payments "Close day", Overview side panel |
| `GET …/reports/monthly` | Invoices and payments lists |
| send to guardians | Take payment, payments list |
| agreement letter PDF (#1491), end an agreement (#1493), versioned change or save for approval (#1489, #1492) | Agreement detail, change terms |
| families' accounts (#1496) | Accounts "families" view |
| a price change from a later month (#1512) | Price change |

### Finance stub that is done

**Counter discount (B11):** the backend is live. The stub is being removed in edforge-saas-frontend#585.

## 4c. Built in the backend, with no frontend caller

The high-value ones, by area:

| Area | Not yet surfaced |
|---|---|
| **Users & Access (Core)** | Invitations (`GET`/`POST /users/{id}/invitations`); account status; the user timeline; `GET /users/me/permissions` `schools[]`; `GET /roles/defaults`; per-school role GET, PATCH, change and DELETE; the permissions catalog and check; `GET /audit/people`; `GET /schools/{id}/users` and `/users/lookup` |
| **Sessions (Core)** | `GET /sessions`, `GET`/`DELETE /sessions/{id}`, `POST /sessions/revoke-all`, `GET /sessions/user/{id}`. Session registration after sign-in is already wired (`useSessionLifecycle.ts`). |
| **Staff (Core)** | `GET /staff/summary`; `POST /staff/{id}/account` (give a login); credential verify; leave detail |
| **Students and guardians (Core)** | Student login (`POST /academics/students/{id}/account`); guardian repair-link; the guardian directory (`GET /academics/schools/{id}/guardians`) |
| **Academics** | Promotion rules, promote-from and commit; sections reopen, eligible students, roll numbers, batch add and grade mismatches; course usage; attendance school calendar and chronic absence; academics audit; board exams; grades unfinalize (bulk) and assessment PATCH/DELETE; contacts, sibling dismissals, movements; student duplicate candidates, import jobs, merge, test record, enrollments and timeline; result card by id |
| **Finance** | Credit notes (5 routes); discount rules (5); bulk-cancel drafts; payment reconcile; fee-structure overrides; the full agreement list per student; the audit bulk export. The refund-request routes are **parked** (Sprint 7). |

## 4d. Frontend calls with no backend route: fix or remove

| Call | Where | Fix |
|---|---|---|
| `POST payments/bulk-send-receipt`, `invoices/bulk-send-reminder`, `student-accounts/bulk-send-statement`, `student-accounts/bulk-adjust`; job poll at `/finance/schools/:s/:domain/jobs/:id` | `packages/finance-services/src/services/async-bulk-jobs.service.ts` | None of these routes exist. The job poll is `GET /finance/jobs/:id`. `BulkSendInvoiceReminderDrawer` is mounted on invoice detail: hide it. |
| avatar upload-url and delete; `security/change-password`; `mfa/setup`, `verify`, `disable` | `apps/shell/src/services/users.service.ts:511–607` | Change-password and MFA were removed from the server; use Amplify. Avatar routes don't exist. |
| `GET /academics/sections/:id/classwork` | `apps/shell/src/hooks/useStudentClasswork.ts:40` | Check the classwork routes in 02 §2.10. |
| `/analytics/tenants/*` | `apps/analytics/src/services/analytics.service.ts` | Analytics is parked; leave it. |
| `PUT /tenants/:id` | `tenant.service.ts:89` | The backend is **PATCH**. |
| `PUT …/departments/:id`; `PATCH` and `DELETE …/academic-years/:id` | `tenant.service.ts` | Check the method against the identity controllers. |
| `POST /staff/:id/employment-status` | `apps/people/…/staff.service.ts:213` | The backend is **PATCH**, and its response is a union (01 §C). |

## 4e. Shared-types pins

Every app and package pins `@aibrains/shared-types` **`^0.97.0`**, and the lockfile resolves it to 0.97.0. On 0.x, a caret does not cross minors, so none of the exports below are visible to the frontend today.

| Needed for | Version | Published? |
|---|---|---|
| Platform Core types (users, roles, staff, students, guardians, audit, timeline) | 0.105.0 | yes |
| Counter discount types | 0.105.1 | yes |
| Academics Wave 1 types | 0.106.0 | **no**. The owner publishes it (2FA) when the frontend is ready to consume it. |

**Recommendation:** bump to `^0.105.1` now, in one PR across every app and package, and check typecheck, tests and the build. Move to `^0.106.0` once it is published. `packages/types`, `ui`, `forms` and `date-utils` pin it too.
