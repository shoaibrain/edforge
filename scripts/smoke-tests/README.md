# Smoke suites — environment

## Dev tenant only

Run these suites **only against the dev tenant, never the pilot**. Most of them
write data (fee structures, invoices, payments, credit notes) and do not clean
up after themselves. Before a run, check that the token you export belongs to a
dev-tenant user and that `SCHOOL_ID` and every other id belong to that tenant.

Every suite here that writes checks this at run time, before its first write:
it reads the token's tenant and stops unless it is tagged `internal-dev` (or
`internal-dev-rehearsal`) and you have named it exactly.

- Most call `requireDevTenant` (`lib/dev-tenant-guard.ts`): set `CONFIRM_TENANT`
  to the tenant's name. The token must be able to read its own tenant (use a
  TenantAdmin). `parent-portal-smoke` and `student-portal-smoke` also need
  `TENANT_ADMIN_TOKEN` of the same tenant for the check, since a parent or
  student token cannot read the tenant.
- The wave-1, post-deploy, persona-journey, documents, scheduling and
  term-rehearsal suites make the same check themselves and take the name in
  their own way (a flag or an environment variable).
- The check calls `GET /tenants/:id` on the suite's API base, so a suite pointed
  at one local service that has no tenant route stops there.

`dev-tenant-guard-coverage.spec.ts` names the scripts that need no check, with
the reasons, and fails for a new writing script that has none:
`npm run test:scripts -- scripts/smoke-tests`.

`API_BASE_URL` has no default.

Never commit a real URL, hostname, token, tenant id or school id: every value
below comes from the environment. Tokens expire; export a fresh one per run.

## Variables

| Variable | What it is | Read by |
|---|---|---|
| `API_BASE_URL` | API Gateway stage URL, no trailing slash. Paths are appended directly (`/finance/...`), with no `/api` prefix. | all suites below except `finance-ledger-render` |
| `SCHOOL_ID` | A school on the dev tenant. | all suites below (`identity-service-flow` creates its own) |
| `TENANT_ADMIN_TOKEN` | Cognito ID token of a TenantAdmin. | `finance-e2e-comprehensive`, `finance-edge-cases-e2e`, `finance-billing-flow`, `finance-bulk-ops-smoke`, `rbac-smoke-test` |
| `ID_TOKEN` | Cognito ID token. For `parent-portal-smoke` it must be a **parent's** token. | `golden-thread-flow`, `identity-service-flow`, `parent-portal-smoke` |
| `ADMIN_TOKEN` | Cognito ID token of an admin. | `finance-ledger-render` |
| `JWT` | Bearer token for the PDF checks. | `c1-pdf-endpoints.sh` |
| `STUDENT_ID` | A student on `SCHOOL_ID`. | `finance-e2e-comprehensive`, `finance-edge-cases-e2e`, `finance-billing-flow` |
| `STUDENT_ACCOUNT_ID` | That student's billing account id. | `finance-ledger-render` |
| `INVOICE_ID` | An existing invoice on `SCHOOL_ID`. | `c1-pdf-endpoints.sh`, `finance-ledger-render` |
| `PAYMENT_ID` | An existing completed payment on `SCHOOL_ID`. | `c1-pdf-endpoints.sh` |
| `ACADEMIC_YEAR_ID` | The academic year's **`yearId`** (the field is `yearId`, not `id`) from `GET /schools/{schoolId}/academic-years`. An empty value breaks fee-structure creation. | `finance-e2e-comprehensive`, `finance-edge-cases-e2e`, `finance-billing-flow`, `rbac-smoke-test` |

`finance-billing-flow` also reads the optional `ACADEMIC_YEAR` (the year's
label, default `2082-2083`). `finance-ledger-render` takes its API base from
`API_BASE` and the frontend from `FRONTEND_BASE`.

## Role tokens

| Suite | Tokens |
|---|---|
| `rbac-smoke-test` | `TENANT_ADMIN_TOKEN`, `PRINCIPAL_TOKEN`, `TEACHER_TOKEN`, `STAFF_TOKEN`, `COUNSELOR_TOKEN` — one per role. For the teacher scope checks also `TEACHER_SECTION_ID` (a section the teacher is assigned to) and `OUT_OF_SCOPE_STUDENT_ID` (a student outside the teacher's sections). |
| `parent-portal-smoke` | `ID_TOKEN` of a parent linked to a student on `SCHOOL_ID`. It checks that the parent can open their own child's records and not another's, so an admin token does not exercise it. |
| `finance-e2e-comprehensive` | `TENANT_ADMIN_TOKEN`. While charge adjustments are on (`FINANCE_CHARGE_ADJUSTMENTS_ENABLED`, found by the script's probe), Phase 11 also needs `PRINCIPAL_TOKEN` and `ACCOUNTANT_TOKEN`: internal-dev users holding only that role at `SCHOOL_ID`. Without them the phase is skipped with a loud warning (test users: #826); set `REQUIRE_CONCESSION_ROLES=1` to make that a failure. With the flag off it is skipped. |
| `golden-thread-flow` | A single `ID_TOKEN`; the script reads no per-role variables. Every module runs as that one user, so steps the user's role may not perform fail. |

## Example

```bash
API_BASE_URL="<api-base-url>" \
TENANT_ADMIN_TOKEN="<jwt>" \
SCHOOL_ID="<school-id>" \
STUDENT_ID="<student-id>" \
ACADEMIC_YEAR_ID="<yearId>" \
npx ts-node scripts/smoke-tests/finance-e2e-comprehensive.ts
```

## Finance term rehearsal (`finance-term-rehearsal.ts`, FIN-10.1, FIN-10.2)

One term's money end to end: fee structures → bulk bill → collect (cash, a
cheque, one family payment across two students) → corrections (charge
adjustment, a `return_money` and a `price_reduced` refund, a void, a write-off,
an opening balance set and revised downward with `confirmExistingHistory` and a
note) → statements. `reconcile()` runs over the rehearsal students' rows after
every step. Any violation, or a balance that did not move by the step's amount,
fails the run. From the corrections on, every step also checks each student's
statement: the FIN-8.1 breakdown identities, closing balance = account balance,
and a regenerated statement repeating the same figures.

- **Roles.** Concessions run as the TenantAdmin (`APPROVER_REQUIRED`); the
  write-off runs as the Principal. Each token's role claim must match the role
  it is passed as (`TenantAdmin` for `TENANT_ADMIN_TOKEN`, `TenantUser` for
  `PRINCIPAL_TOKEN` and `ACCOUNTANT_TOKEN`). With `ACCOUNTANT_TOKEN` set, each
  concession is first tried as the Accountant and must be refused with 403
  `APPROVER_REQUIRED`. Without `ACCOUNTANT_TOKEN` those checks, and without
  `PRINCIPAL_TOKEN` the write-off, are skipped loudly (test users: #826);
  `REQUIRE_SECOND_ROLES=1` fails instead.
- **Retries.** Every keyed write is sent twice with the same key, and the
  retry must post nothing.
- **Charge adjustments.** The script probes `FINANCE_CHARGE_ADJUSTMENTS_ENABLED`
  without writing. While it is off, the adjustment and the `price_reduced`
  refund are skipped loudly; `REQUIRE_CHARGE_ADJUSTMENTS=1` fails instead.
- Refund approval (Sprint 7) is not exercised.

- **Tag-gated.** The tenant of `TENANT_ADMIN_TOKEN` must carry `tenantTag`
  `internal-dev` or `internal-dev-rehearsal` in its identity METADATA row
  (read with the operator's AWS credentials); `production`, another tag or no
  tag is refused before any write, and `--confirm <tenant name>` must match.
  `PRINCIPAL_TOKEN` and `ACCOUNTANT_TOKEN` are optional and must name the same
  tenant.
- **Students.** Pass at least three students of `--school` kept for
  rehearsals (`--students a,b,c`; the first two are paid as one family). The
  run leaves its invoices and payments on them, labelled `REH <runId>`.
- **Unique per run.** A new run id (`reh-YYYYMMDD-xxxxxx`) is made each time;
  `--run-id` reuses one, and a run id already used at the school is refused,
  also after cleanup.
  Every keyed write derives its key from the run id and step, so a retried
  request posts once. The run's fee structures are soft-deleted at the end
  unless `--keep-fees` is passed.
- **Reads DynamoDB, writes only through the API.** The books are read with
  `Query` on the token's tenant partition (`--finance-table`, default
  `edforge-finance-basic`), as the reconciliation script does.

```bash
export EDFORGE_API_BASE="<api-base-url>"
export TENANT_ADMIN_TOKEN="<jwt>"
AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
  scripts/smoke-tests/finance-term-rehearsal.ts \
  --school <school-id> --students <id>,<id>,<id> \
  --academic-year <label> --academic-year-id <yearId> \
  --confirm <tenant name> \
  --summary "${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}/term-rehearsal.json" --index-entry
```

Locally the same sequence runs through the real services on DynamoDB Local,
with `assertBooks()` after every step:

```bash
cd server/application
LOCALSTACK_ENDPOINT=http://localhost:8000 npm run test:integration -- finance-term-rehearsal
```

### Recording a run in `docs/deploys/INDEX.md`

The script prints only counts, totals and pass/fail, and refuses to print a
UUID, ARN, email, 12-digit account id, token or URL. `--index-entry` prints a
ready entry for the "Sanitized Timeline":

1. Run with `--index-entry`; keep the full stdout and the `--summary` file in
   the private evidence directory, never in the repository.
2. Paste the printed `### <date> — Finance term rehearsal …` block into
   `docs/deploys/INDEX.md` and fill in the PR numbers.
3. Run `npm run lint:deploy-evidence` before opening the PR.

## Academics Core smoke (`academics-core-smoke.ts`, ACAD-10.B04)

The production gate of the Academics Core epic: a read-only walk of the epic's
routes (S1–S10) on one school, as a TenantAdmin. Every probe is a GET except the
ACAD-10.B03 counter repair, which is sent as a dry run (no `apply`) and writes
nothing. A probe whose arguments are missing is skipped, never guessed.

```bash
EDFORGE_API_BASE="<api-base-url>" EDFORGE_JWT="<TenantAdmin id token>" \
npm run smoke:academics-core -- --school <schoolId> --year <academicYearId> \
  --calendar-month <YYYY-MM> --from <YYYY-MM-DD> --to <YYYY-MM-DD> \
  --environment non-prod --report <path outside the repo>
```

The report lists ticket, route template, status, row count and time only. It is
checked against the `lint:deploy-evidence` patterns (UUIDs, ARNs, account ids,
emails, JWTs, AWS hosts) and URLs before it is written, and the run fails if it
would carry one. Run it on the non-production environment first, then on
production after the approval gate; only a summary goes into
`docs/deploys/INDEX.md`.

## Scheduling and calendar suite (`scheduling-calendar-e2e.ts`, #1638)

The backend regression suite for the year planner, bell sets, class periods
and the timetable. It walks how a school sets up and runs its year on one
school of the dev tenant, then deletes everything it made:

- **A1 calendar:** the holiday seeds (with and without `region`), a 3-day break
  whose effect on the year's and the month's school-day counts is computed by
  hand, `generate-calendar` refusing a request with no date window (the suite
  never regenerates the year: merge mode rewrites every system-written row,
  so it would wipe the dev year's holidays and default bell), seed holidays
  written twice through
  `POST /calendar-blocks` as the year page does, and the shift-profile
  classification of a regular day, the weekly day off, a public holiday, a day
  inside a break, an exam-week day and a holiday inside an exam week.
- **A2 bells:** class periods in their own `periodSet`, both presets, a blank
  set edited through PATCH (a "Tiffin" break keeps its name), refusals
  (overlapping blocks and class periods, deleting the default, teacher writes),
  the single default, the `effectiveDate` rule (a set dated today is in effect
  today; one dated tomorrow is not), and the **block → class period mapping**
  (D1) for every set, read back from `shift-profile`; the pilot's day and
  06:00 morning shifts with their own hours, and a bell for one grade (its
  grade gets it from `shift-profile`, other grades and the default do not;
  unknown grades, a second bell for the grade and making it the default are
  refused). The grade bell uses an enabled grade other than `GRADE` and is
  switched off before A3.
- **A3 timetable:** 3 classes × the day's periods × every school day for
  4 teachers (each carries 4–7 periods a day); every teacher's timetable for
  each day of a week (each class once, at its time; nothing on a day off);
  `sectionId`, `teacher=me` and role scope; the whole school's day
  (`scope=school`, paged; every class once and each teacher's load); clash checks through
  `POST /academics/sections/check` (teacher, room, non-school day,
  `periodsPerWeek`) and, with `STUDENT_ID`, a student in two sections.
- **A4–A5:** section attendance on a school day and a day off (baseline), and
  the p95 of 20 calls to `shift-profile`, the timetable and the bell list
  (fails above 1.5 s).
- **A6 clean-up:** restores the school's default bell, deletes every
  `SCE-<runId>` record (and sweeps leftovers with the prefix), and fails unless
  the bell sets, default, class periods, sections, courses, calendar blocks and
  school-day counts equal the snapshot taken at the start.

Academic years cannot be deleted, so the suite works in the school's current
year rather than opening one.

The run's courses and its grade bell use enabled grades that no running shift
of the school already times (a classroom of a shifted grade may only meet in
its shift's periods). When every grade follows a shift, A3 is skipped unless
`GRADE` names one; run the timetable checks on a school without shifts.

**Known gaps.** A check tied to an open #1638 item (the list is `KNOWN_GAPS`
in `lib/scheduling-calendar-model.ts`) is reported as `skip (gap Bn)` while the
deployed backend still behaves the old way, and passes once it does. The PR
that lands an item removes it from that list, which makes its checks
strict. `SCHED_E2E_STRICT=1` fails every open gap.

| Variable | What it is |
|---|---|
| `API_BASE_URL` | API Gateway stage URL, no trailing slash. |
| `SCHOOL_ID` | A test school on the dev tenant with a current academic year and a generated calendar. |
| `TENANT_ADMIN_TOKEN` | Cognito ID token of a TenantAdmin of the dev tenant. |
| `CONFIRM_TENANT` | The dev tenant's name, exactly. The run refuses a tenant tagged `production` or any tag other than `internal-dev`/`internal-dev-rehearsal`. |
| `PRINCIPAL_TOKEN`, `TEACHER_TOKEN` | ID tokens of dev-tenant users holding only that role at `SCHOOL_ID`. Without them the role checks are skipped; `REQUIRE_ROLES=1` fails instead. |
| `STAFF_IDS` | Four staff ids of teachers at `SCHOOL_ID`, comma-separated; the **first is the `TEACHER_TOKEN` user**. Without four, A3 is skipped. |
| `STUDENT_ID` | Optional: a test student, for the student-clash check (it leaves two ended section associations on the student). |
| `PARENT_TOKEN` | Optional: a parent linked to `STUDENT_ID`, for the parent timetable read. |
| `LOCATION_ID` | Optional: a room at `SCHOOL_ID`, for the room-clash check. |
| `GRADE` | Optional: the grade code for the run's courses (default: the school's first enabled grade). |
| `SCHOOL_TZ` | Optional: the school's time zone for "today" (default `Asia/Kathmandu`). |
| `ARCHETYPE`, `REGION`, `SEED_YEARS` | Optional: the holiday seeds to check (default `PABSON`, `NPL`, `2083,2084`). |
| `SCHED_E2E_STRICT` | `1` fails every open gap. |
| `REPORT_PATH` | Optional: also write the report there (outside the repository). |

```bash
API_BASE_URL="<api-base-url>" SCHOOL_ID="<school-id>" CONFIRM_TENANT="<tenant name>" \
TENANT_ADMIN_TOKEN="<jwt>" PRINCIPAL_TOKEN="<jwt>" TEACHER_TOKEN="<jwt>" \
STAFF_IDS="<teacher-token staff id>,<id>,<id>,<id>" \
npm run smoke:scheduling-calendar
```

The report lists route templates, statuses, codes, counts and times only; it
is checked against the `lint:deploy-evidence` patterns before it is printed.
Add a sanitized summary line to `docs/deploys/INDEX.md` only when the suite
runs as part of a deploy.

## Post-deploy feature pack (`post-deploy-features.ts`, 2026-12-17 releases)

Checks each backend feature of the 2026-12-17 phased deploys on the internal
test school after its phase is deployed. It follows the route merge order
(project file `edforge-plan/2026-12-17-route-merge-order.md`): each feature
carries that order's step, and the features that add no route run as step `F`
every time.

| Step | Feature | PRs | Flag (off = skip) | Reads | `--writes` |
|---|---|---|---|---|---|
| 1 | `library` | #2057 | `acadLibrary` | settings, titles, overdue loans, fines | none |
| 2 | `transport` | #2061 | `acadTransport` | vehicles, routes | vehicle created, then deactivated |
| 3 | `inquiries` | #2062 | `acadInquiries` | list, summary | inquiry created, read, then closed as lost |
| 4 | `onboarding` | #2047 | none | overview `include=setup` (8 steps); undo of an unknown job is 404 | none |
| 5 | `consent` | #2048 | none | a student's consents | none |
| 6 | `qr-scan` | #2056 | `acadQrScan` | an empty scan batch is 400 | none |
| 7 | `tags-groups` | #2051, #2072 | none | tags, groups, a student's tags | the one `QA post-deploy` tag created (or reactivated) then archived; rule group previewed, created, read, deleted |
| 9 | `student-leave` | #2098 | `acadStudentLeave` | the school queue, a student's requests | none |
| 9a | `notices` | #2102, #2104 | `acadNotices` | manage and reader lists | staff notice scheduled a year ahead, checked hidden, withdrawn |
| 9c | `ptm` | #2109 | `acadPtm` | meetings list | draft meeting a year ahead, read, then closed |
| 9c | `ptm-own-teachers` | #2141, #2142 | `acadPtmOwnTeachers` (no off code: checked in the writes) | none | on a draft meeting a year ahead, for a made-up teacher with no sign-in: a staff id not at the school is 400 `PTM_TEACHER_STAFF_INVALID`; slots with no staff link are 400 `PTM_TEACHER_STAFF_REQUIRED` with the flag on and opened with it off; slots naming the first staff member open; the meeting is closed |
| 9d | `guardian-forms` | #2115 | `acadGuardianForms` | forms list | none |
| 11 | `student-documents` | #2074, #2088, #2103 | none | restore of an unknown document is 404 | none |
| 13 | `data-export` | #2052, #2073, #2086 | none | latest export (404 before the first); the Principal and the Teacher are refused (403) | with `--export` only: one full export request |
| 14 | `record-documents` | #2101, #2116 | `acadRecordDocuments` | school documents, expiring list, the first staff member's documents | none |
| 14b | `id-cards` | #2122 | `acadIdCards` | the first classroom's ID cards as one card a page: a binary PDF; the Teacher is refused | none |
| 14c | `staff-id-cards` | #2124, #2140, #2143 | `acadIdCards` | the first staff member's card: a binary PDF; the Teacher is refused | none |
| 14c2 | `admit-cards` | #2128 | `acadAdmitCards` | an exam that does not exist is 404 after the flag and role checks; the Teacher is refused | none |
| 14c3 | `seat-plans` | #2129 | `acadSeatPlans` | the same, for a made-up exam and room | none |
| 14c4 | `invigilation` | #2130, #2131, #2133 | `acadInvigilationRoster` | the same | none |
| 14e | `residential` | #2134, #2136-#2139 | `acadResidential` | residences, live stays, open leaves; residences read as the Principal; the Teacher is refused | residence `QA <runId>` created, its occupancy read, then closed |
| 14g | `diary` | #2144 | `acadDiary` | the first classroom's last 7 days; a 40-day range is 400 | a note six days ahead (a day that already has one is left alone), listed, a second write without the version is 409, then removed |
| 14h | `lesson-log` | #2145 | `acadLessonLog` | the first classroom's lessons with `coverage { total, covered, overdue }` | lesson `QA <runId>` planned, marked covered, a stale version is 409, covered in the future is 400, then removed |
| 15 | `sign-in-config` | #1785 (#2110) | none | public read with no token: only `{ userPoolId, appClientId, region }` (and `migrating`); a bad subdomain is 400 | none |
| F | `inquiry-public-link` | #2320, #2321, #2325 | `acadInquiries`, `acadInquiryPublicLink` (reminders: `acadInquiryReminders`, no route) | link status; unknown public token is a bare 404 on GET and POST with no token; admit with `fromLead` for an unknown inquiry is 404 | a link made then revoked, only when the school has no live link |
| F | `missing-papers` | #2097 | none | students `include=documents` carry `documentTypes` | none |
| F | `principal-staff` | #2105, #2114 | none | school staff and one staff record, read as the Principal | none |
| F | `function-only` | #2093, #2079, #2064, #2066, #2068, #2069, #2065 | none | attendance overview (notes `attendanceStreaks`), setup problems (notes `readiness`), fee structures, agreements, finance dashboard | none |

Not covered here, on purpose: printing a real exam's admit cards, seat plan or
roster (the test school's exams change; the draft-exam refusal and the layouts
are unit-tested), residential stays and leaves (they would move a real student
into a bed), and a guardian reading the diary or booking a teacher's slot (needs
a guardian sign-in). Offboarding itself (#2052) deletes a tenant and
is checked with `tenant-lifecycle-lambda.ts` on a throwaway tenant, never on
the test school; the duplicate-bill guard, termly fees and agreement changes
write money and are covered by their unit tests and `finance-term-rehearsal`;
QR scans, library loans and leave requests would mark attendance, lend a copy
or need a guardian token; guardian forms and slot bookings need a guardian;
a principal adding staff would create a sign-in and send an invitation, so
the principal checks only read. Notices to a tag or group (#2104) add no route
and are covered by the notice reads.

### Run it

Same environment as `post-deploy-readonly.ts` (`EDFORGE_API_BASE`,
`SMOKE_USER_POOL_ID`, `SMOKE_CLIENT_ID`, `SMOKE_USERNAME`, `SMOKE_PASSWORD`,
`SMOKE_SCHOOL_ID`, `SMOKE_TENANT_NAME`). Optional: `SMOKE_PRINCIPAL_USERNAME` and
`SMOKE_PRINCIPAL_PASSWORD` (a Principal of the same tenant; without them the
principal checks are skipped), `SMOKE_TEACHER_USERNAME` and
`SMOKE_TEACHER_PASSWORD` (a Teacher of the same tenant, for the role denials;
skipped without them) and `SMOKE_SUBDOMAIN` (the test tenant's sign-in
subdomain; a made-up one otherwise, which still answers the default pool).
The user is the test tenant's
TenantAdmin; the pack refuses any tenant not tagged `internal-dev` or not
named `SMOKE_TENANT_NAME`.

```bash
PACK="npx ts-node --compiler-options {\"module\":\"commonjs\"} scripts/smoke-tests/post-deploy-features.ts"
$PACK --through 3                 # after merge-order steps 1-3 are deployed: reads only
$PACK --through 3 --writes        # then the write checks for the same steps
$PACK --only notices --writes     # one feature
$PACK --through 13 --export       # the once-a-day data export request
$PACK --through 14h --expect-off residential,diary,lesson-log   # right after the deploy, flags still off
$PACK --only diary,lesson-log --writes --expect-on diary,lesson-log   # after turning them on for the test tenant
```

1. After each deploy phase, run with `--through` set to the last deployed
   step. Read the `FEATURES_RESULT` line; the exit code is 1 on any failure.
2. `NOT_DEPLOYED` means API Gateway has no such path: the phase did not reach
   `shared-infra-stack`, or the route regenerate missed it.
3. A `skip ... (flag off)` is expected until the flag is turned on for the
   test tenant. Turn it on, wait a minute for the flag cache, and run again
   with `--only <feature>`.
   `--expect-off <features>` checks the flag-off path on purpose: the off code
   passes and any other answer fails (a role denial refused before the flag is
   read still passes), and those features' writes are skipped. Run it right
   after a deploy, when every new flag should still be off.
   `--expect-on <features>` turns the off code into a failure. For
   `ptm-own-teachers`, whose flag has no off code, the two options decide which
   answer the unlinked-slot write must give.
4. Run `--writes` only once reads pass. Each record is named `QA <runId>`
   (the id is printed on the first line). A failed clean-up step fails the run;
   find the record by that name and close it by hand.
