# Deploy Evidence Index

Tracked source must not contain raw deployment logs, smoke-test transcripts,
JWT-derived claims, tenant UUIDs, account IDs, ARNs, presigned URLs, operator
emails, or environment-specific hostnames.

Raw deploy output belongs in a local/private evidence store such as
`$EDFORGE_DEPLOY_LOG_DIR` or `/tmp/edforge-deploys`. Summaries may be added to
this file only after they are manually redacted and are useful as durable public
project history.

## Current Policy

- `docs/deploys/INDEX.md` is the only tracked file allowed in this directory by
  default.
- Do not force-add `.log`, `.csv`, or ad-hoc deploy prompt files under
  `docs/deploys/`.
- When a deploy needs review evidence, keep raw output private and add a short
  sanitized note here with commit/PR numbers, high-level outcome, validation
  status, and follow-up work.
- Run `npm run lint:deploy-evidence` before opening a PR that touches deploy
  evidence.

## Sanitized Timeline

Detailed historical raw logs, CSVs, and ad-hoc deploy prompts were removed from
tracked source after the July 2026 source-hygiene review because they contained
operator-specific deployment evidence. The entries below preserve durable public
status without raw log links, account IDs, ARNs, tenant UUIDs, operator emails,
JWT claims, or environment-specific hostnames.

### 2026-12-24 — Backend release 3 (`6272420`) — Live, GREEN

- **Scope:** backend release 3 (`#2614`): attendance percentages for half days, rank within a grade on result cards, year-end promotion, fee reminders and billing, certificates, staff leave across schools, scheduling validation and student record reads. New features behind switches, off by default.
- **Deploy:** deploy runner build 179, from diff build 178; `tenant-template-stack-basic` (12 changed) and `analytics-stack` (2 changed), nothing added or removed. One IAM change: three more attributes writable on the public certificate check. All diff gates passed.
- **Gate:** health ok, smoke 7/7, verdict GREEN. In the hour checked afterwards: 0 function errors, 0 server errors, 0 alarms.
- **Rollback point:** `240190e`. Not used.
- **Follow-up:** issue one certificate and one ID card in the internal test school.

### 2026-12-24 — Read access on student and usage routes (`5fe1b49`) — Live, GREEN

- **Scope:** `#2610`: tighter read access on student and usage routes.
- **Deploy:** deploy runner build 177, from diff build 176; `tenant-template-stack-basic` (3 changed) and `analytics-stack` (1 changed). All diff gates passed.
- **Gate:** health ok, smoke 7/7, verdict GREEN.
- **Rollback point:** `4491d22`. Not used.

### 2026-12-24 — Backend release 2 (`4491d22`) — Live, GREEN

- **Scope:** backend release 2 (`#2563`): fixes and new features behind switches, off by default. Some role permissions added. `@aibrains/shared-types` 0.129.0.
- **Deploy:** deploy runner; `analytics-stack` (5 changed), then `shared-infra-stack` (1 added, 2 changed, 1 removed) and `tenant-template-stack-basic` (10 changed). All diff gates passed.
- **Gate:** health ok, smoke 7/7, verdict GREEN. In the hour checked afterwards: 0 function errors, 0 server errors, 0 alarms.
- **Rollback point:** `001dc53`. Not used.

### 2026-12-24 — Backend release 1 (`001dc53`) — Live; runner verdict RED, explained, checked by hand

- **Scope:** backend release 1 (`#2536`, `#2550`): access, privacy and money fixes for every school; new features behind switches, off by default. `@aibrains/shared-types` 0.128.0.
- **Deploy:** deploy runner build 161, from diff build 160; `shared-infra-stack` (no changes), then `tenant-template-stack-basic` (function code and one read grant; nothing added or removed).
- **Gate:** the health step after the tenant stack failed, so the runner's smoke test did **not** run. Cause: the service functions error alarm, raised by an existing profile photo read error that predates this release. It returns to OK by itself. 0 function errors.
- **Checked by hand:** six read-only pages in the internal test school as its admin, every request 200. No writes and no other roles.
- **Rollback point:** `4865099`. Not used.
- **Follow-up:** the photo read fix ships in the next release (`#2551`). The alarm and the gate are unchanged.

### 2026-12-16 — Release 8b (staged, not deployed)

- **Held** until the pilot school finishes its third-term exams. Merged on `main` and waiting: `#1993`, `#2002`, `#2006`, `#2007`, `#2014`, `#2025`, `#2027`, `#2031`, `#2032`, `#2037`, `#2041`, and the tenant-stack parts of `#2000`, `#2009`, `#2028`, `#2029`.
- **Order:** `shared-infra-stack` first (new import routes from `#2031`; `#2037` removes one unused role and updates the authorizer in place), then `tenant-template-stack-basic` (carries an IAM grant, so the owner approves the run).
- `#2040` (plan-clock outbox) is control-plane code and goes with the next `controlplane-stack` deploy.

### 2026-12-16 — Release 8c: plan clock, sign-up service (off), AdminWeb build fix — Green

- **Scope:** `#2029` plan clock (new function, daily schedule, IAM) and its analytics alarm term; `#2015`, `#2028`, `#2033`, `#2035` sign-up service code, inert while the sign-up flag is off; `#2022` AdminWeb production build; `#2016` runner build ids and `dlq-history` inspect.
- **Deploys:** deploy runner; `controlplane-stack` (diff at `793d908` matched the expected list, deployed with `--exclusively` so the `#2031` routes stay in 8b); `analytics-stack` after it.
- **Checks:** runner inspect builds 146–148: tables active, 0 function errors, 0 alarms; plan-clock schedule enabled; AdminWeb pipeline green for the first time since September; `controlplane-stack` shows no sign-up resources with the flag unset.

### 2026-12-16 — Release 8a: platform table, sign-up provisioner, usage meter — Green

- **Scope:** `#1998` platform table; `#2000`, `#2003`, `#2009` sign-up provisioner, usage meter and their dead-letter queues (folded into the existing control-plane alarm); `#2019` machine client secret read from Cognito, no stored copy; `#1854` tenant seeder BASIC-only; `#2021` `deploy.sh` on macOS bash 3.2; `#2008`, `#2011` runner approvals and CI reporter.
- **Deploys:** deploy runner; `analytics-stack` (`--exclusively`); `controlplane-stack` at `e915694`. Additions only, no replacements.
- **Checks:** platform table active and empty; 0 alarms in ALARM; 0 errors across 19 functions and 0 API 5xx in the following hour. The AdminWeb pipeline failed at Build as expected without `#2022` (fixed in 8c); the live admin site was not replaced.

### 2026-12-16 — Release 7, runner diff 132 / deploy 133 (`865e051`): time zone, isolation gates, instalment plans — Green

- **Scope:** `#1986`, `#2001` school time zone and school-day dates (`#1966`, `#1967`); `#1988`, `#1989`, `#1990` calendar shift profile and exam day off; `#1994` tenant isolation gates; `#1992`, `#1999` instalment plans (3 new routes) and reminders; `#1997` tenant status can no longer change through `PATCH /tenants/:tenantId`.
- **Deploys:** `tenant-template-stack-basic` (+0 ~10 −0) and `shared-infra-stack` (new API deployment for the 3 routes).
- **Checks:** runner verdict green, health ok, smoke 7/7; function errors checked after the deploy (inspect 137).

### 2026-12-16 — Release 6, runner diff 130 / deploy 131 (`bf8c71f`): exam grading policy, daily collections — Green

- **Scope:** `#1929` optional `gradingPolicyId` on an exam, used by result generation; `#1930` shared-types 0.121.0; `#1931` runner names why a publish build fails.
- **Deploys:** `tenant-template-stack-basic`, function code only.
- **Checks:** runner verdict green, health ok, smoke 7/7.

### 2026-12-13 — Runner deploy build 47 (`1fb2e8a7`): `#1712` release of the 2026-12-13 validation-run fixes — Green

- **Scope** (`#1712` combines `#1691`, `#1696`, `#1700`–`#1711`):
  - `#1665`: a roll-call save refuses a student not on the classroom's roster that day (`409 ATTENDANCE_STUDENT_NOT_ON_ROSTER`).
  - `#1668`: a roll call takes its academic year from its classroom.
  - Roll calls refuse future, out-of-year and off-week dates.
  - The day profile falls back to the school week on a date with no calendar row.
  - Event, monthly-test and short-day blocks keep the school day.
  - The attendance trend counts the year's enrolled students.
  - Roster dates must be real dates.
  - A 4xx answer no longer counts against the circuit breaker.
  - Room clashes are also checked for `roomId`.
  - Deleted classrooms leave the classroom list and its count.
  - Not deployed: the `#1653` read-only baseline script, the `#1691` seed script, and the `#1634` stray `.orig` removal.
- **Pre-deploy gates** (local, on the merged tree; CI is billing-blocked):
  - identity, academics and finance builds;
  - 9,635 service tests, with 1 failure that is pre-existing on `main` (`academic-flags.spec`);
  - `typecheck:cdk`, lint (0 errors), `lint:routes`, `openapi:check`, `lint:authz`, `test:abac`, `test:scripts`, `typecheck:qa-scripts` and the archetype lint.
- **Diff build 46** (`tenant-template-stack-basic`, `ref main`): every gate passed. +0 ~8 -0: function code only.
- **Deploy build 47:** `SUCCEEDED`. Health ok; runner smoke 7/7.
- **Flag:** `acadSectionRules` set to `enforce` for all tenants before this deploy (teacher, room and staff clashes are refused).

### 2026-12-13 — Runner deploy build 45 (`542ff0e0`): `#1695` school hours during an open year, `#1697`/`#1698`/`#1699` attendance read integrity, `#1672` shared-types 0.115.0 pins — Green

- **Scope:**
  - `#1695` (`#1694`): a school's start and end times can change while an academic year is open. A narrowing that would leave a live school-wide bell outside is refused (`409 SCHOOL_HOURS_EXCLUDE_BELL`), and start must be before end (`400 SCHOOL_HOURS_INVALID`).
  - `#1697` (`#1665`): the daily attendance summary, the trend and a section's roll for a date read every page. Before, they stopped at 1,000 rows (summary and trend) or 100 marks (the roll).
  - `#1698` (`#1664`): one section rule for the sections summary, overview, backlog and monthly missing registers: a course, a live `isActive` (the legacy string `'true'` included), and an open classroom. The monthly report keeps a closed classroom through its last day.
  - `#1699` (`#1664`, `#1665`): `GET /academics/sections/:id/students` reads every page and takes an optional `?date=` for that day's roster.
  - `#1672`: consumers pin `@aibrains/shared-types` `^0.115.0`, which is already on npm.
- **Pre-deploy gates** (local, on the merged tree; CI is billing-blocked):
  - identity, academics and finance builds;
  - 8,869 service tests, 2,734 shared-types tests, 584 script tests and 525 ABAC tests;
  - `typecheck:cdk`, lint (0 errors), `lint:routes`, `openapi:check`, `lint:authz` and the archetype lint.
- **Diff build 44** (`tenant-template-stack-basic`, `ref main`): every gate passed. +0 ~10 -0: function code only, no DynamoDB or IAM lines. Diff build 43 (`181dd3e2`, `#1695` and `#1672` only) also passed and was superseded without a run.
- **Deploy build 45:** `SUCCEEDED`. Health ok before and after; runner smoke 7/7.
- **Live with no flag:** all of the above. Counts on Home, the backlog and the monthly report drop courseless and closed classrooms, and attendance totals rise on schools over 1,000 rows.
- **Not yet validated:** a dev-tenant check of the hours change with an open year, and of a roll over 100 students.
- **Follow-ups:**
  - frontend `edforge-saas-frontend#1020` passes `?date=` from the roll call;
  - the rest of `#1664`/`#1665` (write eligibility, Save blocking on incomplete reads);
  - the read-only attendance baseline `#1653`.

### 2026-12-11 — Runner deploy build 40 (`db4f781a`): `#1638` scheduling and calendar (`#1639`–`#1647` via `#1648`) — Green (dev-tenant suite pending)

- **Scope (`#1648`, one deploy branch merging `#1639`–`#1647` in order):** bell blocks map to class periods by id, then name, then time, never number (B1), with a dry-run-first repair script whose `--apply` needs an internal-dev tagged tenant; the holiday seed resolves an archetype's single seed without a region (B2); grade shifts are bell sets with their own hours and `gradeLevels`, and own hours apply only to bells with grades (B3/B5); the period-length uniformity rule is dropped (B4); a bell can be set or cleared on a date range of up to 100 days (B6); a paged whole-school timetable with teacher load (B7); Ed-Fi mappers for bell schedule, ClassPeriod, Section ↔ ClassPeriod, AcademicWeek and Session, not called yet (B9); the pilot calendar seed script aligned with the API (B10). No route, IAM, environment variable or DynamoDB change; new optional attributes only (`gradeLevels` on bells, `classPeriodId` on stored blocks, `bellScheduleName` on dates set by range). `shared-types` changes are service-only; no npm publish.
  - Review: one blocker (preset bells treated as shifts) and three conditions, all fixed before the merge. Pre-deploy gates on the merged tree passed: identity and academics builds, 1746 targeted service tests, 2734 shared-types tests, 532 script tests, the suite type-check, lint (0 errors), `typecheck:cdk`, `lint:routes`, `openapi:check` and the archetype lint.
  - Diff build 39 (`tenant-template-stack-basic`, `ref main`): every gate passed. +0 ~10 -0: function code only, no DynamoDB or IAM lines.
  - Deploy build 40: `SUCCEEDED`. Health ok before and after; runner smoke 7/7.
- **Live with no flag:** B1's read-time mapping on every tenant, the B4 rule removal, grade bells, the B6 range write and the B7 read.
- **Not yet validated:** `npm run smoke:scheduling-calendar` has never run against the internal dev tenant; it needs role tokens. A read-only check of the pilot's timetables under the new B1 mapping is also still to do.
- **Rollback note:** deactivate any graded bells before rolling back; older code ignores `gradeLevels`, so a graded bell would act school-wide.
- **Follow-ups:** the B1 repair (dry run, then `--apply`) on the dev tenant's test school only, never the pilot; frontend bell-on-dates control, whole-school timetable view, and hours and grade pickers on the bell form, then a `shared-types` publish when they need the new types; B8 per-period attendance has three design points to settle first (see `#1638`); a fresh checkout must build `packages/pdf-renderer` before `nest build`.

### 2026-12-10 — Runner deploy build 38 (`afc006a1`): `#1636` staff login email change + undeliverable-email guard — Green

- **Scope (`#1636`):** a TenantAdmin can move a staff login that has never been used to a new email (`PATCH /staff/{staffId}/account` with `action: "change_email"` and a required `Idempotency-Key`). The login is reissued under a new Cognito user, and the identity rows move to the new user id in one transaction. Logins and invites to placeholder or reserved-domain addresses are refused (`EMAIL_NOT_DELIVERABLE`). Identity service only; no IAM, DynamoDB or Cognito schema change. `shared-types` 0.114.3 adds the request/response schemas and is **not yet published** to npm.
  - Diff build 37 (`tenant-template-stack-basic,shared-infra-stack`, `ref main`): every gate passed. `tenant-template-stack-basic` +0 ~10 -0 (function code only), `shared-infra-stack` +1 ~2 -1 (API-B spec: `PATCH` on an existing path, no new resource; the usual Deployment/Stage swap).
  - Deploy build 38: `SUCCEEDED`. Health ok before and after each stack; runner smoke 7/7.
- **Feature validation (internal test tenant, TenantAdmin token):** 37/37 checks passed — the placeholder guard, change, idempotent replay, refusals, regression reads, `POST /users` idempotency and the CORS preflight — plus a manual first sign-in through the moved login, after which a further change was refused (`signed_in`). Test accounts were archived and their logins disabled.
- **Pilot tenant (read-only inspection):** one staff login sits on a placeholder address and qualifies for the change; other placeholder staff records have no login and only need their contact email corrected before a login is given. No writes were made.
- **Follow-ups:** publish `shared-types` 0.114.3 before the frontend change-email dialog; `scripts/deploy.sh` fails on macOS bash 3.2 when no extra CDK args are passed (empty array under `set -u`); `controlplane-stack` drift (deployed tenant seeder older than source) is pre-existing and was not deployed.

### 2026-12-08 — Runner deploy builds 34 (`3f08c854`) and 36 (`90884d14`): `#1626` Ed-Fi Contacts, `#1629`/`#1630`/`#1631` R4B Waves 1–3 — Green

- **Build 34 scope (`#1626`, closes `#1625`):** Ed-Fi Contact and StudentContactAssociation rows in the academics table, dual-written from every guardian write; `GET` contacts list and detail on existing paths; family `payerContactId` and `guardians[]`. No new GSI and no IAM change. `shared-types` 0.113.0 was published to npm by the owner.
  - Diff build 33 (`all-basic-ordered`, `ref main`): every gate passed. `shared-infra-stack` +1 ~2 -1, `tenant-template-stack-basic` +0 ~10 -0.
  - Deploy build 34: `SUCCEEDED`, about 7 minutes. Receipt `health=ok;smoke=7/7;verdict=GREEN`.
  - The contacts backfill (`scripts/operations/academics-edfi-contacts-backfill.ts`) has **not** been run yet. Un-backfilled guardians read as `source: 'projection'`.
- **Build 36 scope (`#1628` R4B, Waves 1–3):** Today reads (sections taught, classwork summary, absent with guardian contact, attendance backlog, finance late accounts), profile and address fields, user and staff photos, cacheable school logos, school archive and setup-school purge, the school calendar layers and a read-only ICS feed, and scheduling (dated bells, cover, time-range clashes, the day's timetable). `shared-types` 0.114.2 was published to npm by the owner.
  - Diff build 35 (`all-basic-ordered`, ref pinned to the commit, `--allow-iam-changes` after reading the IAM source change): every gate passed.
  - `shared-infra-stack` +1 ~2 -1: the API-B spec (five paths added, four out-of-V1 `/messages` paths removed, `image/*` binary media type), the usual Deployment/Stage swap, and a stage method throttle of 5/s, burst 10 on the unauthenticated `GET /calendar-feeds/{token}`.
  - `tenant-template-stack-basic` +0 ~12 -0. The only IAM additions are four statements, all held to the session's tenant: identity ABAC `dynamodb:Query`/`BatchWriteItem`/`DeleteItem` on the academics and finance tables (`dynamodb:LeadingKeys`), identity ABAC `s3:ListBucket` and `s3:DeleteObject` on three tenant-tagged PDF-assets prefixes, and academics ABAC `dynamodb:GetItem`/`Query` on the finance table (`dynamodb:LeadingKeys`). Table-name environment variables were added on the identity and academics functions. Otherwise code-only function updates plus the commit stamp.
  - No DynamoDB, Cognito or other stateful change; no function replacement; no export at risk.
  - Deploy build 36 (`DIFF_BUILD_ID` = build 35): `SUCCEEDED`, about 8 minutes. Receipt `health=ok;smoke=7/7;verdict=GREEN`.
- **Validation:** the read-only post-deploy smoke (7 GETs) passed on both builds. Unauthenticated route probes after build 36: a malformed feed token returned `404` from the service (the public route is live), a school logo without a token returned `401` (the route sits behind the authorizer), and a removed `/messages` path returned API Gateway's `403`.
- **Not covered yet:** the signed-in end-to-end pass on the internal test tenant (photos, logos, feed create/rotate/revoke, archive and purge, the timetable, the contacts reads). It is the next step.
- **Follow-ups:** `@aibrains/pdf-renderer@0.14.0` is not on npm (the workspace link is used, so the deploy was unaffected); a 1.18 MB merge artifact `server/lib/tenant-api-prod.json.orig` is on `main`; the 13 leftover `setup` schools on the internal test tenant await the purge dry run; the contacts backfill.

### 2026-12-06 — Runner deploy build 28 (`fe73f0d8`): `#1616` ECS/Docker trim, `#1617` dead API keys removal, `#1618` students list enrichment + exam `?schoolId=` contract — Green

- **Scope:**
  - `#1616` prunes dead ECS/Docker/SBT-workshop scaffolding. It produced no resource change.
  - `#1617` (Wave 2A) removes the three tier API keys, their usage plans and usage-plan keys, the six SSM parameters that held the key ids and values, the RestApi `ApiKeySourceType`, the authorizer's `*_TIER_API_KEY` environment variables, and its `apigateway:GET` statement and key lookup. No method in the API spec requires an API key: every operation uses only the tenant authorizer.
  - `#1618` (`#1615` A1) adds opt-in `include=sections,attendanceRate` on `GET /academics/students`, with a 366-day rate window cap and 60 s school-wide caches. A3 makes `?schoolId=` required on the exam scores routes.
  - `shared-types` 0.111.0 was published to npm separately by the owner.
- **Diff review:**
  - Runner build 26 (`MODE=diff`, `all-basic-ordered`) stopped at the IAM gate on the authorizer role's `apigateway:GET` removal, as expected. Nothing was deployed.
  - Runner build 27 (`--allow-iam-changes`) passed every gate, with the same 31 changed resources as build 26. `shared-infra-stack` was +1 ~4 -16: only the deletions above, the authorizer code and environment update, the RestApi `ApiKeySourceType` removal, and the usual API Deployment swap with its Stage. `tenant-template-stack-basic` was +0 ~10 -0: code-only function updates plus the commit stamp.
  - No DynamoDB, Cognito or other stateful change. No export at risk.
- **Deploy (runner build 28, `MODE=deploy`, `DIFF_BUILD_ID` = build 27):** the diff-first gate passed. Health checks passed before the deploy and after each stack. `SUCCEEDED`, about 7.5 minutes.
- **Validation (internal test tenant, TenantAdmin, never the pilot; read-only GETs on two schools):** every check passed.
  - Authenticated GETs on identity, academics and finance returned `200` with a freshly issued token.
  - Students list without `include`: unchanged item keys, with no `sections` or `attendanceRate`.
  - With `include=sections,attendanceRate&academicYearId=`: `attendanceRate { studentId, presentDays, recordedDays, rate }` on every item (`rate` is `null` when nothing was recorded), and `sections[]` on every item (`[]` when unassigned). Page 2 via `cursor` returned 50 new items with no overlap and the same fields.
  - A 367-day window returned `400 INVALID_DATE_RANGE`.
  - Exam scores without `schoolId` returned `400` naming `?schoolId=`. Exam courses with `schoolId` returned `200`.
- **Alarms:** none in ALARM and no state changes after the deploy. Over the smoke window the authorizer had 0 errors and 0 error log lines, and API Gateway had 0 5xx. The only 3 4xx were the three intended `400` probes, so there were no `401`/`403`s.
- **Not covered live:** the `REFRESH_TOKEN_AUTH` round trip (Cognito was not changed), a non-TenantAdmin caller on the exam routes, and the `termId` rate window.
- **Follow-ups:** `scripts/cleanup/cleanup.sh` still names the deleted SSM parameters, which is harmless but stale. Exam courses `GET` leaves `schoolId` optional for TenantAdmin by design.

### 2026-12-05 — Runner deploy build 25 (`e92e8172`): `#1613` phone backend Tier 1+2 — Green

- **Scope:** Ships `#1613`, optional response fields for the phone experience (frontend #756): attendance overview `effectiveMode`, policy-driven `expected`, `sections[].presentCount`, `byGradeLevel[].recordedCount`; staff summary `byAccessStatusScope: 'on_staff'`, with staff who have left excluded from `byAccessStatus`; finance dashboard `overdueAccounts { over30, asOf }`, `agingReport[].accountCount`, `agingDueNext7Days`, `paymentsByGatewayAmount`, `recentPayments[].gradeLevel`; student-account items `overdueAmount` and `openInvoiceCount`; exam list items `papersTotal` and `publishedAt`. `shared-types` 0.110.0 was published to npm separately by the owner. App code only: no routes, IAM or tables.
- **Diff review (runner build 24, `MODE=diff`, `all-basic-ordered`):** every gate passed, with `ALLOW_IAM_CHANGES=false` and `ALLOW_DDB_CHANGES=false`. `shared-infra-stack` +0 ~0 -0. `tenant-template-stack-basic` +0 ~10 -0: code-only function updates plus the commit stamp, the same shape as build 22.
- **Deploy (runner build 25, `MODE=deploy`, `DIFF_BUILD_ID` = build 24):** the diff-first gate passed. `SUCCEEDED`, about 6 minutes.
- **Validation (internal test tenant, TenantAdmin, never the pilot; read-only GETs on two schools):** 18/18 checks passed on each. `effectiveMode` was `daily_presence` on both, and `expected` matched the policy on every classroom (no register classroom is designated on the test tenant, so every meeting classroom is due). `presentCount` was on every section and `recordedCount` on every grade with marks. In the staff summary, `byAccessStatus` summed to total minus ended staff. Every new dashboard field was present, school-timezone dates were correct (`asOf` and the 7-day window start on the school's today), and an almost empty school returned zeros. `overdueAmount`/`openInvoiceCount` were on every account item and `papersTotal` on every exam.
- **Alarms:** `edforge-service-functions-errors-basic` fired once, from five API `500`s the smoke harness itself caused by calling the overview without `date` (see follow-ups), and went back to OK on the next evaluation. No other alarm changed state.
- **Not covered live:** `expected: false` on subject classrooms (needs a designated register classroom) and `publishedAt` (no exam published since the deploy; unit spec covers it).
- **Follow-ups:** problems that predate `#1613`. The attendance overview returns `500` when `date` is missing or empty (`new Date(date).toISOString()` with no default), and the section query fails on an undefined `:yearId` when `academicYearId` is omitted (`sectionCompletion.unavailable: true`). The frontend always sends both. Not shipped and still open on `#1612`: `papersMarked`, `sectionName` on student accounts, recent payments and payment list items.

### 2026-12-04 — Runner deploy build 23 (`86664ce9`): `#1608` Bulk PR 1, `#1606` V1_DEFERRED prune, `#1607` runner completion commenter — Green

- **Scope:** Ships `#1608` (#752 Bulk PR 1: BS 2082/2083 month lengths, sections summary route, family member ids, previous dues on the finance dashboard, unset SEA as `{ item: null }`, manual Nepal-wallet payments, exam early-close and publish guards, papers marked not taken), `#1606` and `#1607`. `shared-types` 0.109.0 was published to npm separately by the owner.
- **Diff review (runner build 22, `MODE=diff`, `all-basic-ordered`):** every gate passed, with `ALLOW_IAM_CHANGES=false` and `ALLOW_DDB_CHANGES=false`. `shared-infra-stack` +1 ~2 -1: the API-B spec adds only `GET /academics/sections/summary`, plus the usual deployment/stage swap. `tenant-template-stack-basic` +0 ~10 -0: code-only updates to the identity, academics, finance and result-batch functions, plus the commit stamp on the tenant-mapping custom resource. No table, pool, IAM, export or function replacement changes; the `#1606` prune removed no deployed resources.
- **Deploy (runner build 23, `MODE=deploy`, `DIFF_BUILD_ID` = build 22):** the diff-first gate passed. `shared-infra-stack` then `tenant-template-stack-basic` deployed with `--exclusively`; health checks before and after each stack OK. `SUCCEEDED`, about 7 minutes.
- **Deploy-runner stack (`#1607`):** diffed and deployed with `scripts/deploy.sh edforge-deploy-runner` after build 23. Adds the build-completion EventBridge rule and its invoke permission (scoped to that rule) and updates the webhook function code. Nothing replaced or removed.
- **Validation (internal test tenant, TenantAdmin, never the pilot):** BS converter boundaries for Kartik/Mangsir 2083, 18 Mangsir 2083, Chaitra 30 2083 and 1 Baishakh 2084 correct both ways. Sections summary `200` with `studentCount`/`attendance`/`gradebook` (15 sections), `401` without a token. Families `memberStudentIds` populated on all families. Finance dashboard carries `outstanding`, `previousBalanceOutstanding` and `previousBalanceAccounts`. Manual payment rejects `stripe` on `gateway` and accepts the four wallets (validation-only probes, no payment written). Early close without `overrideReason` returned `409 EXAM_CLOSE_BEFORE_END_DATE` on a throwaway exam, which was rolled back to draft and soft-deleted. School, student, section and invoice lists `200`. All alarms OK and API-B `5XXError` 0 through the post-deploy window.
- **Not covered live:** the unset-SEA `{ item: null }` case (the test tenant has an SEA; unit spec covers it), the wrong-role check on the sections summary (no lower-role token), the publish-with-missing-remarks guard and the not-taken papers path.
- **Follow-ups:** the analytics aggregator DLQ held a pre-existing backlog before this deploy; the result-batch alarm's operator-topic actions did not appear in the diff — confirm the operator topic parameter is set for the runner.

### 2026-11-28 — Runner deploy build 13 (`0ee4cf2c`): `#1593` five new `academicSubject` values — Green

- **Scope:** Ships `#1593`: `general_knowledge`, `moral_education`, `computer_science`, `early_literacy` and `our_surroundings` join the `academicSubject` enum, with their subject-area mappings and labels. `shared-types` 0.107.0 was published to npm separately by the owner. Code only: no routes, IAM or tables.
- **Diff review (runner build 12, `MODE=diff`, `tenant-template-stack-basic`):** every gate passed, with `ALLOW_IAM_CHANGES=false` and `ALLOW_DDB_CHANGES=false`.
- **Deploy (runner build 13, `MODE=deploy`, `DIFF_BUILD_ID` = build 12):** the diff-first gate passed (same commit, stack and flags as build 12). `tenant-template-stack-basic` deployed with `--exclusively`. `SUCCEEDED`, about 5 minutes.
- **Validation:** the new values were exercised in production right after the deploy. The internal pilot-school catalog repair (owner-approved, private script) PATCHed 29 courses and created 6 courses using them: 35 writes, all `2xx`. A read-back confirmed 61 active courses, 14/14 grades covered and 0 courses without `academicSubject`.
- **Follow-ups:** the frontend moves to `shared-types` `^0.107.0` in its pre-freeze pack.

### 2026-11-28 — Runner deploy build 11 (`00099d21`): `#1573` Wave 2B academics, `#1574` Wave 2C finance, `#1591` pilot stabilization pack — Green (smoke not recorded)

- **Scope:** Ships `#1574` (Wave 2C finance close-out), `#1591` (pilot stabilization pack) and `#1573` (Wave 2B academics close-out), all merged 2026-11-28. Also in the range, but not service code:
  - `#1572`: CI route-drift method check and QA smoke-script fixes.
  - `#1584`: runner hardening and the deploy-runner webhook bridge (a separate `edforge-deploy-runner` stack, not this deploy).
  - `#1587`: docs.
- **Stack scope:** `tenant-template-stack-basic` only. `#1591` touched `server/lib/shared-infra/api-gateway-lambda.ts`, but only to extract the API name into a constant with the same value; `tenant-api-prod.json`, `tenant-api-lambda.json` and `route-map.json` are unchanged in this range. So `shared-infra-stack` had nothing to deploy.
- **Diff review (runner build 10, `MODE=diff`):** every gate passed, with `ALLOW_IAM_CHANGES=false` and `ALLOW_DDB_CHANGES=false`.
- **Deploy (runner build 11, `MODE=deploy`, `DIFF_BUILD_ID` = build 10):** the diff-first gate passed. `tenant-template-stack-basic` deployed with `--exclusively`. `SUCCEEDED`, about 5 minutes.
- **Validation:**
  - The runner's read-only health check runs before and after each stack in deploy builds; it passed, since the build succeeded.
  - Not recorded: a signed-in smoke test for this deploy.
  - Later the same day, production use on the internal pilot school went through these functions with no errors: academics classroom creation (112), enrollments (2,010 + 33), a classroom close, and identity staff archive and assignment writes.
- **Pre-merge gates:** recorded on the PRs (for example `#1573`: academics unit 197/197 suites, integration 75/75, `nest build`, `typecheck:cdk`, lint, `openapi:check`, `lint:routes`). GitHub Actions was billing-blocked, so CI did not run.
- **Follow-ups:** none specific. The runner follow-ups from build 7 still apply.

Diff-only runner builds with no deploy: 8 (`a2c9f8e2`, all-basic-ordered) and 9 (`54e451fd`).

### 2026-11-28 — First Production Deploy via the AWS CodeBuild Runner (`867e9fbe`): `#1570` — Green

- **Scope:** Ships `#1570` (People: school-wide leave and staff attendance — 3 additive routes plus identity code). First production deploy through the in-account CodeBuild runner (`#1576`; `#1577`, `#1578`, `#1579`, `#1580`, `#1583`), run from a gated diff build and approved by the owner. GitHub Actions was billing-blocked, so `deploy-prod.yml` was not used.
- **Diff review (runner build 6, `MODE=diff`):** every gate passed on both stacks (packages, env manifest, DynamoDB/stateful/IAM, exports), with no `ALLOW_*` overrides.
  - `shared-infra-stack`: the API-B spec adds exactly `#1570`'s 3 paths (`GET /schools/{schoolId}/leave`, `GET /schools/{schoolId}/staff-attendance`, `PUT /schools/{schoolId}/staff-attendance/{date}`); none removed or changed. New API deployment + stage update.
  - `tenant-template-stack-basic`: code-only (`S3Key`) updates on the 10 service functions, zero DynamoDB/IAM/security-group lines. All 10 change because `#1570` adds a `shared-types` schema that every bundle includes (verified: none of the previously deployed bundles contained it). `SharpLayer` gets a new version with the same `sharp@0.33.5` / `@img/sharp-linux-x64@0.33.5` / libvips `1.0.4`; finance functions move to it. `CreateTenantMapping` re-stamps the commit id (fixed physical id, no replacement).
- **Deploy (runner build 7, `MODE=deploy`):** diff-first gate passed (same commit, stacks and flags as build 6); re-diff gates passed; then `shared-infra-stack` and `tenant-template-stack-basic` deployed in order with `--exclusively`. Both stacks `UPDATE_COMPLETE`. The deployed identity bundle hash matches the runner build.
- **Validation:**
  - Read-only health check before the deploy and after each stack: Lambda SQS EventSourceMappings `3/3 Enabled`; CloudWatch metric alarms `9/9 OK` (budget 9/10).
  - Unauthenticated probes: the 3 new routes answer `401` from the authorizer (route deployed); no `PUT` reached the service.
  - Signed-in smoke on the internal test tenant (tenant admin), reads only: `GET /schools/{id}/leave` `200` (0 items in the window), `GET /schools/{id}/staff-attendance` `200` with `enabled: false`, `GET /auth/me` `200`, one academics read `200`, one finance read `200`.
- **Follow-ups:** run each stack's gate diff with `--exclusively`; parse `Custom::*` resources in the gates (allowlist `CreateTenantMapping`); keep the runner's bundles as build artifacts for byte-level diffs; pin `sharp` exactly and give the layer its own lockfile.

### 2026-11-27 — First Zero-Laptop OIDC Production Deploys (`589acfa`): `#833`, `#853`, `#1559` — Green

- **Scope:** First production deploys executed end-to-end via GitHub Actions OIDC (`production-deploy` environment, zero static AWS keys, zero laptop deploy commands). Ships `#833` (`FIN-7.7` authorizer `GetApiKey` IAM policy fix), `#853` (`FIN-7.1` refund self-approval guard), and `#1559` (`W1C-1` hardening and invite repair). Held `#905` out of this deploy pending `FIN-AG.4` completion.
- **Deploys (in order):**
  1. `shared-infra-stack`, `589acfa` — 1 IAM role policy modified in-place (`ApiGateway/AuthorizerFunctionRole` scoped to the 3 tier API key resources), zero creations/deletions/replacements.
  2. `tenant-template-stack-basic`, `589acfa` — in-place code bundle updates across the 10 service Lambda functions (`e7422eb2 -> 589acfa`), zero DynamoDB/SQS/IAM/Cognito/alarm changes.
- **Validation (automated post-deploy read-only monitor check):**
  - Lambda SQS EventSourceMappings: `3/3 Enabled` (`academics-basic-worker`, `event-dlq-processor-prod`, `finance-basic-worker`).
  - CloudWatch metric alarms: `9/10 OK` (0 firing).
  - Operational SQS queues & DLQs: `0` visible / `0` in-flight.

### 2026-11-22 — Academics Core Wave 1: four deploys from `acad/wave-1`, every `acad*` flag off — Green

- **Scope:** Academics Core S0–S10 (tracker #1279) as one wave PR, #1523, deployed in four
  steps from branch `acad/wave-1` and merged only after QA. S9 (messaging) is parked with its
  flags off. Each step had the owner's go.
- **Deploys:**
  1. **The wave**, `250e8d86`: `tenant-template-stack-basic --exclusively` (11:31 UTC, 77 s),
     then `shared-infra-stack` (11:34 UTC, 47 s), so no new route went live before its code.
  2. **The ABAC `ConditionCheckItem` grant**, `da44e792` (the deployed tree plus the grant):
     `tenant-template-stack-basic --exclusively`, 17:00–17:02 UTC, 41 s. The review of #1525
     found the ABAC table statement had no `dynamodb:ConditionCheckItem`, so any transaction
     carrying a `ConditionCheck` item fails with `AccessDenied` (a 500). The policy simulator
     confirmed `implicitDeny` on the identity, academics and finance ABAC roles, and three paths
     already live carried the same gap. The grant shipped alone, before the code that needs it.
  3. **#1524 + #1525** (per-tenant `acad*` flag override; ACAD-QA-1, concurrent student exits),
     `f952bc3e` (tree identical to the gated `3de2d23e`): `tenant-template-stack-basic
     --exclusively`, 17:20–17:22 UTC, 36 s.
  4. **#1526** (ACAD-QA-2, single-holder conflicts), `e7422eb2` (tree identical to the gated
     `1b3cea94`): `tenant-template-stack-basic --exclusively`, 18:16–18:18 UTC, 30 s.
- **Diff shape:**
  1. Tenant stack: a new read-only reconcile function and role (`Query` on the academics
     table, `GetItem` on the identity table, `ListGroups`, `GetMetricData`) with a nightly
     schedule; code for the 8 service functions and the result-batch function; a PDF-assets
     bucket variable on academics and its worker; the academics ABAC role gains S3 read/write
     under the tenant's own prefix only; **zero DynamoDB lines**. Shared-infra: the API
     definition (+80 operations), a new deployment and the stage. `controlplane-stack` had no
     differences; `analytics-stack` was not deployed.
  2. The three ABAC policies gain `ConditionCheckItem` in the same statement, under the same
     `LeadingKeys` condition. Bundles byte-identical to the previous deploy; no function, table
     or route change.
  3. Code of 10 functions only. No IAM, table, route or environment change.
  4. Identity API and identity jobs code only; academics and finance bundles byte-identical.
- **Validation (internal test tenant, every flag off):**
  - After 1: `smoke:academics-core` 14/14 (2 messaging skips); finance billing flow 8/8, edge
    cases 26/26, comprehensive 50 passed / 0 failed / 10 skipped (the known approver skips,
    #826); finance reconcile showed the same 4 pre-existing findings; 0 function errors; new
    routes reach the authorizer (401). Read-only repair and standards-migration dry runs,
    counts only, nothing applied: section counters 0, grade mismatches 43, duplicates 22,
    exam-score rows 95 (30 unresolved), standards migration 0.
  - After 2: the simulator gives `allowed` within the tenant and `implicitDeny` across
    tenants, on all three roles. Tenant isolation unchanged.
  - After 3: gates 538 suites / 8,385 tests, DynamoDB Local 105/105. A2 writes 92 passed /
    0 failed / 17 skipped. A3 exits fixed: one winner and one exit audit row per concurrent
    pair. The per-tenant override round trip on a missing section went 409 → 404 with the test
    tenant's key on → 409 after removal, leaving the flag map with 0 tenant keys. A3 found
    ACAD-QA-2: parallel set-default of a bell schedule returned one 500 (an unmapped
    `TransactionConflict`); the data stayed correct.
  - After 4: ACAD-QA-2 fixed (4 × 2xx each for bell schedule, current year and default
    calendar, one holder each); A3 91 / 1 / 1, the one failure being the accepted Wave 2
    rounding gap.
  - Scripts-only #1529 and #1531 followed with no deploy. The final A1/A2/A3 re-run at
    `8d8731ed` found no service failure outside the known list (#1527, #1528, #1532, the
    rounding gap).
- **Result:** Green. #1523 merged to `main` as `9a16e0f7` at 23:31 UTC. The #1279 comment of
  the same time records that `main` matches production: against the deployed `e7422eb2`, the
  only difference under the server and shared-types source is one new DynamoDB Local spec.
- **Not run:** the core persona smoke (persona passwords gone; re-seed needed),
  `parent-portal-smoke` (no Parent token), the pilot tenant dry runs (no pilot token). The
  first nightly reconcile result: not recorded.
- **Follow-ups:** a backend freeze followed the merge. Queue: #1527 (ending a staff
  assignment returns 500), #1533, #1528, #1530, and #1532, which must be fixed before the S3/S4
  lock flags go `on`. Soak, then `off → warn → on` per sprint. The owner publishes shared-types
  0.106.0 and pdf-renderer 0.13.0. The `analytics-stack` deploy (#1297) is still owed. The
  test tenant's repairs are not applied.

### 2026-11-21 — Finance counter discount while taking a payment (#1520) — Green

- **Scope:** #1484 (B11). A Principal or TenantAdmin can discount fee lines while recording
  a payment; anyone else gets 403 `APPROVER_REQUIRED`. New ledger type `discount`; receipts and
  the receipt PDF list the discount. An independent review found no P0 or P1; its P2/P3 fixes
  are in `6cb9317f`. Deployed from the PR branch before merge, with the owner's go, switched on
  in the same deploy.
- **Stack:** `tenant-template-stack-basic` via `scripts/deploy.sh`, 21:55 UTC.
- **Commit:** `6cb9317f` (PR head), merged as `e8ee5bd4` at 22:04 UTC on the same tree.
- **Diff shape:** code for 8 functions, `FINANCE_COUNTER_DISCOUNTS_ENABLED=true` on the three
  finance functions, the commit stamp; **zero DynamoDB lines**; no route change.
- **Gates:** unit 3,725/3,725, integration 236/236, `server/lib` 822/822, scripts 495/495,
  lint 0 errors; routes, OpenAPI, authz, deploy-evidence and CDK typecheck pass.
- **Validation (internal test tenant):** the new `finance-counter-discount` smoke 11/11: the
  invoice total falls by `reduction`; the money applies after the discount; the receipt lists
  it; the same key replays, and the same key with another discount gives 409
  `IDEMPOTENCY_KEY_REUSED`; a void restores the total, the amount due and the line; a refund
  returns money only. Regression 8/8, 26/26, 50 / 0 / 10 skipped (#826). Finance reconcile
  found no `COUNTER_DISCOUNT_LINES` row; its 4 findings predate the change. No startup errors.
- **Result:** Green; `main` equals production after the merge.
- **Follow-ups:** shared-types 0.105.1 (published 2026-11-21, per the deployer reply on
  #1279). Frontend #585 integration. Accountant counter discounts remain a product decision;
  a discount report is deferred to #1479.

### 2026-11-21 — Recovery from the 2026-10-06 AWS account suspension (operational, no code deploy) — Green, with a known data gap

- **Scope:** two silent effects of a brief account suspension on 2026-10-06, diagnosed in
  #1498 and #1497 (both filed 2026-11-21). No CloudFormation stack was deployed. Both repairs
  ran under temporary, narrowly scoped IAM grants.
- **Async jobs (#1498):** AWS had disabled every SQS event-source mapping (finance jobs,
  academics jobs, event dead-letter). The templates still said `Enabled`, so this was drift
  and no alarm fired; bulk generates over 25 students and bulk PDF exports stayed `queued`.
  - The 8 orphaned `queued` jobs (5 on the internal test tenant, 3 invoice-PDF exports on the
    pilot tenant) were marked `failed` with a "resubmit" message, each write conditional on
    `status = queued`.
  - The three mappings were re-enabled under a mapping-scoped grant and all read `Enabled`.
    The one leftover finance message pointed at an already-failed job; the worker dropped it
    and no invoices were created.
  - **Verified:** a 41-student bulk generate on the internal test tenant returned 202
    `queued`, ran from the queue and `succeeded` 41/41 in about 1.5 s; the first job poll
    read `succeeded`; the finance jobs queue returned to 0.
- **Analytics (#1497):** with the AWS-managed DynamoDB key inaccessible, DynamoDB archived the
  three analytics tables on 2026-10-13. The aggregator had dead-lettered every event since
  (about 1,500 a day) and the analytics errors alarm had fired for about a month (#543). The
  identity, academics, finance and control-plane tables were not affected.
  - Each table was deleted and restored under the same name from its 2026-10-13 archival
    backup, then TTL, point-in-time recovery and deletion settings were re-applied to match
    `analytics-stack.ts`. All three are `ACTIVE`, item counts match the backups (4, 3,282 and
    1,782) and the GSI is active.
  - Aggregator dead-letter sends fell from 47 per 5 minutes to 0 from 18:55 UTC.
  - **Replay:** 19,059 unique dead-lettered events (2026-11-07 onward, from exports kept
    outside the repo) were replayed by invoking the aggregator directly, 8 at a time, not
    through the event bus, which would re-fire every subscriber. 19,059/19,059 invoked, 0
    function errors, about 11 minutes, 0 back to the dead-letter queue; a 200-event sample was
    all present in landing.
- **Not recoverable:** events from 2026-10-06 to about 2026-11-06 expired from the 14-day
  dead-letter queue before the export.
- **Found:** the rollup emits `TenantDormant` with a non-UUID `eventId`; the aggregator
  rejects it, so the analytics errors alarm keeps firing.
- **Follow-ups (#1522, sections A and B):** a sweep that fails jobs `queued` over 60 minutes;
  oldest-message-age alarms on the job queues; a nightly check of event-source mappings and
  table status; an explicit `enabled: true` in CDK; the "after an account suspension"
  runbook; the `TenantDormant` id fix; the old messages on the academics (2) and finance (1)
  job dead-letter queues; whether the lost window can be rebuilt from the service tables.
  `cdk diff analytics-stack` (no table change expected): not recorded. Removal of the
  temporary grants: not recorded. Operators resubmit any job showing the suspension message.
  Both issues closed on 2026-11-25 as superseded by #1522.

### 2026-11-16 — Fee structure updates count only changed values (#909) — Deploy not recorded

- **Scope:** fee structure update, get and version history in the finance service. Only
  changed values count; a price change keeps every other changed field in the new version;
  409 `FEE_STRUCTURE_NOT_CURRENT` instead of a 500; reactivation guards; no edit can make an
  active fee a copy of another (409 `FEE_STRUCTURE_DUPLICATE`); the version-chain read pages
  through every result; deleted fees are hidden. Groundwork for the frontend sending fee edits
  as `PATCH` instead of the unrouted `PUT` (FE #598, merged 2026-11-21).
- **Stack:** `tenant-template-stack-basic`, finance function asset only, per the PR. No
  route, IAM, API-B or shared-types change.
- **Commit:** merged as `3a714926` on 2026-11-16. Deployed commit, time, diff shape and
  validation: not recorded. Every Platform Core sprint tip contains `3a714926`, so the code
  was live with the Platform Core S0 tenant-stack deploy at the latest.
- **Gates (pre-merge, from the PR):** 24 update cases, finance jest 181 suites / 3,336 tests,
  `nest build finance`, lint 0 errors, country-branch clean. The integration test was not run
  locally.
- **Result:** not recorded.
- **Follow-ups:** the PR's checks on the test tenant (a whole-form rename keeps the id; amount
  plus frequency creates a version carrying both; reactivating a replaced version returns 409;
  an edit into a copy of another fee returns 409): not recorded as run.

### 2026-11-15 to 2026-11-16 — Family financial agreements (FIN-AG, #898–#908) — Green where recorded

- **Scope:** the agreements spike #893.
  - #898 Wave 1: agreement date rules, the agreements report, an integration suite.
  - #901 Wave 2: agreement billing correctness, TenantAdmin activation, a tax guard;
    `overrideReason` required on every override.
  - #902 Wave 3: the student agreement summary (new route
    `GET /finance/students/:studentId/agreements/summary`), list counts, detail with students,
    invoices and audit.
  - #903 loose ends: preview reason, legacy lock, paid/outstanding, chain filter, edit audit.
  - #906: agreement detail carries per-student figures, invoice dues and actor names
    (optional fields only).
  - #907: agreement list rows carry student names and figures.
  - #908: the summary route's access-matrix row and API-B integration counts (gates only; no
    runtime change).
  - Frontend halves: FE #501–#504 (2026-11-15) and FE #506 (2026-11-16).
- **Stacks:** `tenant-template-stack-basic` for all; #902's route also needs
  `shared-infra-stack`, handler first.
- **Deploys:**
  - #898, #901, #902, #903 (merged 2026-11-15, 17:49–20:40 UTC): not recorded. The release
    bump #904 (20:50 UTC) states that production already bundled this source. The
    `shared-infra-stack` deploy for the summary route: not recorded; the route is in the
    Platform Core S4 tip, so it was live with that sprint's `shared-infra-stack` deploy at the
    latest.
  - #906 (merged 2026-11-16, 17:24 UTC): no record on the PR. The description of FE #506
    (opened the same day) calls it deployed to production. Commit, time, diff shape and
    validation: not recorded.
  - #907: deployed from `75c2553a`, which contains every PR above, before its merge at
    19:04 UTC on 2026-11-16 (merged as `246c35a8`).
- **Diff shape (#907):** finance functions only.
- **Validation (#907, internal test tenant):** billing flow 8/8, edge cases 26/26,
  comprehensive 50 / 0 / 10 skipped (#826). The agreement list answered 200 in under 1 s;
  every row carries student names; figures appear only on agreements with priced invoices.
  Gates: jest 5,881/5,881, finance integration 225/225, lint 0 errors, routes, OpenAPI and
  CDK typecheck clean. `lint:authz` and one API-B spec were already failing on `main` and were
  fixed by #908.
- **Result:** Green for #907. The earlier deploys' results: not recorded.
- **Packages:** shared-types 0.97.0 and pdf-renderer 0.12.3 (#904) carry these types; both
  were published on 2026-11-15 (FE #505 consumes the published 0.97.0; the #1279 deployer
  reply lists pdf-renderer 0.12.3).
- **Follow-ups:** the agreements runbook PR #895, the FIN-AG.4 pilot tenant repair, and #905.

### 2026-11-14 to 2026-11-15 — Finance readiness Sprint 11: search, payment targets, receipts, statement PDF (#882, #890, #892, #899) — Green (Phase 3 deploy not recorded)

- **Scope (epic #877):**
  - Phase 0 (#882): student search and scoped lists resume after the last row returned;
    staff and users search; the receipt PDF `labelLanguages` guard.
  - Phase 1 (#890): server-resolved payment targets. Each payment carries `targets` and
    `studentName`, and previous-balance payments name their student.
  - Phase 2 (#892): server-side search and full pages on payments, invoices, student
    accounts, staff and users; receipts for voided and refunded payments.
  - Phase 3 (#899): a paginated statement PDF and a 422 `STATEMENT_TOO_LONG` cap over 1,000
    lines, the fix for the Sprint 8 statement timeout.
- **Stack:** `tenant-template-stack-basic` only, each with `scripts/deploy.sh … --exclusively`.
  No `shared-infra-stack` change.
- **Deploys:**
  - Phase 0: `5104dc26`, 23:55 UTC on 2026-11-14, after FE #487 went live at 23:51.
  - Phase 1: `9672c6e2`, 02:05 UTC on 2026-11-15; FE #492 was already live.
  - Phase 2: `df2d4382`, 12:33 UTC on 2026-11-15; the live frontend is compatible.
  - Phase 3: not recorded. Merged as `b59bfe5d` at 17:49 UTC; #904 (20:50 UTC) states that
    production already bundled it.
- **Diff shape (Phases 0–2):** code for the identity API, academics API and worker, and the
  finance API, scheduled and worker functions (Phase 2 also the reconciliation function), plus
  the source-version stamp. No IAM, schedule, alarm, table, environment, GSI or route change.
- **Validation (internal test tenant, GET only):**
  - Phase 0: a student search paged to the end returns 40 of 40 matches (38 of 40 before), no
    duplicates; a malformed cursor 400; staff search narrows (11 → 3); the users list returns
    full pages; a users search by a capitalised first name now finds the user; the receipt PDF
    200. Integration 191 passed (two environment-dependent suites also fail on `main`). 0
    Lambda errors.
  - Phase 1: `targets` and `studentName` on 312/312 payments; previous-balance payments name
    their student 10/10 (0/10 before); the CSV export fills the student on those rows. Jest
    332 suites / 5,836; regression 50 / 0 / 10, 26/26, 8/8.
  - Phase 2: a late-alphabet surname is found on page 1; `status=refunded` returns 8/8 in one
    page; invoice search returns full pages; a tampered cursor 400; voided and refunded
    receipts render as JSON and PDF. `finance-search` integration 17/17. Regression unchanged;
    0 Lambda errors.
  - Phase 3: not recorded. Pre-merge, per the PR: statement specs 248, finance unit 3,270,
    pdf-renderer 262/262, lint 0 errors.
- **Result:** Green for Phases 0–2. Phase 3: not recorded.
- **Follow-ups:** the owner-run backfills, grade snapshot and receipt-number keys (until the
  latter runs, `RCP…` search misses older payments): not recorded as run. Devanagari name
  search is unverified (no such names on the test tenant). The package bumps #891 and #896
  (shared-types 0.95.0 and 0.96.0, pdf-renderer 0.12.1 and 0.12.2) changed no runtime code;
  their publish is not recorded.

### 2026-11-14 — Finance readiness Sprint 9: operations (#871, #872, #873) — Green

- **Scope:** Wave A (#871), FIN-9.2, 9.5, 9.6, 9.8. Wave B (#872), FIN-9.3, 9.4, 9.10: a
  reconciliation function and finance error metrics, every new flag unset. Wave C (#873),
  FIN-9.1, 9.7, 9.9, 9.11: remediation and disposition scripts, the ledger-audit builder,
  docs. No Sprint 7 or Sprint 10 commits in any tree.
- **Stack:** `tenant-template-stack-basic` only, each with `--exclusively`. `shared-infra-stack`
  had no differences.
- **Deploys:** Wave A `b6dfdec0`, 16:30 UTC; Wave B `732b2bfe`, 17:37 UTC; Wave C `ce36677e`,
  18:55 UTC. Each tree contained the previous production head, and
  `FINANCE_CHARGE_ADJUSTMENTS_ENABLED` stayed `true`.
- **Diff shape:**
  - Wave A: a one-for-one schedule rename. `billing-reconciliation` and its invoke role were
    removed and `unbilled-accounts-check` added with the same permission on a new role; finance
    function code.
  - Wave B: a new reconciliation function (1,024 MB, 600 s) and a role with only
    `dynamodb:Query` on the finance table plus basic execution; finance function code; the
    existing finance errors alarm's metric math gains the new function. No schedule, new
    alarm, table, environment or export change.
  - Wave C: code for the finance functions and the reconciliation function only.
- **Validation (internal test tenant):** after each wave, regression 50 / 0 / 10 skipped
  (#826), 26/26, 8/8, 0 Lambda errors on every function, and the finance errors alarm OK.
  Wave A: the renamed schedule is enabled; its first run at 16:45 UTC scanned 1,005 accounts
  and found 613 unbilled, in 4.5 s. Wave B: `FinanceDomainError` appears per code and as a
  total; `FinanceServerError` none; no reconciliation schedule exists. Wave C: 34 audit rows
  written by the new builder read back through the audit route. Gates up to 327 suites /
  5,747, integration 145, `server/lib` 687.
- **Result:** Green.
- **Not run:** a manual reconciliation run. The deploy user cannot invoke the function, and
  IAM was not widened for it.
- **Follow-ups (owner-run):** FIN-9.1 remediation (dry run, review, `--apply`); the FIN-9.7
  dispositions; the first manual reconciliation run on the internal test tenant; then the
  tenant list, and only then the schedule flag; one free alarm slot each for the
  reconciliation and error-rate alarms. Status of these runs: not recorded.

### 2026-11-14 — Finance readiness Sprint 8: statements, dashboard, payments summary (#851, #852, #876, #885) — Green after a fix-forward

- **Scope:** Wave A (#851): statement breakdown fields, wording and dates, `postedDate` on
  issued invoices, dashboard flags. Wave B (#852): the payments summary route
  `GET /finance/schools/{schoolId}/payments/summary`. #876: the fix for that route's invalid
  dates. #885: the shared-types 0.94.0 and pdf-renderer 0.12.0 version bump.
- **Stacks:** Wave A `tenant-template-stack-basic`. Wave B `tenant-template-stack-basic
  --exclusively`, then `shared-infra-stack`, so the handler was live before the route. #876
  `tenant-template-stack-basic --exclusively`. #885 none.
- **Deploys:** Wave A `e4a04322`, 15:00 UTC, with shared-types and pdf-renderer rebuilt first.
  Wave B `01c9b505`, tenant 15:28 and shared-infra 15:29 UTC. #876 `a5231497`, 15:56 UTC, a
  fast-forward of the Wave B branch, which then merged to `main` as `4e618742`.
- **Diff shape:** Wave A six function code assets, no environment, IAM, route or table change.
  Wave B the three finance function assets; shared-infra the API body, a new deployment and
  the stage; no IAM. #876 the three finance function assets only.
- **Validation (internal test tenant):**
  - Wave A: the statement breakdown identity holds exactly on 4 accounts (587, 15, 14 and 4
    lines); a pre-FIN-6.2 opening reduction shows as `creditAdjustments`, not a payment;
    `statementDate` is the school's day; a 15-line statement PDF 200. Regression 50 / 0 / 10,
    26/26, 8/8.
  - Wave B, **defect:** every authorised call returned 500 (`RangeError: Invalid time value`),
    because the 2 known `PAID_AT_INVALID` rows broke the school-day computation. Nothing called
    the route yet (FE #478 unmerged), so the fix went forward with no rollback.
  - #876: no range 200, a range 200, `from > to` 400 `PAYMENTS_SUMMARY_INVALID_PERIOD`. Every
    bucket matches a recomputation from the payments list exactly (263 payments, the same
    `netCollected`). The invalid row falls back to `createdAt` or is skipped with a warning.
    0 Lambda errors.
- **Finding (Wave A, medium):** a 587-line statement PDF on the synthetic smoke student timed
  out at 29 s (504, the one finance Lambda error). Not confirmed as a regression. Sprint 11
  Phase 3 (#899) paginates and caps it.
- **Result:** Green after #876.
- **Package publish (#885):** no runtime change and no deploy; the functions bundle the
  workspace packages. The npm publish of 0.94.0 and 0.12.0: not recorded. Later releases were
  published (pdf-renderer 0.12.3 on 2026-11-15, per the #1279 deployer reply).
- **Follow-ups:** FE #478 unblocked. The negative-closing "Credit" rendering was not run (no
  negative-balance account in the sample).

### 2026-11-14 — Finance readiness Sprint 6: opening balances (#828, #830) — Green (backfill not applied)

- **Scope:** Wave A (#828), FIN-6.1–6.4 and 6.7. Revising an account's previous dues needs a
  confirmation and a note once the account has history; it cannot go below what is settled;
  a downward revision posts as a negative debit, not a credit. Wave B (#830), FIN-6.5: an
  `effectiveDate` backfill script and an `OPENING_EFFECTIVE_DATE_MISSING` reconciliation check.
- **Stacks:** Wave A `tenant-template-stack-basic`, after FE #468 and #469 were live. Wave B
  none.
- **Commit:** Wave A `1a45542a`, reported at 02:25 UTC (deploy time not recorded). Wave B's
  tree `c454981c` was not deployed: its `cdk diff` showed commit stamps only.
- **Diff shape:** Wave A six function code assets (identity and academics only through
  bundled shared-types); no environment or IAM change; `shared-infra-stack` no differences.
- **Validation (internal test tenant):** without confirmation 409
  `OPENING_BALANCE_HAS_HISTORY`; without a note 400 `OPENING_BALANCE_NOTE_REQUIRED`; below the
  settled amount 409 `OPENING_BALANCE_BELOW_SETTLED`; a downward revision leaves `totalPaid`
  unchanged; a later void works; the account was restored. Reconciliation added only
  `OPENING_REVISION_AS_CREDIT=3`, all test revisions made the same day with the old code; this
  deploy's own revision is not flagged. Regression 50 / 0 / 10, 26/26, 8/8; 0 Lambda errors.
  Gates 321 suites / 5,479.
- **Wave B dry run (read-only):** ledger entries needing `effectiveDate`: 45 on the pilot
  tenant, 0 on the third tenant, 20 on the internal test tenant, matching the new check exactly.
- **Result:** Green for Wave A.
- **Follow-ups:** the backfill `--apply` was skipped by the owner's decision (the deploy user
  has no `dynamodb:UpdateItem`) and is tracked in #840. Not run: a first previous balance on a
  fresh account, and the non-approver 403 (#826). The 3 `OPENING_REVISION_AS_CREDIT` rows are
  test artefacts.

### 2026-11-13 — Finance readiness Sprint 5: corrections (#816, #817, #825, #827) — Green

- **Scope:** Wave A (#816): write-off of part-paid invoices, a key required to apply a credit
  note, charge adjustments behind `FINANCE_CHARGE_ADJUSTMENTS_ENABLED` (off), the credits line
  on invoice PDFs. Wave B (#817): the charge adjustment route
  `POST …/invoices/{id}/adjustments`. Switch-on (#825): the flag to `true`, which is global, so
  every tenant including the pilot (the owner was told). Wave C (#827): a reason is required to
  cancel or write off.
- **Deploys:**
  - Wave A `942e9f9e`, `tenant-template-stack-basic`, 23:00 UTC.
  - Wave B `f032d52a`: `shared-infra-stack` at 23:15 UTC, deployed first as a dependency,
    then `tenant-template-stack-basic` at 23:17 UTC. The route was live about 2 minutes before
    its handler; nothing called it, so this was harmless, and later route waves deployed the
    handler first.
  - Switch-on `99064a36`, `tenant-template-stack-basic`, 23:29 UTC.
  - Wave C `f8f0e7a6`, `tenant-template-stack-basic`, 23:42 UTC, after FE #461 was live.
- **Diff shape:** Wave A six function assets plus the new flag (`false`) on the three finance
  functions. Wave B the three finance assets; shared-infra the API body, a deployment and the
  stage. Switch-on only the flag `false → true`, no code. Wave C the three finance assets, no
  environment change. No IAM or table change in any of them.
- **Validation (internal test tenant, TenantAdmin):**
  - Wave A: a part-paid invoice written off; apply without a key 400; with the flag off, apply
    and adjustment return 404 `CHARGE_ADJUSTMENTS_DISABLED` and the invoice is unchanged. A
    stale pdf-renderer build would have shipped PDFs without the credits line; rebuilding it is
    now a standing gate.
  - Switch-on: an adjustment of 120 on 500 leaves 380 due; the replay is unchanged; the same
    key with another amount 409; more than the amount due 400 `ADJUSTMENT_EXCEEDS_AMOUNT_DUE`;
    a credit-note apply and its replay apply once; over the note's balance 400
    `CREDIT_NOTE_BALANCE_EXCEEDED`; audit rows carry reasons. Reconciliation
    `creditNotesApplied=1`, no new class.
  - Wave C: cancel or write-off without a reason 400 `STATUS_CHANGE_REASON_REQUIRED`, with one
    200; `invoice.status_change_without_reason` 0 since the deploy.
  - Regression at the end: 50 / 0 / 10 skipped, 26/26, 8/8 (with the harness fixes #829 and
    #832). 0 Lambda errors and 0 finance 5xx after each step. Gates 321 suites / 5,459 at
    Wave C.
- **Result:** Green.
- **Follow-ups:** the role checks (Accountant or VicePrincipal → 403 `APPROVER_REQUIRED`,
  Principal 2xx) were not run, because no non-admin test users exist (#826). The frontend
  flag stayed unset until FE #467.

### 2026-11-13 — Finance readiness Sprint 4: audit trail (#804, #805) — Green

- **Scope:** Wave A (#804), FIN-4.1–4.7, 4.10, 4.11: an audit row in the same transaction as
  each money action (issue, payment, void, refund, cancel, opening-balance revision) and on
  discount-rule and fee-structure edits; `PATCH` of discount rules and fee structures, which
  had been failing, now works. Wave B (#805), FIN-4.8: `GET /finance/schools/{schoolId}/audit`.
- **Deploys:** Wave A `tenant-template-stack-basic` from `83eb28f1`, 21:35 UTC. Wave B
  `shared-infra-stack` from `010d2d46`, 21:59 UTC.
- **Diff shape:** Wave A six function assets and the finance log-group retention 30 → 2,557
  days; no IAM, table, environment or route change. Wave B the API body, a new deployment and
  the stage; no IAM.
- **Validation (internal test tenant):** one of each action wrote exactly one audit row, with
  actor, role, school role and correlation id, indexed on the school GSI, and no duplicates;
  setting the same opening amount writes nothing. The audit route: no token 401; the school
  feed pages with its cursor; an entity history returns the payment's recorded and refunded
  rows; a bad cursor 400 `INVALID_CURSOR`. Regression 51/51, 26/26, 8/8; 0 Lambda errors;
  `AuthorizerIssuerMismatch` 0. Gates: jest 5,323, integration 107.
- **Result:** Green.
- **Not run:** voids and refunds whose shares span several students (integration specs cover
  them); the Parent, Staff and Teacher 403 on the audit route (no non-admin test users).

### 2026-11-13 — Finance readiness Sprint 3: payment integrity (#786, #787, #791) — Green

- **Scope:** Wave A (#786, deploy CP4, which also carried Sprint 2): FIN-3.4, 3.5 (contract),
  3.6 and 3.9–3.12, including idempotency keyed on a hash of the body and path, so a reused
  key with another payload gets 409 `IDEMPOTENCY_KEY_REUSED`. Wave B (#787, CP6): no future payment
  dates, two-decimal amounts, the school's local day for the opening-balance date and the
  overdue job, the FIN-3.18 reconciliation checks. Wave C (#791, CP7): FIN-3.8, the refund
  `idempotencyKey` is required.
- **Stack:** `tenant-template-stack-basic` only, each time.
- **Deploys:** CP4 `98336a87`, 19:12 UTC. CP6 `62c8e7e6`, 19:51 UTC, after the frontend's CP5
  (FE #455) and CP2 (FE #449) were live. CP7 `7c679b7d`, 20:17 UTC; the owner waived the planned
  7-day wait on `refund.no_idempotency_key` (0 since CP4; the frontend has sent the key since
  CP5).
- **Diff shape:** six function code assets plus stamps each time; identity and academics only
  through bundled shared-types schemas; no IAM, environment, route or DynamoDB change.
- **Pre-checks (CP4; read-only, owner-approved, counts only):** `INVOICE_NOT_POSTED` 0 on the
  pilot and internal test tenants; `BILLING_PERIOD_KEY_MISSING` 18 on the pilot and 1,147 on
  the internal test tenant; unmarked enrollments on the pilot 607 (606 likely imports and 1
  joiner; the owner was told these bill in full with a `JOIN_DATE_UNVERIFIED` notice). After
  CP4, backfill dry runs with nothing applied: invoice-number claims needed 20 on the pilot and
  1,704 on the internal test tenant, with 0 duplicates; `billingPeriodKey` 18 and 1,147.
- **Validation (internal test tenant):** CP4: a replay with the same key and body returns the
  same invoice; the same key with another body 409; no key 400; 6 concurrent creates for one
  period give 1 invoice and 5 × 409 `DUPLICATE_PERIOD`; refund retries post once (100.30
  refunded as 50.10 + 50.20, then a further 0.01 refused). CP6: a future date 400
  `PAYMENT_DATE_IN_FUTURE`; 10.005 refused; the opening-balance date at the school's today 200
  and its tomorrow 400 `OPENING_BALANCE_ASOF_FUTURE` (the school's day was ahead of UTC at the
  time); FIN-3.18 found `PAID_AT_INVALID` 2 (known) and `SUB_PAISA_STORED` 0. CP7: a refund
  without a key 400; with one, the replay and the remaining refund behave. Regression 51/51,
  26/26, 8/8 each time (harness fix #792 from CP4); 0 Lambda errors and 0 5xx.
- **Result:** Green. CP7 completed the deploys of Sprints H and 0–3.
- **Follow-ups:** the overdue job's new school-day boundary had not been exercised in
  production when recorded (the first run on CP6 code marked 0 of 0); the result of the
  deciding run at the school's midnight on 2026-11-14: not recorded. The FIN-2.19 and FIN-2.6
  `--apply` runs are owner-gated. A browser tab opened before CP5 gets a 400 on its first
  refund until reloaded.

### 2026-11-13 — Finance readiness Sprint 2: billing correctness (#758, #765) — Green (shipped in CP4)

- **Scope:** Wave A (#758): pro-rating on every generation path, rule discounts combined with
  manual ones, a normalised billing-period key, soft-deleted fee structures, refusal of
  inactive, superseded, deleted or other-year fees, header totals as exact sums of rounded
  lines, issue always posts its ledger debit, invoice-number uniqueness claims. Wave B (#765):
  a manual discount cannot exceed its line (`DISCOUNT_EXCEEDS_LINE`), no negative line or
  total (`INVOICE_TOTAL_NEGATIVE`), monthly and quarterly fees need a billing period
  (`BILLING_PERIOD_REQUIRED`), single-invoice create needs an `Idempotency-Key`, an invoice
  holding payments cannot be cancelled (`INVOICE_HAS_PAYMENTS`), concurrent creates for one
  period bill once, a re-enrollment bills only unbilled fees, the FIN-2.6 and FIN-2.19
  backfill scripts and the unmarked-enrollments report.
- **Deploy:** neither PR had a deploy of its own. Deploys were paused while they were
  reviewed, and FIN-2.13 had to ship with Sprint 3's FIN-3.9. Their code went out in CP4
  (#786, `98336a87`, 19:12 UTC), the same deploy as Sprint 3 Wave A, and both merged to `main`
  with it at 19:37 UTC. The frontend preconditions (FIN-2.0, 2.7, 2.12, 2.23) were live.
- **Stack, diff shape and validation:** those of CP4 in the Sprint 3 entry: six function
  assets; no IAM, environment, route or DynamoDB change; the new claim rows live in the same
  table.
- **Result:** Green.
- **Follow-ups:** the FIN-2.19 and FIN-2.6 backfills ran as dry runs only; the pilot's
  unmarked enrollments await the owner's disposition; the BS 2082/2083 month lengths (#785)
  need checking before pro-rating relies on BS month boundaries. Pro-rating by join date was
  not probed in production (no clean mid-year joiner on the internal test tenant).

### 2026-11-13 — Finance readiness Sprint 1: access control and school isolation (#710, #711) — Green

- **Scope:** Wave A (#710): `FinanceStaffGuard` on finance writes and school-wide reads;
  ownership checks on family reads; the audit export gated; another school's student refused
  on generate, preview, billable fees, bulk, the enrollment webhook and credit notes; the
  finance access matrix in authz coverage; a tenant-claim check shipped dormant
  (`AUTH_CLAIM_CHECK` unset); the `ACCOUNT_SCHOOL_MISMATCH` reconciliation check. Wave B
  (#711): academics answers for a student only within its school (FIN-1.15); Parent
  `billing:create` removed (FIN-1.9); the Sprint 1 follow-ups, including a role change
  rewriting `roles[]` and an academics outage returning a retryable 503.
- **Deploy (CP3):** one deploy for both waves; Wave A's head lacked two later fixes and was
  not deployed on its own. `tenant-template-stack-basic` from `8d956558` (#711's head with
  `main`, which held Sprint H, merged in), 18:55 UTC, after the Sprint 1 frontend (FE #441).
- **Diff shape:** six function code assets plus stamps; no IAM, environment, route or
  DynamoDB change; `shared-infra-stack` no differences. `analytics-stack` was not deployed (its
  asset moved only through bundled shared-types).
- **Pre-checks (owner-approved; read-only, counts only):** users holding Parent plus another
  role at one school: 0 on every tenant, the condition for deploying. Stale `roles[]` 0. Parent
  `billing:create` overrides 0. Roster backfill dry run: 0 of 607 off-roster on the pilot
  tenant, 3 of 487 on the internal test tenant (not applied).
- **Validation (internal test tenant):** an academics student read at its own school 200 and
  at another 404; finance billable fees for another school's student 404
  `STUDENT_NOT_IN_SCHOOL`; identity and finance reads 200; regression 47/47, 26/26, 8/8. 0
  Lambda errors and 0 5xx 18:55–19:00 UTC; the owner cut the 30-minute watch short. Gates 298
  suites / 5,060, integration 65.
- **Result:** Green.
- **Not run:** a Parent without `billing:create`, Teacher-plus-Parent views and an Accountant
  demoted to Teacher getting 403 (no test users for those roles); the cross-school preview
  probe (malformed request body; isolation shown through billable fees).
- **Follow-ups:** the FIN-1.7 tenant-group backfill and setting `AUTH_CLAIM_CHECK` remain not
  run. The 3 off-roster rows await the owner's approval.

### 2026-11-13 — Identity hotfix (epic EH, Sprint H): users cannot change their own tenant or role (#714) — Green

- **Scope:** #714 and its stack (#712, #713, #721, #728, #731, #732, #743, #745, #748, #768).
  The app client writes standard attributes only; read-only identity-claims forensics; the API
  authorizer pins the expected issuer and audience (`issuerCheck: warn`) and analytics reads
  verified claims from it; email changes need verification, and staff and student scope comes
  from the user id; self sign-up disabled; staff lookup by email needs staff-read; the
  student-school association routes use the caller's own role and school.
- **Deploy (CP1), in runbook order:** `shared-infra-stack` 17:50 UTC (authorizer, new layer, a
  read of the trusted-issuer parameter path); `tenant-template-stack-basic` 17:53 UTC (writes
  that parameter); a wait until the authorizer stopped logging an empty trusted set (17:59);
  `analytics-stack` 18:02 UTC.
- **Commit:** `e594932b`, which contained production `5f504ec5` and `main` `73a027cb`; merged
  as `c14218fe` at 18:45 UTC.
- **Diff shape:** the user pool and app client updated **in place** (same client id): admin-only
  user creation, email verified before an update takes effect, `WriteAttributes` limited to
  email, `ReadAttributes` adds `email_verified`. New identity, academics and finance code;
  `SCOPE_EMAIL_FALLBACK=on` on academics; a new SSM parameter naming the tenant stack's
  identity provider. Each stack's `cdk diff` matched the expected list.
- **Pre-checks and forensics:** CloudTrail over 90 days held 0 `UpdateUserAttributes` and 0
  `SignUp`. Forensic runs before and after (47 users, 3 tenants): 0 client attribute writes;
  1 role mismatch on the internal test tenant, where the pool claim is lower than the stored
  role (not an escalation). App-client drift `IN_SYNC`.
- **Validation (internal test tenant):** self sign-up refused; sign-in through the new
  authorizer with a fresh token; identity, academics and finance reads 200; regression 47/47,
  26/26, 8/8. Watch 18:02–18:39 UTC: 0 Lambda errors across the services,
  `AuthorizerIssuerMismatch` 0, `AuthorizerTrustedSetMissing` 0. Gates 285 suites / 4,406,
  authorizer Python 29, `server/lib` 587.
- **Result:** Green.
- **Pre-existing, not caused by this deploy:** analytics reads returned 500 because the
  analytics tables were archived (#543; restored 2026-11-21 under #1497); the authorizer's API
  key lookup is denied by its own policy on many requests, which still succeed.
- **Not run:** a test user's own custom-attribute write, the email-change confirmation, admin
  user creation, Teacher-scoped reads.
- **Follow-ups:** the switch to `CDK_PARAM_AUTHORIZER_ISSUER_CHECK=enforce` after a clean
  business day, and `SCOPE_EMAIL_FALLBACK=off` once the fallback metric reads 0: not recorded.
  Rollback order is `analytics-stack`, then `shared-infra-stack`; never deploy the tenant stack
  from a tree without FIN-H.3 while the new authorizer is live.

### 2026-11-12 — Finance readiness Sprint 0: safety net and observability (#692) — Green

- **Scope:** the first sprint of tracker #555: the finance audit, plan and characterization
  spec (#681), paisa money arithmetic (not wired in), a write-order spec, shared integration
  stubs, a books assertion helper and a books property test, two CI jobs (written, not yet run:
  the Actions quota was exhausted), a read-only impact-report script, and one runtime change,
  FIN-0.10: a `FinanceDomainError` EMF metric per refusal code.
- **Stack:** `tenant-template-stack-basic` from `5f504ec5`, 21:10 UTC; merged as `73a027cb`.
- **Diff shape:** the three finance functions (one bundle) plus stamps; no IAM, DynamoDB,
  route or environment change. `shared-infra-stack` and `controlplane-stack` no changes.
- **Validation (internal test tenant):** invoice and payment lists 200; an overpayment refused
  with 400 `PAYMENT_EXCEEDS_ALLOCATABLE`, nothing written, and exactly one EMF line and one
  `FinanceDomainError` datapoint for that code; 2xx requests emit none; the error body keys
  are unchanged; regression 47/47, 26/26, 8/8; 0 Lambda errors 21:09–21:22 UTC. Gates: finance
  140 suites / 1,929, integration 61, scripts 152.
- **Result:** Green. There is no separate non-production environment any more, so smoke ran
  on the internal test tenant in production, and only there.
- **Notes:** `GET /finance/health` is not in the API spec and answers 403 through the gateway;
  it was never reachable, so this is not a regression. The country-branch lint crashed on
  macOS bash 3.2 and was checked by hand.
- **Follow-ups:** the impact report on the pilot tenant: not run. Any alarm on
  `FinanceDomainError` must allow for the expected refusal codes the smoke suites emit. Mark
  the CI jobs required once Actions runs.

### 2026-11-12 — Finance fixes ahead of the readiness plan: PDFs, fee resolution, ledger order, billing rules, credential caching (#530–#551) — Green after one rollback

- **Deploys** (all `tenant-template-stack-basic` via `scripts/deploy.sh`, from the PR branch
  before merge unless stated; smoke on the internal test tenant only):
  - **#534** (with #530's smoke-script repairs), `f6c1c3d0`, reported 03:28 UTC, 37 s: the
    invoice PDF total-due block in both languages. PDF checks P1–P4 pass by eye; suites 47/47,
    26/26, 8/8, PDF endpoints 2/2.
  - **Release `370374b9`** (#533 one ledger table for statement, receipt and invoice; #539
    mixed-script fonts, renderer 0.11.1; #538 ledger and receipt wording), 05:14 UTC. Every PDF
    check passes; 0 Lambda errors to about 07:00 UTC. The comprehensive suite fell to 42/47 on
    a pre-existing defect: the invoice list ignored `status` alongside `studentId`.
  - **#541**, `7f1636e1` (the release plus the fix, cherry-picked), 13:29 UTC, finance only:
    the comprehensive suite is back to 47/47 and per-status counts match per student.
  - **#547** (#542 statement lines in write order, #544 ledger endpoint order, #546 ledger
    entries dated by the school's local day, #545 a parent's invoice list kept to the URL's
    school), `67798f85`, 14:30 UTC. A 114-line statement has dates and same-day lines in order
    and 0 running-balance breaks; the ledger endpoint matches it.
  - **#540** (with #537, bulk results name who was billed and skipped): the server decides what
    each student is billed. `shared-infra-stack` 15:25 UTC (API-B gained four paths, additions
    only), then the tenant stack 15:28 UTC, from `04fb0275`. The new routes answer 401
    unauthenticated; billable fees and the invoice preview work (the preview writes nothing;
    duplicate blockers name the existing invoice); `detail=bogus` 400.
  - **#548** (bill active students, recognise fee copies and versions, annual fees once a
    year), `6319e0c5`: `shared-infra-stack` 17:10 UTC (only `/academics/students/grade-counts`
    added), tenant 17:12 UTC. Grade counts and bulk preview agree (113 active); an already
    billed annual fee is refused with 409. Findings: bulk preview `detail=lines` intermittently
    marked every student `unavailable` on a 113-student batch (DNS exhaustion from a fresh
    AssumeRole on every DynamoDB call); the summary still counted those students as eligible;
    the 409 carried no `code`; repeated `gradeLevels` parameters returned 500.
  - **#549**, `3be2c357`, 17:30 UTC: the 409 now carries `DUPLICATE_PERIOD`, but the
    intermittent failure remained. **Rolled back** at the owner's request at 17:39 UTC to
    `main` `fec26450` (a mirror-image diff).
  - **#549 + #550 + #551 together**, `main` `799d31d9`, 18:14 UTC: vended credentials and
    clients cached per token (#551), repeated list parameters accepted (#550). Four
    back-to-back 113-student previews: 0 unavailable, about 2.8 s each (6–13 s before); 0
    `EBUSY`, `ExpiredToken` or timeout lines; malformed parameters 400; identity and academics
    reads 200; regression 47/47, 26/26 twice, 8/8.
- **Diff shape:** every tenant-stack diff was function code plus stamps, with no IAM,
  DynamoDB, index or environment change; the two `shared-infra-stack` deploys added routes
  only.
- **Validation:** per deploy above; wherever it was run, reconciliation on the internal test
  tenant stayed at its 9 pre-existing rows; no new function errors were reported after any
  deploy. Gates per PR: finance jest
  up to 1,885 (the known `pdf-logo-optimizer` flake aside), lint 0 errors, routes, authz,
  OpenAPI and CDK typecheck.
- **Result:** Green at `799d31d9`, which is `main`.
- **Not verified:** the parent invoice list's school scoping (#545; no parent login), the
  00:00–05:45 local-day boundary (unit tests only), bulk generate and the async job result
  chunks, the browser flows.
- **Follow-ups:** the preview summary counting unavailable students as eligible (an owner
  contract decision); the one-time-fee duplicate on generate returns a plain 400 with no code;
  the finance, identity and academics S3 paths still assume a role per call; the analytics
  errors alarm (pre-existing, #543); a 6-row receipt runs to 2 pages.

### 2026-11-10 to 2026-11-11 — Finance billing and collection work before the readiness plan (#525–#532) — Green

- **Deploys** (these sprint names predate the readiness plan's numbering; each deployed from
  its PR branch with `scripts/deploy.sh`, validated on the internal test tenant, then merged so
  `main` matched production):
  - **#525**, `3c61139e` (2026-11-10, reported 22:33 UTC): an invoice line must be revenue.
    Arrears are refused as a line, and custom lines need a `feeType` (`custom` refused). An
    earlier attempt was rolled back because the bulk wizard then live did not send `feeType`;
    that attempt is not recorded. Production before #525 ran `579bf4fe` (`main` with #523 and
    #524); that deploy is not recorded.
  - **#526**, `01267fc8` (2026-11-10, reported 23:41 UTC): credit-note apply disabled (400
    `CREDIT_NOTE_APPLY_DISABLED`), balance reconciliation, a demo seed. Finance functions only.
  - **#527**, `42e56934` (2026-11-11, 03:36 UTC): domain errors carried on `code`, the
    credit-note account id, student search across first and last name, reconciliation fixes.
    Academics and finance functions; identity proven untouched.
  - **#528**, `2f47236e` (2026-11-11, reported 14:53 UTC): payments safe to reverse and print.
    **Held first:** the pre-deploy baseline found a live 500 when paying an invoice plus the
    previous balance (arithmetic in a DynamoDB `ConditionExpression`); it was fixed on the PR
    before the deploy.
  - **#529**, `d5e97099` (2026-11-11, reported 15:59 UTC): pay a previous balance directly,
    with or without invoices.
  - **#532**, `af6e735e`, then the delta `8d28eeb6` (2026-11-11, reported 21:15 and 21:39
    UTC): money-safety holes closed (status transitions, the gateway guard, refund-request
    completion records a real refund, voided idempotency keys); the invoice states the balance
    brought forward.
- **Stacks:** `tenant-template-stack-basic` only; `shared-infra-stack` and
  `controlplane-stack` had no differences each time.
- **Diff shape:** function code (six functions; three for the finance-only #526) plus the
  commit stamp and output; zero DynamoDB, IAM, API Gateway, Cognito, SQS and Lambda-permission
  lines asserted; post-deploy re-diff 0 on all three stacks; from #527 on, the deployed
  artifacts were checked byte-identical to the validated bundles.
- **Validation:** every per-PR check list passed: #525 A1–A9 and the wizard end to end; #526
  the apply refusal with create, list, get and cancel unaffected; #527 smoke 19/19 and a 35/35
  read sweep; #528 V1–V11, the previously failing path recording both legs and voiding cleanly
  (V8 not run as worded); #529 W1–W20 and integration 10/10; #532 S1–S15 and D1–D9.
  Reconciliation on the internal test tenant: 18 pre-existing violations at #526 (a cohort of
  cancelled invoices), 9 after #527's check refinements, unchanged through every later deploy;
  the pilot tenant's run found 0. Rollback drills (PR → `main` → PR) passed on #529 and #532.
- **Result:** Green; each PR merged after its validation.
- **Lessons recorded:** a manual `cdk diff` of the tenant stack hashes whatever bundles are on
  disk (only `deploy.sh` builds them), so a stale tree reads like a clean diff; rebuild
  shared-types and pdf-renderer for the target revision before a rollback deploy; PDF bytes
  differ on every render, so compare them normalised.
- **Follow-ups:** the seed script's `--apply` path is unexercised (no clean student);
  `parent-portal-smoke` and `rbac-smoke-test` not run (no role tokens); the total-due block
  printed in the primary language only (fixed by #534); one refund could close two requests
  on one payment (moved to the readiness plan).

### 2026-11-18 to 2026-11-20 — Platform Core epic S0–S13 (identity, people, access) — Green

- **Scope:** the 14 Platform Core sprints (tracker #926), deployed sprint by sprint, each
  from its own tip in a dedicated worktree with `scripts/deploy.sh`. S0–S10 landed in `main`
  via #1314; S11–S13 land with the deploy PR that carries this entry.
- **Stacks:** `tenant-template-stack-basic` every sprint. `shared-infra-stack` for the new
  routes (S4, S5, S8, S10, S11). `controlplane-stack` for the lifecycle functions (S1, S9,
  S13). No table or user-pool replacement in any diff. The S9 pool change modified the pool
  in place: MFA `OPTIONAL`, implicit OAuth flow dropped.
- **Flags:** staged off → warn → enforce/on per sprint in `/edforge/core-flags/<service>`.
  The owner compressed the soak windows to an exercise-and-check on test traffic. The B99
  tickets made the S1–S5 flags permanent. `principalPortalGrant` was removed at `on` once POL-08 was
  accepted (#1111). Still flags: `studentLoginExplicit`, `ownFamilyView`, `historicalStudentView`,
  `guardianAccessLifecycle`, `versionCheck` (all `on`) and `inviteOnlyAccounts` (off).
  Keys for removed flags were deleted from SSM.
- **Findings fixed during the deploy:** CORE-DEPLOY-2 (reserved word `roles`
  unescaped in the grant writer, a `ValidationException` on real DynamoDB). CORE-DEPLOY-3 to
  -10 were spec-only fixes so the core integration specs run on DynamoDB Local (100/100 at
  the end). CORE-DEPLOY-1 (a harness expectation for a Teacher's family-members read) is
  still open and known.
- **Data repairs (dry run first, then applied on the owner's word, internal tenant first):**
  the 5.B04 guardian-link backfill, the 6.B10 ended-staff repair, the 8.B02 pending-account
  backfill (also on the pilot: 2 accounts) and the GG repair-link. For the 13.B04/13.B05 dry
  runs, the pilot needs nothing.
- **Validation per sprint:** unit suites, server-lib, scripts, core integration on DynamoDB
  Local, the static gates (lint, routes, OpenAPI, authz, deploy-evidence, CDK typecheck),
  `cdk diff`, then `core:smoke` across the persona roles, the three finance suites
  (8/8, 26/26, 50 passed / 0 failed / 10 skipped) and `core-iam-reconcile` (R1–R12 never
  grew).
- **Security report:** [core-security-verification-report.md](../operations/core-security-verification-report.md).
  Runbook: [core-iam-runbook.md](../operations/core-iam-runbook.md).
- **Follow-ups:** METADATA rows of tenants provisioned before cost-redesign Sprint 7 have no
  `alertTopicArn` (backfill). ID tokens last 60 minutes, not POL-09's 15. The TOTP grace
  date is unset. CI restoration (13.G05) is the owner's.

### 2026-09-22 — School reads scope to the caller's role assignments — Green

- **Scope:** PR #492 (issue #484). `GET /schools` carried no guard and no
  service-layer check, so any authenticated principal in a tenant received
  every school in it, including each one's government IEMIS school code,
  address, phone and contact email. Tenant isolation held throughout; the
  boundary that failed was the one between principals inside a tenant.
  `GET /schools/:id` and `.../configuration` were unguarded passthroughs
  too, so all three reads are scoped: a tenant-wide global role sees every
  school, every other principal sees only schools it holds an active role
  assignment at. Both the list filter and the by-id checks resolve from one
  helper, so they cannot drift apart. Deployed from the PR branch first, at
  the operator's direction, and merged only after validation passed.
- **Root cause beyond the handler:** the authz audit passed before and after
  the change. These routes sat in the allowlist under "authenticated
  tenant-scoped reference reads", a category that is sound for a
  single-school tenant or a staff-only user base and wrong for a
  multi-school tenant containing parents and students. The allowlist heading
  now carries an explicit caution and the three routes moved to the
  service-layer-enforced group.
- **Ladder:** 243 suites / 3,752 tests green → three `nest build`s → the
  identity module-wiring spec 35/35 → `typecheck:cdk` clean → lint 0 errors
  (939 ratchet warnings, none added) → route-drift 4/4, authz coverage clean
  and generated OpenAPI current → three Lambda bundle guards → `cdk diff`:
  **one** function asset (identity only), the commit stamp, one output,
  **zero DynamoDB and zero IAM lines**; shared-infra and controlplane showed
  no differences. Academics and finance bundles hashed identical to the
  deployed ones and were not touched.
- **Deploy:** 96 s total; identity function Active / Successful on
  nodejs22.x; authorizer 401 unauthenticated; cold start clean with no
  runtime errors.
- **Validation:** exercised in production with real tokens for both
  principal types. A parent principal assigned to exactly one school now
  receives **one** school from the listing where it previously received all
  three, with no other school's IEMIS code anywhere in the payload and
  `hasMore` false so the count itself discloses nothing; by-id reads of an
  unassigned school return **403** on both the record and its configuration,
  while its own school still returns 200. A tenant-wide principal still
  receives all three schools and by-id access to each. That principal holds
  **no** explicit role assignments, so it also demonstrates that the
  tenant-wide short-circuit works — an assignment-only rule would have
  locked administrators out of every school. Refusals log at WARN with
  actor, school, tenant and role; exactly the expected refusals appeared and
  none against the tenant-wide role.
- **Not covered here:** trimming the government code and contact fields out
  of responses for non-admin principals is a response-contract change and
  was deliberately left for its own compatibility pass. The operator-facing
  school switcher now lists fewer schools for a parent — intended, but
  validated at the API rather than in the UI.

### 2026-09-22 — Bulk generation honours fee-structure grade applicability — Green

- **Scope:** PR #478 (issue #477). `generate()` validated fee/grade
  compatibility only when the caller passed a grade level, and neither bulk
  path did — the sync path left the check gated off and the async worker had
  none at all, so every selected fee was written onto every student
  regardless of grade. Both bulk paths now narrow the fee set per student and
  skip a student nothing applies to; `bulkPreview` applies the identical rule
  and reports `noApplicableFeesCount`, so preview and generation cannot
  diverge again. Deployed from the PR branch first, at the operator's
  direction, and merged only after validation passed.
- **Ladder:** 242 suites / 3,740 tests green → three `nest build`s →
  `typecheck:cdk` clean → lint 0 errors (939 ratchet warnings, none added) →
  route-drift 4/4 and generated OpenAPI current → three Lambda bundle guards
  → `cdk diff`: three finance function assets, the commit stamp, one output,
  **zero DynamoDB and zero IAM lines**; shared-infra and controlplane showed
  no differences. Identity and academics bundles hashed identical to the
  deployed ones and were not touched.
- **Deploy:** stack update 43 s (300 s total); all three finance functions
  Active / Successful on nodejs22.x sharing one new code asset; authorizer
  401 unauthenticated.
- **Validation:** re-ran the exact scenario that produced the issue — five
  students, two grade-scoped tuition fees, one term. Generation returned
  **0 generated / 3 skipped** where it previously returned 3 generated, and
  no invoices were written (per-student counts unchanged against a baseline
  captured immediately before the run). Preview agreed exactly:
  `eligibleCount: 0`, `agreementBlockedCount: 2`, `noApplicableFeesCount: 3`.
  Cohort regression in both directions: a 67-student grade cohort billed its
  own grade's fee returned **66 eligible with zero filtered** (the single
  exclusion being an active agreement), and the same cohort billed another
  grade's fee returned **0 eligible with all 67 filtered**. The prior
  invoice-number lookup still returned one row against fifty unfiltered, and
  the invalid filter combination still returned its domain code. Cold start
  clean with no new errors in the finance log group.
- **Follow-up:** the operator-facing count row is frontend work tracked
  separately; the backend field is live ahead of it. Whether earlier bulk
  runs in any tenant already produced mis-graded invoices has not been
  audited.

### 2026-09-06 — Staff invoice list forwards the invoice-number filter — Green

- **Scope:** PR #476 (issue #475), deployed the same day as the entry below
  but recorded late. The controller accepted `invoiceNumber` on the two
  parent/student branches and discarded it on both staff branches, so a
  Parent got a filtered result while a Principal or Accountant got the
  unfiltered first page. Also rejects a student filter combined with an
  invoice number rather than silently ignoring the number.
- **Ladder:** 240 suites / 3,716 tests green → three `nest build`s →
  `typecheck:cdk` clean → lint 0 errors → route-drift 4/4 and generated
  OpenAPI current → three Lambda bundle guards → `cdk diff`: three finance
  function assets, the commit stamp, one output, zero DynamoDB and zero IAM
  lines.
- **Deploy:** stack update 37 s (98 s total); all three finance functions
  Active / Successful; authorizer 401 unauthenticated; no errors in the
  finance log group afterwards.
- **Validation:** at deploy time this rested on unit coverage, since no
  caller existed and the route was confirmed present in the deployed API
  surface only by its authorizer behaviour. It was later exercised directly
  with a staff token during the 2026-09-22 validation above: the filter
  returned exactly one row against fifty unfiltered, and the invalid
  combination returned its domain code.

### 2026-09-06 — Agreement-aware bulk preview and invoice-number lookup — Green

- **Scope:** PRs #472 (issue #465 backend) and #473 (issue #348 backend),
  both merged to main first and deployed together from main. The bulk
  preview now reports what a student's agreement replaces and for how much,
  and marks students the once-per-term guard would reject; invoice-number
  lookup routes to the GSI built for it, which had no readers until now.
- **Ladder:** 240 suites / 3,708 tests green → three `nest build`s →
  `typecheck:cdk` clean → lint 0 errors → route-drift 4/4 and generated
  OpenAPI current → three Lambda bundle guards → `cdk diff`: three finance
  function assets, the commit stamp, one output, zero DynamoDB and zero IAM
  lines. Identity and academics bundles hashed identical to the deployed
  ones and were not touched.
- **Deploy:** stack update 38 s (103 s total); finance function Active /
  Successful; authorizer 401 unauthenticated; zero errors in the finance log
  group afterwards.
- **Validation:** bulk preview for a student under an active agreement that
  had already priced this term returned `eligibleCount: 0` with
  `duplicateCount: 0` and `agreementBlockedCount: 1` — the two reasons
  correctly separated — and the student row carried `billingSource:
  agreement`, the covered fee type, the suppressed fee structure, and
  `agreementAmount` at the agreement price rather than the catalog price.
  The wizard correspondingly read "Ready to generate 0 invoice" where the
  same screen previously offered to bill them.
- **Not validated here:** the invoice-number lookup has no caller yet — the
  frontend half of #348 is unwritten — so it rests on unit coverage until
  either that lands or a token-driven probe is run. The preview's corrected
  grand total likewise waits on frontend #352; the API returns the right
  numbers today and the wizard still totals from the catalog.

### 2026-09-06 — Filtered invoice reads and 4xx log severity — Green

- **Scope:** PRs #470 (issues #466, #467) and #471 (issue #468), deployed
  together as an integration branch so production matches what `main` will
  hold once both merge. Filtered invoice lists read forward until the
  caller's limit is filled instead of returning whatever survived a single
  page; the cursor is rebuilt from the last row returned; the parent/student
  path gains a per-student cursor map; two scheduled existence checks move
  from `Scan` + filter + `Limit: 1` to scoped index queries; business-rule
  4xx now log at WARN instead of ERROR.
- **Ladder:** 238 suites / 3,687 tests green → three `nest build`s →
  `typecheck:cdk` clean → lint 0 errors → route-drift 4/4 and generated
  OpenAPI current → all three Lambda bundle guards → `cdk diff`: six
  function code assets, the commit stamp, one output, zero DynamoDB and
  zero IAM lines → `scripts/deploy.sh tenant-template-stack-basic prod
  --exclusively`.
- **Deploy:** stack update 37 s (102 s total); all three API functions
  Active / Successful on nodejs22.x; authorizer 401 unauthenticated; no new
  errors in the finance log group.
- **Validation:** smoke with a TenantAdmin token on the dev tenant, all
  assertions green. The agreement-source filter returned **4 of 4**
  agreement-priced invoices where it previously returned 2, and every row
  genuinely carried an agreement. The standard-source filter still returns
  rows and still excludes agreement rows. Paging the filter one row at a
  time walked all four with no repeats and terminated correctly. The
  agreement guard still answers 409 carrying its domain code and payload,
  and that request logged at **WARN with no ERROR line** in the same
  window. Grade-filtered and unfiltered lists unchanged. The 409 probe
  created nothing.
- **Not validated here:** the two scheduled existence checks are only
  reachable from the scheduled function, so they rest on unit coverage that
  fails against the previous implementation; confirm from the logs after
  the next recurring-billing run.
- **Follow-up:** merge #470 and #471 together so `main` matches production.

### 2026-09-06 — Exception filter forwards domain error codes and payloads — Green

- **Scope:** PR #464 (`70dd1e6`). `GlobalExceptionFilter` now emits the
  service-thrown `code` and forwards the non-envelope payload keys
  (`conflicts[]`, `agreementId`, `existingInvoiceId`, ...) that finance throws
  at 65 `ConflictException({ code, ... })` sites. Until now every such body
  reached clients as `{ statusCode, errorCode, message }` only, which left the
  family-billing UI (edforge-saas-frontend #331) unable to act on any 409.
  Pre-existing since the filter was written; not a Lambda regression.
- **Ladder:** local gates (three `nest build`s, 367 jest tests incl. a new
  10-case filter spec, `typecheck:cdk`, lint 0 errors) → PR CI green (8/8) →
  `cdk diff tenant-template-stack-basic --exclusively`: six function code
  assets, the per-deploy commit-id mapping, one output; zero DynamoDB, zero IAM
  → `scripts/deploy.sh tenant-template-stack-basic prod --exclusively`.
- **Deploy:** stack update 36 s (106 s total); all three API functions
  `Active` / `Successful` on `nodejs22.x`; authorizer probe 401; no function
  errors after the update.
- **Validation:** smoke with a TenantAdmin token on the dev tenant against the
  July drill's active agreement — all 14 assertions green: single generate
  under the active agreement → `409` with `code: AGREEMENT_ACTIVE`,
  `agreementId`, `existingInvoiceId`, `existingInvoiceNumber`,
  `coveredFeeTypes[]`; draft-create over it → `409` with
  `code: AGREEMENT_OVERLAP`, `studentId`, `conflictingAgreementId`;
  re-activate → `409` with `code: AGREEMENT_INVALID_TRANSITION`, `from`, `to`.
  `errorCode`, `timestamp`, `requestId`, `path` unchanged. Both probes hit
  read-time guards; no invoice or agreement was created (verified).
- **Follow-up:** edforge-saas-frontend #331 rebase + fixture correction to the
  wire envelope, then QA gate #335.

### 2026-09-05 — Cost redesign Sprint 7: tenant lifecycle functions replace the CodeBuild script jobs — Green

- **Scope:** PR #455 (C7.1–C7.3, D7.1–D7.7); design and the executed record
  in `docs/architecture/cost-redesign/sprint-7-analysis.md`. One `cdk diff`
  of the three stacks before the first deploy, identical to the reviewed
  diffs.
- **Order:** core-appplane first, not controlplane as designed — the
  deployed core-appplane imported the SBT bus ARN through a controlplane
  auto-export that the new controlplane template drops, and CloudFormation
  will not remove an export in use. Between the two deploys (about ten
  minutes) nothing consumed onboarding requests; no tenant was created and
  the registration table showed nothing in progress before or after.
- **core-appplane (106 s):** 27 resources gone — both KMS keys (pending
  deletion for 30 days; billing stopped at scheduling), both CodeBuild
  projects, both state machines, the two SBT rules, four log groups, the
  roles and policies, the CodeBuild-failures alarm. The provisioning alerts
  topic and its subscription untouched.
- **controlplane (first attempt rolled back, second green in 3 min):** the
  first update failed on a missing shared-infra export — referencing the
  API-B construct for the tenant API URL had minted a second, auto-named
  export that only a shared-infra deploy creates. The rollback left the
  stack unchanged; the fix imports the existing named `TenantApiLambdaUrl`
  export (same value), after which shared-infra diffed clean. Live:
  `edforge-tenant-provisioner` and `edforge-tenant-deprovisioner` on
  `nodejs22.x`, rules on the SBT bus with retries, 30-day log retention,
  the seeder writing `alertTopicArn`. IAM Policy Simulator on the deployed
  roles: every designed action allowed, the negative controls denied.
- **analytics (15 s):** the control-plane functions alarm sums the seeder
  and both functions; OK.
- **Account afterwards:** no customer-managed KMS key enabled, nine alarms
  all OK, no fixed monthly line left on the bill.
- **Round trip (C7.4):** a throwaway `internal-dev-rehearsal` tenant created
  from AdminWeb was provisioned in under two seconds (user, group, alert
  topic, success event; seeder rows two seconds later), passed the 7-check
  provisioned smoke, took a real admin login and forty minutes of use
  (school, academic year, generated calendar), and was deleted from AdminWeb:
  the deprovisioner removed the user, the group, the topic and 383 rows
  across the three tables in about a second, SBT marked the registration
  Deleted, and the 5-check deprovisioned smoke passed. No alert, no alarm.
- **After the delete:** Cognito holds no user or group of any deleted
  tenant (the admin email is free again), the three service tables hold no
  row for any of the four deleted tenants, every service bucket is empty,
  and only analytics rows remain under a 90-day TTL. SBT keeps deleted
  tenants as inactive rows, which AdminWeb shows greyed out.
- **C7.5:** the operator applied the 30-day lifecycle rule to the
  provisioning source bucket the same evening; PR #455 merged. Pre-existing
  defects found while inspecting the rehearsal tenant are tracked separately
  (frontend #345, #346; backend #456; runtime findings in
  `sprint-7-analysis.md`).

### 2026-09-05 — Cost redesign Sprint 8, part 2: janitors off the table scan, aggregator dead letters, CDK library current — Green

- **Scope:** PR #454 (C8.8, C8.1, D8.4), deployed the same afternoon the
  inspection found the defects; findings and decisions in
  `docs/architecture/cost-redesign/sprint-8-analysis.md`. Every stack was
  diffed against production first; the one DynamoDB line (a sparse index
  added in place on the three tenant tables) was the expected one.
- **tenant-template (106 s):** GSI15 (`gsi15pk` / `gsi15sk`) on the
  identity, academics and finance tables, built online in under two minutes
  on the existing data; academics and finance bundles that write the keys in
  `markRunning` and remove them on every terminal transition; the two CDK
  helper functions on `nodejs24.x`. No job was running during the update
  and no running row lacks the keys.
- **analytics (42 s):** both janitors Query GSI15 every 15
  minutes (IAM narrowed to Query on the index and UpdateItem on the table);
  the aggregator maps the Cognito-trigger `LoginSuccess`, logs and drops
  unmapped event types, retries `TransactionConflict`; the analytics
  functions alarm watches new dead letters, not queue depth. The first Query-based sweeps ran at the 17:45 UTC slot with zero candidates and no errors; the alarm returned to OK at its first evaluation with the new term; the academics table's read bucket fell to zero in the first five-minute window after the deploy.
- **shared-infra (41 s), core-appplane (15 s), controlplane
  (48 s):** library bump only — helper functions on `nodejs24.x`, the
  authorizer's layer rebuilt (boto3 patch release, identical file set), the
  AdminWeb bucket-deployment handler on `python3.13`; the controlplane
  update re-ran the AdminWeb bucket deployment (six seconds), which found the
  source unchanged and wrote no new object, so the AdminWeb pipeline did not
  start; the console served over CloudFront throughout.
- **Account afterwards:** no Lambda on a deprecated runtime; DynamoDB reads
  on the academics and finance tables down to traffic only (the academics table's five-minute read buckets read zero from the first sweep on; the janitor roles can no longer Scan at all);
  ten alarms, all OK once the analytics alarm's 15-minute window passed.

### 2026-09-05 — Cost redesign Sprint 6: VPC-resident infrastructure torn down — Green

- **Scope:** PR #452 (C6.1–C6.6), run overnight on the operator's
  instruction with production interruption accepted; audit, decisions and
  the as-executed record in
  `docs/architecture/cost-redesign/sprint-6-analysis.md`. Every deploy was
  preceded by a `cdk diff` with zero DynamoDB, Cognito, S3 or SES lines and,
  where exports were removed, by `list-imports` on each of them.
- **C6.1 tenant-template (102 s):** the four ECS services, task definitions
  and task roles, the cluster nested stack, the Cloud Map namespace, the
  ECS security group, the rproxy role, the ALB target group and listener
  rule removed; the three ABAC roles lose only their task-role trust
  statements; the IEMIS audit emit-failure filter and alarm re-created on
  the identity function's log group (new alarm name); alarms stay at ten.
  Eight container log groups were retained rather than deleted.
- **C6.2 analytics (25 s):** the ALB dashboard widgets and the Sprint 2
  attach of five analytics routes to API-A removed (the routes had been
  dead on API-A since July); the stack imports nothing from API-A.
- **C6.3 + C6.4/C6.6 shared-infra (149 s, one deploy):** API-A with its
  deployment, stage, usage plans, log group and retention; both load
  balancers with listeners and target groups; the ALB security group; the
  VPC link; the VPC with its subnets, route tables, internet gateway, NAT
  gateway, Elastic IP and gateway endpoints; sixteen outputs. API-B took
  over the account-level API Gateway logging role and dropped the two
  stage variables no integration used. A first attempt failed at synth
  because source was being edited in the same worktree while the deploy
  synthesized; nothing reached CloudFormation, and the two changes went out
  together once both pre-flights were clean.
- **C6.5 ECR:** 30-day expiry lifecycle policy on the identity, academics
  and finance repositories.
- **Account afterwards:** one REST API (API-B), no load balancer, no VPC
  link, NAT gateway `deleted`, no Elastic IP, only the default VPC, no ECS
  cluster. API-B answered on all four prefixes throughout with zero 5xx and
  zero function errors; the finance schedules ran on time through the
  window. Fixed cost remaining: the two KMS keys of the SBT script jobs
  (Sprint 7) — everything else is usage-billed.

### 2026-09-05 — Cost redesign Sprint 5: finance on its function; ECS at zero — Green (compressed soak)

- **Scope:** PR #451 (C5.1, C5.3), stacked on #450. Operator go for each
  deploy; the customer was informed and interruption accepted for the day.
- **C5.1 (shared-infra, 41 s, 00:44 UTC):** `route-map.json` `finance →
  financeFn`; the regenerated API-B spec has 416 function operations and no
  VPC-link operation; the diff was the API-B body, one deployment and the
  stage. Production was already on API-B, so the pilot's finance traffic
  moved to the function at that moment; the container stayed as rollback.
- **Validation on the function (dev tenant):** reads under a second; bulk
  invoice generation submitted through API-B was enqueued by the function
  (its log carries the "enqueued" line) and completed by the worker, 30/30
  under the DynamoDB lock (fence 5); IEMIS import through the academics
  worker; dead-letter queues empty; the bulk-ops smoke's live cases pass.
  The billing-flow suite fails on a fixture that never sends
  `academicYear` (Sprint 2 drift class, not transport).
- **Finding, fixed the same hour:** the first invoice PDF downloaded from
  production was base64 text. API Gateway decodes a Lambda proxy's base64
  binary response only when the request's `Accept` names a binary media
  type; a browser fetch sends `*/*`. Verified through the production
  domain: the same invoice is a valid PDF with `Accept: application/pdf`
  and base64 with `*/*`. Fix: frontend PR #344 (invoice and receipt
  downloads send `Accept: application/pdf`, guards updated, 183 tests),
  merged and built to Production by Vercel. Only the two finance PDFs were
  affected; other function-served downloads return presigned URLs, JSON or
  CSV text. The server-side PDF smoke script now sends the same header.
- **C5.3 (tenant-template, 97 s, 03:12 UTC):** `desiredCount 0` on
  identity, academics, finance and rproxy; all four services 0/0,
  rollouts COMPLETED; the task definitions, roles and target groups remain
  for Sprint 6. The Fargate line stops here (≈ $77/month).

### 2026-09-05 — Cost redesign Sprint 4: production frontend cut over to API-B — Green (compressed soak)

- **Scope:** PR #450 (C4.1, C4.4 code) and the operator-authorised cutover
  (C4.2). The operator asked for the remaining sprints in one day, informed
  the customer and accepted interruption; the audit and the compressed plan
  are in `docs/architecture/cost-redesign/sprint-4-analysis.md`. No CDK
  deploy: the per-container `desiredCount` field defaults to 1 and the
  flag-on tenant diff had zero resource changes.
- **Pre-flight (C4.1):** `api-ab-parity.ts`, 30 read-only routes on the dev
  tenant against API-A and API-B with one token: 28 × 200 on both, the other
  two identical 4xx on both, 0 differ after normalising error timestamps,
  presigned-URL signatures and pagination cursors; median latency API-A
  952 ms, API-B 860 ms. `identity-service-flow.ts` on API-B: 84 checks, 2
  failures, both the Sprint 2 fixture drift (`EMIS_CODE_REQUIRED`).
- **Cutover (C4.2):** Vercel Production `API_BASE_URL` and `VITE_API_URL`
  moved to the API-B URL and the current Production deployment rebuilt from
  the same source (Ready after four minutes on both production aliases).
  Proof: a request through the production domain's `/api` proxy was
  answered by API-B's authorizer and logged in API-B's access log; API-A's
  access log recorded nothing after the rebuild (the last entry was an
  in-flight request from the previous build, seconds after the flip).
  Rollback: the two values back and a rebuild.
- **Soak (C4.3, compressed):** signals watched while Sprint 5 is prepared:
  API-B 5xx, function errors, alarms, pilot login by the operator. One
  pre-existing alarm noted: `edforge-analytics-functions-errors` has been
  in ALARM since the Sprint 0 analytics deploy on 2026-09-03 with no
  analytics function erroring since; follow-up under C8.1.
- **Scale-to-zero (C4.4):** deferred to C5.3 by design (D4.1): the containers
  still address each other over Service Connect, so identity and academics
  stay up until finance has moved to its function.

### 2026-09-04/05 — Cost redesign Sprint 3: finance timers on Scheduler, bulk jobs on SQS workers — Green (24 h lease monitor pending)

- **Scope:** PR #449 (C3.1–C3.8, C3.10, C3.11). Step 1 `tenant-template-stack-basic`
  with `CDK_PARAM_LAMBDA_SERVICES=true`: `edforge-finance-<tier>-scheduled`
  (index.scheduledHandler, 300 s), `edforge-finance-<tier>-worker` (3,008 MB,
  900 s, sharp), `edforge-academics-<tier>-worker` (900 s), the finance and
  academics jobs queues with dead-letter queues, four Scheduler schedules
  created `DISABLED`, the finance-functions and jobs-DLQ alarms (ten alarms
  in total, the budget), queue send/consume grants, and the academics ABAC
  role's put/get/delete on the staging sub-prefix. Both task definitions
  gained `JOBS_TRANSPORT=inline`, their queue URL and (academics) the
  staging bucket name, so academics and finance rolled once with their
  current images. Step 2 `analytics-stack`: tag-scoped one-day expiry on
  the reports-staging bucket, filter verified on the live bucket.
- **Gates before step 1:** CI green; independent review (one blocker fixed:
  the staging bucket name was missing on academics); flag-on `cdk diff`
  with **zero DynamoDB lines** after a near miss where a global `<TIER>`
  substitution would have replaced the three tables (caught by the diff,
  fixed, documented in `sprint-3-analysis.md`).
- **Result:** step 1 update 426 s, `UPDATE_COMPLETE`; academics revision 3 → 4,
  finance 8 → 9, both rollouts `COMPLETED`; three new functions Active;
  event source mappings enabled (batch 1, max concurrency 2, partial batch
  responses); four schedules `DISABLED`; alarms 10, both new ones OK. Step 2
  update 42 s. Nothing enqueues and no schedule fires until C3.5.
- **Step 3** (ECR build + forced rollout, finance and academics): both
  services steady on the pushed digests, zero boot errors. A second finance
  build followed for a sweeper guard (the queued-orphan scan divided by an
  infinite age under the queue transport and logged one error per sweep).
- **Step 4** (`JOBS_TRANSPORT=sqs` on both task definitions, the three
  remaining finance timers off): 293 s, environment-only diff, zero DynamoDB
  lines; finance revision 10, academics 5, both `COMPLETED`.
- **Acceptance through API-B on the dev tenant (queue path):** bulk invoice
  generation of 30 invoices → 202 → finance worker → all 30 succeeded in
  under ten seconds (worker 4.3 s, 405 MB of 3,008 MB); school lock released,
  fence counter advanced; IEMIS import of two rows → staged to S3 → academics
  worker → both students created (0.9 s, 326 MB), staging object deleted;
  both dead-letter queues empty.
- **Finding (C3.9 run):** a 500-invoice zip export through the finance worker
  rendered no PDFs. The renderer locates its fonts relative to its own file,
  which in the single-file Lambda bundle resolves to `/fonts` and does not
  exist. Every render failed, each failure recorded itself through a fresh
  credential fetch, and the parallel failures saturated DNS. The handler
  still returned normally: job left `running`, message deleted, `Errors`
  metric zero, no alarm. Bulk PDF exports on the container had run for
  months; nothing in the unit tests or the bundle load check renders a PDF.
- **Rollback (approved, same day):** finance back to the step-3 state —
  `JOBS_TRANSPORT=inline`, the three timers on the container again, payment
  sweep still off — 289 s, finance revision 11 `COMPLETED`, timers logged as
  scheduled at boot, sweeper clean; a 30-invoice generation through API-A
  then ran in process (no fence, no worker invocation). Academics stayed on
  the queue.
- **Fix (functions only, 40 s):** the renderer reads `PDF_FONT_DIR` (patch
  release), the bundle script ships the four fonts beside `index.js` and the
  bundle check asserts them, every function gets `PDF_FONT_DIR=/var/task/fonts`
  (the deployed worker archive was downloaded and lists the four files); both
  worker handlers read the job back after the run and end the invocation with
  an error when it is not terminal or produced nothing, so the existing
  functions-errors alarm covers this class. Bundle-mode spike: same ENOENT
  without the variable, a two-script PDF with it.
- **Gate:** API-B proxies every `/finance/*` route to the container, so the
  finance function was invoked directly with a proxy event for the
  500-invoice zip export (temporary invoke permission, stale sentinel
  removed by the operator): **500/500 in 193 s, 658 MB peak, 2.6 PDFs/s**,
  lock fence 3, zip and presigned URL produced, queue and DLQ empty, the only
  "ERROR" line the runtime's deprecation notice. Under the 450 s chunking
  threshold; no fan-out (`measurements.md`).
- **Step 4 again (286 s)** — finance revision 12, then the acceptance through
  API-B: 30/30 through container → queue → worker (fence 4, lock released),
  IEMIS import through the academics worker, DLQs empty. **Step 5 (17 s)**:
  overdue detection, recurring billing and reconciliation `ENABLED`, payment
  sweep `DISABLED`. First window (reconciliation, 22:45 UTC): the scheduled
  function ran on time, lease row for the window written, reconciliation
  complete in 4.9 s at 346 MB of 1,769 MB, both alarms OK, no timer lines
  from the container. Monitor: one lease row per job window over 24 h.
  The two temporary deployer permissions used for the rollouts and the
  direct function invocation were removed by the operator afterwards
  (inline policies list empty); the renderer patch release is published.
- **Follow-ups (not blockers):** the finance-job janitor marks a stale job
  failed but leaves the active-export sentinel to its four-hour TTL; every
  failed render fetches role credentials afresh and concurrent failure records
  conflict on the job row (pre-existing on the container); the zip cap (2,000)
  exceeds what one worker invocation finishes inside the threshold (~1,150).

### 2026-09-04 — Cost redesign Sprint 2: API-B (strangler REST API on Lambda) deployed beside API-A — Green

- **Scope:** PR #448 (C2.1–C2.7). Three deploys in order, all through
  `scripts/deploy.sh <stack> prod --exclusively` after a `cdk diff` each:
  `shared-infra-stack` (API-B: second `SpecRestApi` from the generated
  `tenant-api-lambda.json`, seven stage variables, own usage plans on the
  same tier keys, 1 KiB compression, binary media types, two new exports;
  one resource-policy statement on the shared authorizer);
  `tenant-template-stack-basic` with `CDK_PARAM_LAMBDA_SERVICES=true`
  (API-B invoke permission on the three service functions, their sibling
  service URLs and `CORS_ORIGINS` set; environment-only function changes);
  `analytics-stack` with the same flag (invoke permission on the analytics
  API function).
- **Pre-deploy gates:** CI green incl. the new `routes` workflow; an
  independent review found no blocker and its should-fix items landed
  before deploying. Diffs matched the recorded expectations exactly:
  shared-infra additions only with **zero API-A resources in the diff**;
  tenant additions + environment-only function changes and zero ECS lines;
  analytics one permission.
- **Result:** updates of 48 s / 36 s / 18 s. API-A's prod stage still on its
  July deployment; ECS services identical to the Sprint 1 baseline. API-B
  verified: preflight 204 with CORS, 401 from the shared authorizer on
  guarded routes (including the analytics and `/internal/*` additions), and
  the unauthenticated login route answers with the service's own 400 —
  on API-A that route returns the ALB's 503 without a header (F0.5 closed
  on API-B). Both exports are imported by tenant-template and analytics
  (rollback order is the reverse of the deploy order).
- **Finding (pre-existing, F2.2):** API-A has not served `/analytics/*`
  since the 2026-07-09 API-A body update: the analytics stack's attached
  resources and authorizer exist in CloudFormation but not on the API
  (`SpecRestApi` overwrite), and `GET /analytics/fleet` on API-A returns
  403 "Missing Authentication Token". API-B serves those routes from the
  spec. See `MIGRATION_PLAN.md` follow-ups.
- **C2.8 smoke (same day, operator-minted dev-tenant token):** identity
  suite 48 pass / 2 fail (the F0.6 fixture, identical on API-A) with the
  four tenant cases that were F0.5 failures on API-A now passing; golden
  thread 48/71 with every failure a stale fixture or data state (F2.4);
  finance billing fails identically on API-A (F2.3). 124 requests, 0 5XX,
  p50 79 ms, p99 2.4 s (cold), largest response 8.2 KB, CORS headers on
  actual responses. Evidence in
  `docs/architecture/cost-redesign/measurements.md`.
- **C2.9 (operator, same day):** Vercel Preview environment pointed at
  API-B (`API_BASE_URL` for the `/api/*` route, `VITE_API_URL` for the
  build). Dashboard, academics and finance pages load; 81 requests through
  API-B in the session, 71 OK, no 5XX. Production stays on API-A.
- **Sprint 2 complete.** Next: Sprint 3 (finance background work off-process).

### 2026-09-04 — Cost redesign Sprint 1: service Lambdas deployed beside ECS — Green

- **Scope:** `tenant-template-stack-basic` deployed with
  `CDK_PARAM_LAMBDA_SERVICES=true` (PR #447, C1.6–C1.8): one Lambda function
  per NestJS service (`edforge-<svc>-basic-api`, nodejs22.x, 1,769 MB, 29 s,
  outside the VPC), execution roles with the same tenant-scoped grants as the
  ECS task roles, the ABAC roles trusting both, 30-day log groups, the sharp
  layer on finance. Nothing routes traffic to the functions yet.
- **Pre-deploy gates:** CDK typecheck, lint, route drift, CDK jest 502 tests,
  Sprint 1 application specs, bundle guard (isolated load), wrapper test;
  flag-off `cdk diff` showed only the per-deploy commit-id churn; flag-on diff
  additions only. An independent review found no blocker; its should-fix
  items (Cognito environment for the functions, reserved-key filter,
  flag-only bundle gate) were fixed before deploying.
- **Result:** CloudFormation update 83 s. The four ECS services kept their task
  definitions and deployment timestamps. Direct-invoke smoke 10/11 with an
  operator-minted dev-tenant token: `/health/live` 200 cold and warm on all
  three, guarded route 401 without a token, identity `users/me` 200 with the
  token's tenant, academics students 200, finance job lookup a definitive 404
  from its table; CloudTrail shows `AssumeRole` on the ABAC roles from the
  Lambda roles with the `tenant` session tag; `REPORT` lines present in
  CloudWatch (the logs grant is real). The eleventh case (finance invoices)
  is the known follow-up F1.1: the permission guard's school check calls
  identity at the VPC-only Cloud Map URL and fails closed until Sprint 2.
  Cold start 1.9–2.1 s, warm 4–6 ms — see
  `docs/architecture/cost-redesign/measurements.md`.
- **Access:** the deployer user received a temporary inline policy allowing
  `lambda:InvokeFunction` on the three functions only, for the smoke; removed
  after validation.
- **Rollback:** redeploy with the flag unset (removes the additions; ECS is
  unaffected either way).

### 2026-09-03 — Cost redesign Sprint 0, part 1: core-appplane, analytics, tenant-template-basic — Green

- **Scope:** PR #443 (branch `sprint/cost-redesign-0`, HEAD `f22ac87`). No
  non-production environment exists (2026-05 sunset), so each stack went to
  production behind a reviewed `cdk diff`, one stack at a time, via
  `scripts/deploy.sh <stack> prod --exclusively`.
- **core-appplane-stack:** CodeBuild lifecycle alarms merged 2→1 (metric math),
  two build log groups with 30-day retention. CDK flagged the CodeBuild projects
  "may be replaced" for `LogsConfig`; CloudFormation applied it in place. 48 s.
- **analytics-stack:** finance performance dashboard removed (account back to 3
  dashboards), alarms 11→3 (`edforge-analytics-functions-errors`,
  `edforge-control-plane-functions-errors`, rollup heartbeat), seven functions
  `nodejs20.x`→`nodejs22.x`, no function replacement. 35 s. Post-deploy: both
  5-minute janitors invoked 3× on the new runtime with 0 errors.
- **tenant-template-stack-basic:** result-batch alarms 2→1, result-batch and
  post-auth-trigger runtimes → `nodejs22.x`. Diff showed **no task-definition
  change**; deploy took 29 s (no ECS rollout). ECS services unchanged.
- **shared-infra-stack** (after Docker Desktop was restarted and its build
  cache pruned — the host disk was at 99 %): tenant API authorizer
  `python3.10`→`python3.12` with a new layer version (pins fixed:
  `boto3~=1.35`, powertools 2.43.1), updated in place — the
  `TenantApiAuthorizerArn` export value is unchanged; SES reputation alarms
  2→1; 30-day retention on the authorizer and API Gateway execution-log groups.
  Bundling 2.5 min, deploy 163 s. Post-deploy: bad-token probe → 401 (authorizer
  executes on 3.12), 28 `Allow` decisions from live traffic, init 0.8–1.1 s.
- **controlplane-stack:** 30-day retention on the SBT control-plane Lambdas,
  the DLQ processor and the AdminWeb build log group. Deploy 41 s (bundling
  ~7 min).
- **Account after Sprint 0:** 8 alarms (was 19), 3 dashboards (was 4), every
  EdForge-owned Lambda on `nodejs22.x` / `python3.12`, 5 stacks
  `UPDATE_COMPLETE`, ECS task definitions unchanged.
- **Authenticated identity smoke (operator-minted `internal-dev` tenant ID
  token, ~20:09 UTC):** 84 tests run, 81 passed. The three failures are
  pre-existing and unrelated to the sprint: two school-create tests send a
  fixture without the PABSON `emisSchoolCode` (rule since 2026-04-21; MIGRATION_PLAN
  F0.6), and `GET /tenants/lookup` gets the ALB's default 503 because the
  unauthenticated operations carry no `tenantPath` header for the single listener
  rule (F0.5). Every authorizer-gated module passed (users 20/20, sessions,
  security, tenants 3/4, RBAC 11/11).
- **Surfaced, not fixed (follow-ups in MIGRATION_PLAN §0):** the authorizer
  role grants `apigateway:GET` on an `execute-api:` ARN, so `GetApiKey` is
  `AccessDenied` on every cold container (caught; empty `usageIdentifierKey`;
  pre-existing since at least 2026-08-28; no route requires an API key). Ten CDK
  framework singleton Lambdas (LogRetention, AwsCustomResource, Provider,
  autoDeleteObjects, VpcRestrictDefaultSG) are still `nodejs20.x` — that runtime
  is set by `aws-cdk-lib` 2.195 and needs a library bump.

### 2026-09-03 — Cost redesign C0.2: dormant advanced template stack deleted — Green

- **Scope:** operations only, no code deploy. `tenant-template-stack-advanced`
  (a 2026-04-05 template, zero tenants, zero services) deleted from production via
  `scripts/operations/delete-advanced-template-stack.sh` (preflight → delete →
  verify), issued as the CDK deploy role because the deployer identity carries no
  direct `cloudformation:DeleteStack`.
- **Outcome:** auto-scaling group, its t3.micro and 30 GiB volume, the advanced
  ECS cluster and the `advanced` tenant-mapping row are gone. The advanced Cognito
  pool was retained by CloudFormation's `Retain` policy (empty, unprotected, free);
  console deletion by an operator with `cognito-idp:DeleteUserPool` is a follow-up.
- **Expected cost delta:** −$11.07/month (EC2-Instances and EBS lines). Next-day
  Cost Explorer check pending.
- **Follow-ups:** C0.1 (flag-gating the stack in `bin/`) must merge before any
  `cdk deploy --all`; see `docs/architecture/cost-redesign/MIGRATION_PLAN.md`.

### 2026-07-03 — Identity RBAC/ABAC Hardening + `defaultSchoolId` — Green

- **Scope:** Identity service image-only deploy for PRs #403-#409. No CDK deploy.
- **Pre-flight:** `@aibrains/shared-types@0.91.0` was published; CDK diff showed
  only the expected image SHA stamp for the deployed identity change. Pre-existing
  control-plane/AdminWeb drift was explicitly scoped out.
- **Runtime:** identity ECS rollout completed with one healthy task, no rollback,
  and clean Nest bootstrap.
- **Validation:** unauthenticated route probes returned 401; authenticated
  TenantAdmin smoke for `GET /users/me` returned `defaultSchoolId`; guarded staff,
  school, and session routes returned 200 for the admin smoke account.
- **Residual:** portal-account staff-read 403 was not live-smoked in that window;
  coverage existed in the StaffReadGuard unit matrix and `abac-conformance` CI.

### 2026-06-30 — Sprint A.5 Finance Grade Snapshot Backfill, Pilot Tenant — Green

- **Scope:** Operational DDB backfill for the real pilot tenant after a read-only
  reconciliation pass and explicit operator approval gate.
- **Result:** 26 rows scanned, resolved, and written; post-apply verification found
  zero remaining INVOICE/PAYMENT rows missing `gradeLevel`.
- **Safety:** temporary least-privilege IAM was simulator-verified before writes
  and revoked after verification; writes were additive-only and did not change
  invoice status, version, invoice number, or existing GSI state.
- **Closes:** Sprint A.5 pilot leg and issue #343's "< 50 rows -> dry-run + apply"
  branch.

### 2026-06-30 — Sprint A.5 Finance Grade Snapshot Backfill, Dev Tenant — Green

- **Scope:** Operational DDB backfill for the dev-pabson-primary finance dataset
  using the post-parallelization script from PR #348.
- **Result:** 691 rows scanned, resolved, and written; post-apply verification
  found zero remaining rows missing `gradeLevel`.
- **Safety:** the first apply attempt was blocked by missing `UpdateItem`
  permission and mutated zero rows. The operator then granted a temporary
  narrowly-scoped policy, simulator-verified it, reran apply, verified the result,
  and revoked the policy.
- **Follow-up:** a dedicated reusable finance-backfill IAM role remains preferable
  to one-off temporary grants.

### 2026-06-28 — Finance PermissionGuard Hardening + Async Job Framework — Green

- **Scope:** PR #338 (`PermissionGuard` school-scope hardening) and PR #339
  (finance async job framework + `GET /finance/jobs/:jobId`).
- **Deploy:** shared-infra-stack deployed the new API Gateway route; finance ECS
  rolled to the merged app code. Cosmetic tenant-template SHA-stamp drift and
  unrelated control-plane drift were skipped.
- **Validation:** finance task became healthy, Nest bootstrap was clean,
  `BulkOperationsModule` initialized, the jobs route mapped, and unauthenticated
  route probes returned 401 rather than API Gateway fallthrough.
- **Residual:** full auth-gated smoke required a fresh JWT after the original
  token expired.

### 2026-06-28 — Finance Bulk Ops Sprint C Phase 1 Backend — Green

- **Scope:** PR #337 backend Phase 1 for the operator-validated bulk invoice
  wizard flow; `@aibrains/shared-types@0.88.0` was published before deployment.
- **Deploy:** shared-infra-stack added grade-level query params plus the
  `/bulk-preview` route; tenant-template-stack-basic added GSI14 across BASIC
  tables and propagated the finance task-role IAM update; finance ECS rolled to
  the Phase 1 image.
- **Validation:** finance task was healthy, Nest bootstrap was clean, and the
  bulk-preview route mapped in the running container.
- **Residual:** authenticated bulk-preview smoke was operator-pending at the
  time of the entry.

### 2026-06-27 — Pilot Onboarding Previous-Dues Backend — Green After Hotfixes

- **Scope:** PR #330 previous-dues backend deployment, followed by two direct
  recovery hotfixes during the rollout window.
- **Deploy:** shared-infra-stack added the opening-balance route; finance ECS
  ultimately rolled cleanly after both dependency-injection hotfixes.
- **Incident summary:** two new images crash-looped during bootstrap because
  modules that locally provided shared services were missing newly-required
  providers. ECS circuit breaker kept the prior task definition live until the
  final image booted cleanly.
- **Validation:** route probe returned 401 after deployment, proving API Gateway
  and service routing were live; prod smoke later passed all 7 previous-dues
  lifecycle cases.
- **Follow-up:** the module-wiring invariant was expanded so modules that locally
  provide `StudentAccountsService` or `PermissionGuard` must also provide their
  full constructor dependency set.

### 2026-06-20 — Cognito To SES Cutover — Green

- **Scope:** SES Sprint 0-2 cutover of BASIC tenant Cognito email delivery from
  Cognito default sender to the verified SES identity.
- **Result:** production tenant pool `EmailConfiguration` used SES developer
  sending; independent Gmail and Outlook recipient flows passed SPF, DKIM, DMARC,
  and end-to-end onboarding validation.
- **Architecture note:** durable design and retrospective details moved to
  `docs/operations/ses-cognito-cutover-closeout.md`.
