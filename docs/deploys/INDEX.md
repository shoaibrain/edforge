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
