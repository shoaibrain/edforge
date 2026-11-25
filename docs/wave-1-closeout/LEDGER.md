# Wave 1 close-out: verified disposition ledger

**Audit date:** 2026-11-25. Backend `main` `9a16e0f7` (= production); frontend `main` `018cae32` (= edforge.app).

**Method:** read-only. Every `close-*` row cites the merged PR and a file on `main`. If it couldn't be proven, the issue stays open.

**Paths:** relative to the repo root. In the backend sections, `FIN` = `server/application/microservices/finance/src`, `ACA` = `…/academics/src`, `IDN` = `…/identity/src`, `LIB` = `server/lib`, `ST` = `packages/shared-types/src/schemas`.

**Dispositions:**

| Disposition | Meaning |
|---|---|
| `close-done` | Shipped |
| `close-superseded`, `close-duplicate` | Replaced by, or the same as, another issue or PR |
| `keep-epic` | Close when its children close |
| `backlog` | Real work, not needed for Wave 1 |
| `wave-2` | Deferred to Academics Wave 2 |
| `parked` | Held by the owner |
| `ops-owner` | An operational run the owner does |
| `decision` | Waits on an owner decision |

---

## 1. Backend issues (`shoaibrain/edforge`)

### 1.1 Finance readiness (tracker #555)

| # | Ticket | Disposition | Evidence |
|---|---|---|---|
| 555 | Tracker | keep-epic | Closes last |
| 556 | EH identity hotfix | close after #580 | Only #580 is open |
| 557 | E0 | keep-epic | #577 (ops) |
| 558 | E1 | keep-epic | #588, #589 (ops) |
| 559 | E2 billing correctness | **close-done** | All 20 children closed; deploys #758, #765 |
| 560, 562, 563, 565, 566 | E3, E5, E6, E8, E9 | close after their children | All children are close-done below |
| 561 | E4 | keep-epic | Waits on decision #637 |
| 564 | E7 refund approvals | parked | Sprint 7 is not on `main` |
| 567 | E10 | keep-epic | Ops #666, #671, #673, #675 |
| 568 | E11 | keep-epic | Ops #676–#680 |
| 617 | FIN-3.3 | close-done | #787, `ST/finance/payment.schema.ts:520-528` |
| 618 | FIN-3.4 | close-done | #786, `FIN/common/entities/payment.entity.ts:211-215` |
| 619 | FIN-3.6 | close-done | #786, `FIN/common/entities/base.entity.ts:155-157` |
| 620 | FIN-3.8 | close-done | #791, `ST/finance/payment.schema.ts:690-694` (refund `idempotencyKey` required; re-checked) |
| 621 | FIN-3.9 | close-done | #786, `FIN/common/interceptors/idempotent.interceptor.ts:182,276,362` |
| 622 | FIN-3.10 | close-done | #786, `FIN/student-accounts/student-accounts.service.ts:1023,1190` |
| 623 | FIN-3.11 | close-done | #786, `FIN/payments/payments.service.ts:405,3468` |
| 624 | FIN-3.12 | close-done | #786, `FIN/payments/opening-settlement.ts:41` |
| 625 | FIN-3.13 | close-done | #787, `ST/finance/common.ts:137-153` |
| 626 | FIN-3.14 | close-done | #787, `ST/finance/invoice.schema.ts:251,271` |
| 627 | FIN-3.15 | close-done | #787, `ST/finance/fee-structure.schema.ts:69` |
| 628 | FIN-3.16 | close-done | #787, `FIN/common/services/overdue-detection.service.ts:98` |
| 629 | FIN-3.18 | close-done | #787, `LIB/finance-reconciliation/reconcile.ts:57-60` |
| 630–636 | FIN-4.1–4.7 | close-done | #793/#804. Audit puts and the query service: `FIN/common/entities/finance-ledger-audit.entity.ts:46`; `payments.service.ts:643,1172,3262`; `invoices.service.ts:4132`; `student-accounts.service.ts:876`; `FIN/audit/ledger-audit.controller.ts:14` |
| 637 | FIN-4.10 immutability ADR | decision | `docs/finance/decisions/ledger-immutability.md:3`: "Proposed" |
| 638 | FIN-4.11 log retention | close-done | `LIB/tenant-template/lambda-service.ts:71-72` |
| 653 | FIN-4.8 audit route | close-done | #805, `LIB/tenant-api-prod.json:31279` |
| 639–646 | FIN-5.2–5.11 | close-done | #816, #817, #827; switched on in #825. `ST/finance/invoice.schema.ts:95,212,414`; `invoices.service.ts:3987,3998`; `FIN/common/entities/invoice.entity.ts:130`; `ST/finance/payment.schema.ts:700`; `FIN/credit-notes/credit-notes.service.ts:211`; `server/service-info.txt:274` |
| 647–650, 652 | FIN-6.1–6.4, 6.7 | close-done | #828. `student-accounts.service.ts:788,793`; `FIN/common/errors/finance-errors.ts:70-71`; `ST/finance/student-account.schema.ts:208`; `reconcile.ts:711` |
| 651 | FIN-6.5 backfill (code) | close-done | #830, `scripts/operations/finance-backfill-opening-effective-date.ts`. The run is tracked in #840. |
| 654, 655, 656, 835 | FIN-7.1–7.3, 7.7 | parked | Sprint 7 |
| 657–665 | FIN-8.1–8.14 | close-done | #842/#851, #852, #876, #885. `FIN/statements/statement-breakdown.ts`; `packages/pdf-renderer/src/documents/StatementPdf.tsx:110`; `FIN/statements/statements.service.ts:215`; `FIN/payments/payments.controller.ts:162`; `FIN/dashboard/dashboard.service.ts:86-92,200` |
| 667, 670, 672 | FIN-9.2, 9.5, 9.8 | close-done | #854/#871. `reconcile.ts:111`; `FIN/scheduled.ts:24`; `online-payments-off.spec.ts` |
| 668, 669, 674 | FIN-9.3, 9.4, 9.10 | close-done (flag off) | #872. The schedule is disabled until its flag is set. The alarm is not created because the account's alarm budget is full. `LIB/tenant-template/finance-alarms.ts:9,37` |
| 666, 671, 673, 675 | FIN-9.1, 9.7, 9.9, 9.11 | ops-owner | Scripts and docs are on `main`; no run is recorded (#900) |
| 676–680 | FIN-10.1–10.5 | ops-owner | Rehearsal, security verification, accountant review and go-live sign-off. None has run. The go-live checklist is stale (2026-11-14). |
| 577 | FIN-0.9 impact report | ops-owner | The script is on `main`; it has not been run |
| 580 | FIN-H.2 forensics | close-done | Runs recorded on #714. The owner should note a disposition for its one ROLE_MISMATCH. |
| 588 | FIN-1.7 tenant-group backfill | ops-owner | No evidence of a run |
| 589 | FIN-1.8 enforce the claim check | ops-owner | `server/application/libs/auth/src/jwt.strategy.ts:35`. Flip `AUTH_CLAIM_CHECK` after #588. |

### 1.2 Other finance

| # | Title | Disposition | Evidence |
|---|---|---|---|
| 900 | Operator TODOs | ops-owner | 0 boxes ticked |
| 893 | Agreements spike | ops-owner | The code shipped (#898, #901–#903, #906–#908). Open: the runbook PR #895, the FIN-AG.4 pilot repair, and #905. |
| 877 | Epic S11 search | close-done | #882, #890, #892, #899. Detach #894 first. |
| 535 | Stale school name on receipts | close-done | #892, `FIN/payments/payments.service.ts:1972-1975` |
| 840 | FIN-6.5 apply | ops-owner | Not run |
| 826 | Role-based prod checks | ops-owner | The personas now exist; the checks aren't recorded |
| 767 | Enrollment history crosses schools | **in W1C-1** | `ACA/enrollment/enrollment.controller.ts:155-163` (re-checked: `schoolId` is optional) |
| 831, 897, 894, 806, 785, 755, 553, 536, 531, 1499 | Finance follow-ups | backlog | See the audit notes on each issue |
| 800, 554, 469, 1492 | Immutability, eligibleCount, event taxonomy, Principal approval | decision | |
| 1486–1519 | Finance roadmap (A1–A8, O1–O12, S1–S3, F2–F10) | backlog | None is built |

### 1.3 Identity and LILI-BUG

| # | Title | Disposition | Evidence |
|---|---|---|---|
| 500 | LILI-BUG epic | keep-epic | #507, #514, #517 stay open |
| 503 | Adding a guardian wipes userId | close-done | #511, `ACA/students/students.service.ts:1085-1096` |
| 505 | proRate ignored | close-done | FIN-2.3 (#598; deploys #758/#765), `FIN/common/services/pro-rate.service.ts:308-322` |
| 506 | Correlation IDs and PII | close-done | #513, #518, #520, and #1314 (`server/application/libs/logger/src/mask.ts:5`) |
| 482 | Portal accounts never provisioned | close-done | #1314 outbox, `ACA/students/guardian-portal-provisioning.ts:5` |
| 483 | User search incomplete | close-done | #882, `IDN/users/users.service.ts:1162-1175` |
| 485 | Status stuck at pending | close-done | #1314, `IDN/users/account-status.ts:50`; the backfill is recorded in `INDEX.md:49-50` |
| 507 | Pilot phantom debt | ops-owner (P1) | The remediation script isn't run |
| 514 | First guardian never primary | backlog (P3) | `ACA/common/mappers/student.mapper.ts:471` (re-checked) |
| 517 | IEMIS audit alarm is identity-only | backlog (P2) | `LIB/tenant-template/tenant-template-stack.ts:236-262` |
| 498 | Nepali address anchor | decision | |

### 1.4 Cost redesign and infrastructure

| # | Title | Disposition | Evidence |
|---|---|---|---|
| 462 | Hand-off tracker | keep-epic | #458–#461 and the C8.x items are open |
| 458, 459, 460, 461 | AdminWeb deleted tenants; analytics emit; settings resolver; GENERIC bell seed | backlog (P2–P3) | Still present on `main` |
| 1497 | Analytics tables archived | close-superseded by #1522 | Restored 2026-11-21 |
| 1498 | SQS triggers disabled | close-superseded by #1522 | Re-enabled 2026-11-21 |
| 543 | Analytics archived (older report) | close-duplicate of #1497 | |
| 1522 | Suspension follow-ups | backlog P1 | Scheduled after Wave 1 |
| 1482 | DevOps epic | decision | CI billing |

### 1.5 Academics Core

| # | Title | Disposition | Evidence |
|---|---|---|---|
| 1279 | Tracker | keep-epic | Closes after the S1→S10 flips |
| 1246–1267 (22 request issues) | Wave 1 inputs | close-done (most behind flags that are off) | Merged in #1523. For example: `ACA/sections/roster-checks.ts`, `ACA/common/section-state.ts`, `ACA/attendance/monthly-report.service.ts`, `ACA/students/admissions.service.ts`, `ACA/standards/standards-common.ts`, `server/application/libs/common-utils/src/academic-audit.ts`. Each issue's close comment names its flag. |
| 1251 | Messaging | parked | S9 |
| 1268–1276, 1278 | Sprint epics S0–S8, S10 | close after their request issues | Every ticket merged in #1523; the only open children are the request issues above |
| 1277 | S9 messaging | parked | |
| 1285–1296 | Integrity requests | close-done | For example `ACA/exams/exam-scores.service.ts:460,491,613`, `ACA/promotion/promotion-batch.service.ts:138,281`, `IDN/schools/bell-schedule.service.ts:460` (re-checked) |
| 1297 | Flash I/II year | ops-owner | The code is on `main`; it needs the analytics-stack deploy |
| 1415 | Family groups flag | close-done | `server/service-info.txt:181` |
| 1479 | Wave 2 backlog | wave-2 | |
| 1477 | Guardian as an Ed-Fi Contact | decision | ADR proposed |
| 1527, 1532, 1476 | Release holds | **in W1C-1** | §3 |
| 1528, 1530, 1533 | Rename propagation; transfer checks; QA scripts | backlog (after W1C) | §3 |
| 1535, 1536 | Test tenant; backend asks | keep (§3) | |

**Totals (213 issues):**

| Disposition | Count |
|---|---|
| close-done | 105 |
| close-superseded or close-duplicate | 3 |
| keep-epic | 15 |
| backlog | 48 |
| ops-owner | 18 |
| decision | 8 |
| parked | 7 |
| wave-2 | 1 |
| W1C, plus the two spike issues kept for §3 | 8 |

---

## 2. Frontend issues and PRs (`shoaibrain/edforge-saas-frontend`)

| # | Title | Disposition | Evidence / what remains |
|---|---|---|---|
| 609 | Catch-up pickup | close-done | #611, #636, #585 |
| 615 | Spike tracker | keep-open | Closes last |
| 616 | Contract and client | keep-open | Missing: `Idempotency-Key` on staff create (`apps/people/src/services/staff.service.ts:75-86`), and deleting `types/wave1.ts` after the 0.106.0 publish |
| 617 | Permissions | close-done | #648, #687. `packages/abac/src/engine.ts:43-76` |
| 618 | Users & Access | close-done | #644, #652, #653, #655, #687. Run 1 passed. B23 and B24 move to the backend. |
| 619 | Staff | close-done | #641, #657, #676. B22, B25, B26 and #1527 move to the backend. |
| 620 | Students | close-done | #647, #651, #662, #675. Paging moves to #633. |
| 621 | Guardians and portals | keep-open | One row per guardian; R3 (P-2, P-3, P-7); the S-14 "Invited" status |
| 622 | Security | close-done | #637, #640, #642. Enforced CSP (`vercel.json:20-24`). Token storage goes to the backlog. |
| 623 | Sessions, MFA, audit | keep-open | Validation only: MFA enrol and turn-off in production |
| 624 | Classrooms | blocked-backend | B10, #1532 |
| 625 | Curriculum | keep-open | Grade-band confirm (needed before S2); the course Standards tab |
| 626 | Attendance | close-done | #643, #666 |
| 627 | Grades and exams | keep-open | #579; the report card from the profile. Blocked: B3, #1476, #1532, and the exams decision. |
| 628 | Enrollment and import | keep-open | Flag walk S5/S6/S8; import has never run in production |
| 629 | Finance totals | blocked-backend | B12, B2 |
| 630 | Finance capabilities | blocked-backend | B1, B28, B29; the gateways decision |
| 631 | Settings and organization | backlog | The archetype-driven organization page needs design |
| 632 | Home metrics | keep-open | The finance card isn't year-scoped |
| 633 | Read performance | blocked-backend | B10, B11, B12 |
| 634 | Dates and language | keep-open | 44 raw date calls; Nepali digits |
| 635 | Switchboard | keep-open | The `UNKNOWN_FIELDS` (S1) and band-overlap (S2) gaps; the allowlist PRs |
| 371, 426–430, 434–436, 438, 480, 530, 580 | Older bugs and finance follow-ups | close-done | #460–#472, #478, #459, #611, #643, #649, #654, #614 |
| 431, 432, 433 | Sprint 7 refund approvals | parked | |
| 437 | Finance types from shared-types | keep-open | `packages/types/src/billing.ts:412` |
| 463 | Finance role checks | blocked-backend | B34, #1535 |
| 470 | Native confirms | backlog | 23 remain |
| 471 | Duplicate | close-duplicate of #470 | |
| 473 | English refusal in the Nepali UI | keep-open | `EditStudentModal.tsx:387` |
| 579 | Grade rounding | keep-open | `apps/academics/src/lib/progress.ts:163,170` |
| 507, 508, 512, 516, 517, 518, 520, 524 | Platform Core sprints and epic | close-superseded | Replaced by #615, #621, #622 and #623 |
| 509 | S2 read scope | keep-open | R4 route guards |
| 510, 511, 513, 514, 515 | S3, S4, S6, S7, S8 | close-done | #641, #644, #648, #657, #677, #687 |
| 519, 522, 523 | S12; e2e personas; affordance snapshot | backlog | |
| PR 573 | Design handoff | keep-open | Owner reference |
| PR 610 | Catch-up docs pack | close-superseded | `docs/backend-sync/PLAN.md` on `main` |
| PR 639 | Finance perf draft | close-superseded by #649 | The rest waits on B12, as a fresh PR |

**Totals (64 items):**

| Disposition | Count |
|---|---|
| close-done | 25 |
| close-superseded | 10 |
| close-duplicate | 1 |
| keep-open | 15 |
| backlog | 5 |
| blocked-backend | 5 |
| parked | 3 |

---

## 3. Backend asks (#1536, #1535 and the release holds), checked against code

| Ask | Verdict | Where (backend `main`) | Plan |
|---|---|---|---|
| Private classroom-read gap | Handled privately | — | W1C-1 #1 |
| #1527 transactions on the function role | Confirmed | `IDN/common/services/dynamodb-client.service.ts:541-558`; the only `Delete` is `IDN/staff/staff-assignment.service.ts:487-500` | W1C-1 #2 |
| #1532 grade names a classroom that doesn't exist | Confirmed | `ACA/grades/grades.service.ts:148-202`; `ACA/common/section-state.ts:59-69` | W1C-1 #3 |
| B42 + reserved words | Confirmed (re-checked) | `IDN/schools/location.service.ts:163`; `IDN/academic-years/academic-years.service.ts:363,890`; `IDN/schools/schools.service.ts:1911`; `IDN/users/users.service.ts:858` | W1C-1 #4 |
| B34 Accountant can't read years | Confirmed | `IDN/academic-years/academic-years.controller.ts:72-73,97-98,146-147,200-201,260-261`; `IDN/common/entities/role-assignment.entity.ts:288-294` | W1C-1 #5, `calendar:view` |
| #1476 Teacher and VP `grades:create` | Confirmed | `role-assignment.entity.ts:255,282` | W1C-1 #6, after #1532 |
| B36 teacher of record writes | Built; the flag is off | `ACA/common/services/section-staff-authority.service.ts:41-69`; `ACA/grades/grades.controller.ts:53-56` | Phase C flag; no code |
| B39 `schoolYear` empty | Confirmed | `ACA/enrollment/student-school-association.controller.ts:171` | W1C-1 #8 |
| B40 can't clear a role's end date | Confirmed | `ST/identity/role.schema.ts:100`; `IDN/roles/roles.service.ts:467-470` | W1C-1 #9 |
| B24 Enable makes an invited account active | Confirmed | `IDN/users/users.service.ts:473-490`; `IDN/users/account-status.ts:38` | W1C-1 #10 |
| B25 staff "today" is the UTC date | Confirmed | `IDN/staff/staff-lifecycle.service.ts:137,513`; `IDN/staff/staff-lifecycle-schedule.ts:29` | W1C-1 #11 |
| B35 "password never changed" | Confirmed | `IDN/security/security.service.ts:162` | W1C-1 #12 |
| B38 grading-period delete | Confirmed | Spec `LIB/tenant-api-prod.json:2989`; controller has only PUT (`academic-years.controller.ts:221`) | W1C-1 #13, option (a) |
| B7 `errorCode` vs `code` | Confirmed | `server/application/libs/exceptions/src/global-exception.filter.ts:81-82` | W1C-1 #14 |
| B9 CSV formulas | Confirmed | `FIN/invoices/invoices.service.ts:6520`; `FIN/payments/payments.service.ts:3876`; `ACA/enrollment/enrollment.service.ts:1681` | W1C-1 #15 |
| #767 enrollment history | Confirmed | `ACA/enrollment/enrollment.controller.ts:155-163` | W1C-1 #7 |
| B22 staff counts by role | Confirmed gap | `IDN/staff/staff-summary.ts:16-36` | W1C-2 #1 |
| B23 user counts | Confirmed gap | `IDN/users/users.service.ts:1124-1137` | W1C-2 #2 (+SIS) |
| B12 finance summary | Partly exists | `FIN/dashboard/dashboard.service.ts:68-150`; `payments/summary` already has `netCollected` | W1C-2 #3 |
| B1 duplicate admission fees | Code gap + data check | Enrollment invoices skip the scan guards: `FIN/invoices/invoices.service.ts:2152` | W1C-2 #4, decision first |
| B41 year-end | Confirmed | `ACA/promotion/promotion-batch.service.ts:221-224`; `ACA/attendance/attendance.service.ts:1458-1460` | W1C-2 #5 |
| B26 scheduled staff changes | Confirmed | `IDN/staff/staff-lifecycle-schedule.ts:19-31` | W1C-2 #6 (+SIS) |
| B11 families with members | Partly exists | Family search embeds members; the list doesn't (`ACA/families/families.controller.ts:101-126`) | W1C-2 #7 |
| B15 "in no classroom" count | **Already exists** | `GET /academics/grade-level-rules/unplaced-students` (`ACA/courses/grade-level-rules.controller.ts:42-52`) | Frontend sums it |
| B10 classrooms today | Partly exists | The attendance overview per classroom | backlog |
| B2 accounts vs students | Decision + data | `FIN/student-accounts/student-accounts.service.ts:345-410` | decision |
| B3 exam status vs dates | Decision | `ACA/exams/exam-state-machine.ts:44-50` | decision |
| B4 monthly report count | Data check | `ACA/attendance/monthly-report.service.ts:104,113-127,143` | backlog |
| B5 departments | Not reproducible; the rename hits R2 | `IDN/schools/schools.service.ts:1806-1812,1911` | Covered by W1C-1 #4 |
| B6 one audit reason | Confirmed | `FIN/payments/payments.service.ts:3367` | backlog (conflicts with Sprint 7) |
| B8 refusals with no code | Confirmed | Each service's `common/guards/permission.guard.ts` | backlog (sweep) |
| B13, B14 finance report, day close, bulk send | New work | #1504 | decision: V1 scope |
| B16, B17, B18, B20 IP, log tenant, fail-open alarm, SVG | Confirmed | `IDN/security/security.controller.ts:201-210`; `server/application/libs/logger/src/correlation.middleware.ts:44-51`; `server/application/libs/auth/src/session-revocation.ts:82-83`; `IDN/branding/branding.types.ts:24` | backlog (security) |
| B19 teacher bulk unfinalize | Decision | `ACA/grades/grades.service.ts:798-815` | decision |
| B21 refresh-token lifetime, TenantAdmin MFA | Decision | `LIB/tenant-template/identity-provider.ts:86-87` | decision |
| B27–B33 audit names, credit-note filter, payment filters, duplicate dismissal, grade-band rules, MFA reset, guardian merge | Confirmed gaps | See each row in #1536 | backlog (B31, B33 need decisions) |
| Exams for teachers | Decision + 2 code blockers | No role holds `exams`; `exams` isn't in the permission registry; the `update`/`publish` actions aren't in the action list (`ST/identity/role.schema.ts:15-24`) | decision |
| #1528, #1530, #1533 | Confirmed | `ACA/courses/courses.service.ts:533-540`; `ACA/enrollment/enrollment.service.ts:1157-1188`; `scripts/smoke-tests/*` | backlog after W1C |
| #1535 test tenant | Personas seeded by `scripts/operations/core-seed-personas.ts`; no selective cleanup tool | — | Teacher+Accountant and Staff personas: S; cleanup tool: L |

## 4. Decisions waiting on the owner

| # | Decision | Recommendation |
|---|---|---|
| 1 | B34: `calendar:view` for every role, or widen Accountant to `scheduling:view` | `calendar:view` |
| 2 | Teacher writes: the per-tenant `acadSectionStaffWrite` flag, and #1476 after #1532 | Yes, in that order |
| 3 | Exams: what a teacher may read; whether Principal and VP get exams | List only for Wave 1; scores in Wave 2 |
| 4 | B38: hide inactive periods (a), or a real delete with reference checks (b) | (a) now, (b) in the backlog |
| 5 | B1: does "one-time" mean once per student or once per year? Also approval for the data check | |
| 6 | B2: which population counts toward "owed now" | |
| 7 | B3: should exam status changes enforce the exam dates? | |
| 8 | B19: may a teacher bulk-unfinalize? | |
| 9 | B21: refresh-token lifetime; MFA required for TenantAdmin | |
| 10 | B13, B14: day close, monthly report and bulk send in V1? | |
| 11 | B33: the guardian merge rule | |
| 12 | B41: a nullable attendance rate (a contract change) | Yes |
| 13 | #1528: resolve the name at read time, or use the outbox | Resolve at read time |
| 14 | B24: repair the accounts already flipped to active | Yes, after a dry run |
| 15 | Sprint 7: land it or drop it (B6, B9, B12 and B29 touch the same files) | |
| 16 | Payment gateways in V1; whether finance roles see staff contacts (R-4) | |
| 17 | ADRs: ledger immutability (#637), Guardian as a Contact (#1477) | |
| 18 | The CI budget (#1482) | |
