# Self-serve sign-up and billing: storage design (#1958)

Status: design for review, 2026-12-16. Read from `origin/main` a20d12a. Extends `data-model-gsi-budget.md` (section 5 there is superseded by this document). No code or CDK change rides with it.
"NV" means not verified; the `@cdklabs/sbt-aws` package is not installed in this checkout, so what SBT's own tables allow is NV.

## 1. Decisions

1. **A new small platform table, `edforge-platform-basic`, in `controlplane-stack`.** It holds sign-up requests, abuse counters, entitlements, the usage meter and (later) plan invoices. It is not one of the three service tables and not an SBT table.
2. **Entitlements leave the tenant's own partition.** Verified today: `PATCH /tenants/:tenantId` is open to a `TenantAdmin` of that tenant and writes `status` (`tenants.service.ts:142`) on its own `METADATA` row. This is **latent, not a live bypass**: nothing reads `METADATA.status` to decide access (the only readers map it into the response, `:93` and `:569`), and `features` on that path is the school's own workspace toggle. It becomes a bypass the day anything reads `status` for access. Plan, trial and cap fields therefore must not go on that row, and the `status` write is closed in the next identity change, before slice 2: drop the branch from `updateTenant`, or make `status` an `immutableField` in `updateTenantSchema` (a shared-types bump, so serialise it after 0.122.0), with a spec that a `TenantAdmin` PATCH carrying `status` is refused. The tenant frontend does not call `updateTenant`, so refusing the field breaks nothing.
3. **Tenants read their entitlement but cannot write it.** One IAM statement on the platform table gives the tenant-scoped service roles `GetItem` and `Query` only, with the same `LeadingKeys = ${aws:PrincipalTag/tenant}` condition as the service tables, and no index access.
4. **No new GSI on the three service tables.** The platform table is created with its one GSI at creation time, which DynamoDB allows.
5. **Platform rows are never reachable with tenant credentials.** Their partition keys do not equal a tenant id, so the `LeadingKeys` condition excludes them.

Why not the SBT tables: they are SBT-managed (tenant details, registration), the schema and indexes are not ours, and a tenant-readable entitlement read there would need a new grant to a table we cannot shape. Whether SBT's tenant record can carry custom attributes is NV; it does not change the decision, because the abuse counters and locks need a table we own either way.

## 2. The table

`edforge-platform-basic` (literal name, like `edforge-identity-basic`, so no cross-stack export is created; see the CLAUDE.md export trap).

| Property | Value |
|---|---|
| Billing | `PAY_PER_REQUEST`; no idle cost |
| Keys | `pk` (string), `sk` (string) |
| TTL | `ttl` |
| PITR | on |
| Removal | `RETAIN`, deletion protection on prod (`isProdAccount()`), as the service tables |
| GSI | **`GSI1`**: `gsi1pk` / `gsi1sk`, projection ALL, created with the table |
| Stack | `controlplane-stack` (the provisioner, sign-up and billing functions live there) |

Tenant-readable rows use the **bare tenant id** as `pk` (the partition-key convention in CLAUDE.md). Platform rows use a `pk` that starts with a prefix no tenant id can have.

## 3. Row types

### 3.1 Tenant plan (tenant-readable)

`pk = {tenantId}`, `sk = PLAN`. One item per tenant.

| Field | Meaning |
|---|---|
| `planCode` | `FREE_TRIAL`, `FREE`, `PAID` (names are provisional until #1952 sets price) |
| `lifecycleState` | `trial`, `active`, `overdue`, `readonly`, `suspended` |
| `trialStartsOn`, `trialEndsOn` | local dates (Nepal day), `YYYY-MM-DD` |
| `activeStudentCap` | integer; 50 on the free tier (hypothesis in #1958) |
| `readonlyFrom` | date the tenant becomes read-only if still unpaid |
| `version`, `updatedAt`, `updatedBy`, `source` | optimistic lock and who changed it (`system`, `owner:<role>`) |

`gsi1pk = LIFECYCLE#{trial|overdue}`, `gsi1sk = {dueDate}#{tenantId}`, set only while the state needs a daily check and removed when it clears. This is the cross-tenant sweep that section 5 of the budget put on GSI15; it moves here so the service tables stay untouched.

Every transition is a conditional `UpdateItem` on `version` and writes an audit row (3.5). Only platform roles hold write rights (section 6).

### 3.2 Usage meter (tenant-readable)

`pk = {tenantId}`, `sk = USAGE#{yyyy-mm-dd}`, `ttl` 400 days.

Written **once a day by a job**, never per request: `activeStudents`, `storageBytes`, `messages`, `requests`. Request counts come from API Gateway metrics or access logs. An `ADD` on every API request would double the write cost per call and put a tenant's whole traffic on one item.

**Proposed change to the counter below, pending review (found while building slice 3).** Enrollment status changes in at least five places in academics: `enrollment.service` (create, import, withdraw, transfer), `exit-association`, `promotion-commit` (bulk), `student-merge` and `students.service`. An atomic `ADD` on each is five transactional edits to the pilot's most sensitive flow, with drift if one is missed. Instead, recompute the count nightly **inside the tenant's own context**: an academics job per tenant, run with the tenant-scoped job session (`getClientForJob`), reuses the existing single definition of "enrolled" (`summariseEnrollments`, CORE-12.B01), counts distinct students, and writes one `USAGE_SNAPSHOT#active-students` item in the tenant's own partition. No enrollment write path changes, so nothing touches the pilot, and the platform never reads student rows. The platform daily job then does one `GetItem` per tenant on that snapshot item; that needs a platform-role `GetItem` (no `Query`, no `Scan`) on the academics table, which is a Tier 2 IAM line the owner must approve, because IAM cannot restrict a grant to one sort key. If the owner would rather not grant that, the academics job can instead emit the number as an event for the platform to consume. The daily snapshot is all the quota needs, since the plan reads the latest day anyway.

**Definition of an active student (decision).**
- **Who counts (as built, `active-students.ts`):** one count per student id per tenant, taken from the student's most recent enrollment row (latest entry date; an active status wins a tie). The student counts when that row is `enrolled`, `active` or `suspended`. Not counted: `pending`, `provisional`, `withdrawn`, `transferred`, `graduated`, `expelled`, `completed`, and test records. A readmitted student has two rows but counts once. The school dashboard's `summariseEnrollments` is a narrower per-school, per-year count and is not yet unified with this function.
- **For the free-tier cap:** the latest daily snapshot. New enrollments are refused above the cap.
- **For the invoice:** the **peak daily snapshot** in the billing year, not a running total of everyone who ever enrolled. A student who is withdrawn and later readmitted is the same student id and never counts twice; a student who left in term one and one who joined in term three are never added together, because only one day's count is taken.
- **Why peak:** it is easy to explain to a principal ("the most students you had enrolled on any one day"), cannot be reduced by withdrawing students just before a snapshot, and double counts nothing. Its weakness is a one-day spike from a bad bulk import or duplicates; the owner reviews every invoice before it is issued (#1860: owner approves the design and marks payments), and the school can correct duplicates and test records first.
- **Not chosen:** the count on one billing date (a school could time its withdrawals), and a count of every student enrolled at any point in the year (it double counts churn and charges for students present a single day).

 in the tenant's own partition, an atomic `ADD` on enrollment create and withdraw. The daily job reads that one item per tenant and copies it into the `USAGE` row. The job must not read tenant academics rows: that would give a platform role read access to every tenant's student data (personal data, Red Line 2 territory). Drift is reconciled periodically by a job running with tenant-scoped credentials. The counter item's key and where enrollment create and withdraw can maintain it atomically are NV; read the enrollment service before building. Enrollment create checks the snapshot against the cap.

### 3.3 Plan invoice (tenant-readable, built for #1860)

A school is billed yearly, in arrears, for the **peak** daily active-student snapshot of its billing year (3.2), in whole rupees. There is no payment gateway: payments arrive by cash, bank transfer or cheque and the owner records them. Code: `lambda/plan-billing.ts` (rules and owner actions), the plan clock (nightly draft), `scripts/billing/invoices.ts` (owner CLI).

| Row | `pk` / `sk` | Fields |
|---|---|---|
| Billing year | `{tenantId}` / `BILLING` | `periodStartsOn`, `periodEndsOn` (exclusive, one calendar year), `version`; `gsi1pk = BILLING#due`, `gsi1sk = {periodEndsOn}#{tenantId}`. Exists only for a school on the paid plan. |
| Invoice | `{tenantId}` / `INVOICE#{periodStartsOn}` | `status` (`draft`, `issued`, `paid`, `void`), `currency = NPR`, the period, `peakActiveStudents`, `peakOn`, `snapshotDays`, `periodDays`, `coverageComplete`, `freeStudents`, `billableStudents`, `pricePerStudentNpr`, `amountNpr` (whole rupees); after issue `invoiceNumber`, `fiscalYear`, `issuedOn`, `dueOn`; after payment `paidOn`, `paymentMethod`, `paymentReference`; after void `voidReason`. `gsi1pk = PLAN_INVOICE#draft` (`gsi1sk = {draftedOn}#{tenantId}`) or `PLAN_INVOICE#issued` (`gsi1sk = {dueOn}#{tenantId}#{sk}`); removed when paid or void. One invoice per billing year: the key is the year's start. |
| Number sequence | `PLATFORM#SEQ` / `INVOICE#{fiscalYear}` | `next`. Moved only in the same transaction as the issue, so numbers have no gaps: `EF/2083-84/0001`. The fiscal year starts on 1 Shrawan. |

Flow:
1. **Upgrade** (owner, `invoices.ts upgrade`): the `PLAN` row becomes `PAID`, `active`, with no `activeStudentCap` and no trial sweep keys; the `BILLING` row starts the first year today, or on `trialEndsOn` when the school is still in its trial (the trial stays free).
2. **Draft** (plan clock, nightly): for each `BILLING#due` row whose year has ended, read that year's `USAGE#{day}` rows, take the highest day, subtract `PLAN_FREE_STUDENTS`, multiply by `PLAN_PRICE_PER_STUDENT_NPR`. One transaction puts the draft, moves the billing row to the next year and writes an audit row. A fully counted year at or under the free students closes with an audit row and no invoice; a partly counted one (below) is drafted at 0 instead, because its partial peak may hide a real peak above the free students: the owner checks the count and either states the real peak with `invoices.ts amend --peak N --reason` (never below the counted peak; the amount is recomputed, the draft counts as covered and an audit row records both peaks) or voids it if the school stayed free (a 0 draft cannot be issued). `amend` corrects a positive draft whose partial peak is too low the same way. A year with no snapshot at all is a failure (the count job did not run) and stays due. A year missing more than 7 daily snapshots is drafted with `coverageComplete: false` and an info line, and cannot be issued unless the owner passes `--accept-incomplete-coverage yes` (recorded on the audit row): its peak may be lower than the year's real peak. Snapshots expire after 400 days, so a year drafted more than about 35 days after it ends (the price set late, or several years caught up at once) is always flagged this way.
   The usage meter keys snapshots by the UTC day of the count's `asOf`, while billing years run on Nepal days. An edge day can fall in the neighbouring year; a peak is one day's count, so the count itself never shifts.
3. **Issue** (owner, after review): assigns the number and `dueOn` (30 days by default). Nothing reaches the school before this.
4. **Mark paid** or **void** (owner): void needs a reason; an issued invoice keeps its number when voided.

Every owner action is a conditional transaction with an `AUDIT#` row (`by = owner:{short name}`, never an e-mail address).

Configuration (owner decision #1952): `CDK_PARAM_PLAN_PRICE_PER_STUDENT_NPR` (whole rupees per billable student per year) and `CDK_PARAM_PLAN_FREE_STUDENTS` (students a paid school is not charged for, default 0). With no price, no invoice is drafted: the ended year stays due, the clock logs one info line and does not fail. The first run after the price is set drafts it; if that is more than about 35 days after the year ended, the oldest snapshots have expired and the draft is flagged as incomplete (step 2).

Not built, owner product calls: moving a school to `overdue` / `readonly` for an unpaid invoice (the plan clock's read-only branch stays idle), VAT on the invoice, a downgrade path, notices to the school, and the tenant-facing invoice screen.

Rights: the plan clock gains `Query` on the table, scoped by `LeadingKeys` to tenant ids, to read a school's snapshots; its existing tenant-scoped write covers the billing, invoice and audit rows. It never touches `PLATFORM#SEQ`. The owner CLI runs with an operator profile.

### 3.3a Terms consent (tenant-readable)

`pk = {tenantId}`, `sk = CONSENT#terms#{termsVersion}`. Written once by the sign-up result consumer in the `provisioned` transaction (`attribute_not_exists(pk)`), copied from the request row, which expires 30 days after it ends. Fields: `termsVersion`, `acceptedAt` (server time of the sign-up request, never a client time), `ipPrefix` (the request IP's /24 for IPv4 or /48 for IPv6, never the address), `signupId`, `source = signup`. No e-mail. The request row carries the same three values as `termsVersion`, `termsAcceptedAt` and `termsIpPrefix`; a sign-up without `acceptTerms` and an allowlisted `termsVersion` (`ACCEPTED_TERMS_VERSIONS` in `signup-core.ts`) is refused. Nothing reaches tenant `METADATA`.

### 3.4 Sign-up request (platform only)

`pk = SIGNUP#{requestId}`, `sk = REQUEST`. `ttl` is set to 30 days at creation so an abandoned, unverified request expires; it is removed when the e-mail is verified (an owner-pending GENERIC request must not vanish) and set again, to 30 days, when the request reaches `provisioned` or `failed`. The e-mail lock follows the same rule.

| Field | Meaning |
|---|---|
| `status` | `pending_verify` (e-mail not yet confirmed), `pending_approval` (GENERIC school, e-mail confirmed, owner has not approved), `approved` (cleared to provision: PABSON with its IEMIS lock on e-mail confirmation, GENERIC on owner approval; `approvedAt` is set and `SignupApproved` is emitted at this transition only), `provisioned`, `failed` (provisioner refused or failed; the school lock stays), plus `rejected` and `expired` for owner rejection and the expiry sweep. `verifiedAt` is set when the e-mail is confirmed. `schoolName`, `contactEmail`, `country`, `archetype` and `emisSchoolCode` are read by the provisioner from this row. `tenantId` is assigned by SBT when the provisioner registers the tenant (`POST /tenant-registrations`, with `signupId` in the tenant data) and stored on the row by the result consumer from `sbt_aws_provisionSuccess`, which also writes the `{tenantId}/PLAN` trial row. |
| `schoolName`, `country`, `archetype` | as the provisioner needs them (`normalizeArchetype`) |
| `contactEmail` | needed to send the invite; removed from this row once the tenant is provisioned |
| `tenantId` | assigned by SBT at registration; stored here by the result consumer when the tenant is provisioned. A re-delivered `SignupApproved` finds the tenant by the `signupId` on its SBT record and registers nothing |
| `ipHash` | HMAC of the source address, key from a secret; never the raw address |
| `createdAt`, `verifiedAt`, `approvedAt`, `rejectedAt`, `rejectedReason` | who decided is on the `AUDIT#` rows |

`gsi1pk = SIGNUP#{status}`, `gsi1sk = {createdAt}#{requestId}`, rewritten to `{approvedAt}#{requestId}` when the request becomes `approved`, so the re-emit sweep ages a request from its approval. This one index serves the owner's approval list and the expiry sweep.

Child rows in the same partition: `pk = SIGNUP#{requestId}`, `sk = VERIFY#{tokenHash}`, `ttl` 24 hours. Only the hash of the e-mail verification token is stored.

### 3.5 Locks, counters and caps (platform only)

| Row | `pk` / `sk` | Rule |
|---|---|---|
| Open sign-up per e-mail | `LOCK#email#{sha256(normalizedEmail)}` / `LOCK` | `attribute_not_exists`; `ttl` set when the request ends, so a rejected school can try again later |
| One tenant per school IEMIS code | `LOCK#emis#{emisSchoolCode}` / `LOCK` | `attribute_not_exists`; no TTL while the tenant exists. IEMIS code is the identifier for the PABSON archetype (owner, 2026-12-16). The existing School-row uniqueness (GSI8, `emisSchoolCode`) only fires after a tenant exists, so this lock is what stops a second tenant for the same school at sign-up |
| Per-IP window | `RATE#ip#{ipHash}#{yyyy-mm-dd-hh}` / `COUNT` | conditional `ADD`, refuse above the limit, `ttl` 2 hours |
| Per-e-mail window | `RATE#email#{hash}#{yyyy-mm-dd}` / `COUNT` | same, `ttl` 2 days |
| Live trial cap | `PLATFORM#CAPS` / `TRIALS` | `{ trials, trialCap, schools, schoolCap }`; approval does one conditional `ADD` while `trials < trialCap`, in the same transaction as the status change |
| Audit | `{tenantId}` or `SIGNUP#{id}` / `AUDIT#{ts}#{id}` | one row per plan or sign-up transition; no index |

Uniqueness comes from the lock items, never from the GSI (the existing symbol-number and agreement locks are the precedent). The caps row is one hot item, which is fine: sign-ups are a few a day, and the cap exists to hold that number down.

Not stored: the disposable-e-mail list (a static list shipped with the function) and the CAPTCHA secret (a secret, not a row).

## 4. Flows

**Rule (owner, 2026-12-16): no onboarding and no provisioning of any resource until the e-mail is verified.** A request in `pending_verify` creates only the `SIGNUP#` request row, its verification token, the e-mail lock and the rate counters. No tenant id is assigned, no `PLAN` row is written, no trial counter moves, and nothing is put on the SBT bus or sent to the control-plane API until the verified state is reached. The provisioner is reached only by the `SignupApproved` event, and re-reads the row and refuses one whose status is not `approved` with recorded `verifiedAt` and `approvedAt`. A spec on the approval function asserts this.

**Sign-up.** Public function checks the CAPTCHA, then in one transaction: puts the request (`pending_verify`), puts the e-mail lock, increments the IP and e-mail windows. Confirming the e-mail, in one transaction, sets `approved` (PABSON, taking the IEMIS lock) or `pending_approval` (GENERIC, no automatic lock), increments the trial counter and records `verifiedAt`; `SignupApproved` goes on the bus once it commits (a sweep re-emits a row stuck in `approved`). A GENERIC school moves to `approved` when the owner approves. The provisioner (not the sign-up functions) assigns the tenant id; the result consumer then sets `provisioned` and writes the `PLAN` row (`lifecycleState = trial`, `trialEndsOn` = start + 60 days).

**Hand-off to provisioning.** Today provisioning starts from `POST /tenants` on the control-plane API, which is behind the system-admin pool; the provisioner reacts to `sbt_aws_onboardingRequest`. A public sign-up has no admin token. **Open question 1** below. Either way the existing provisioner and seeder run unchanged, and the seeder stops being the source of plan state.

**Daily job.** Writes the `USAGE` row, advances `lifecycleState` by the dates in the `PLAN` row (trial to overdue, overdue to readonly), and keeps the sweep keys in step.

**Enforcement.** Tenant services read `{tenantId}/PLAN` with `GetItem` and cache it for 60 seconds per warm environment. `readonly` refuses setup and new-module writes with one error code, but **payments, receipts and refunds stay allowed**, so an overdue school can still record parents' fee payments (the default; an owner product call). The check lives in one shared guard in `libs/auth` used by all three services, not in each controller, and the cross-tenant route suite (#1969) includes it so a route that skips it shows up. `suspended` rejects everything but login and the invoice screen. The cache means a state change takes up to a minute to bite, which is acceptable for billing.

## 5. Existing fields that must change

- `METADATA.status` stays as the operator-facing lifecycle label but stops being an entitlement. Whether `updateDto.status` stays writable by `TenantAdmin` is a product call; it must not gate anything.
- `METADATA.features`, `limits`, `trialStartDate`, `trialEndDate`, `subscription*` exist on the `Tenant` entity (`tenant.entity.ts`) and the seeder writes `features` from `DEFAULT_FEATURES.BASIC`. They become display copies. Nothing may read them to decide access.
- The seeder keeps writing `status: 'active'`; sign-up tenants get `trial` through the plan row, not this field.

## 6. IAM and deploy order

| Principal | Rights on `edforge-platform-basic` |
|---|---|
| Tenant-scoped service roles (identity, academics, finance) | `GetItem`, `Query` on the table ARN only, `LeadingKeys = ${aws:PrincipalTag/tenant}`; no `index/*` |
| Public sign-up function | read and write `SIGNUP#`, `LOCK#`, `RATE#` only. It is internet-facing, so it holds no right on tenant partitions or on `PLATFORM#CAPS` |
| Approval function (not public) | the approval transaction: tenant id, `PLATFORM#CAPS` increment, `PLAN` row, status change. May be the provisioner |
| Provisioner | write the `PLAN` row; read `SIGNUP#` |
| Daily job | read and write tenant `PLAN` and `USAGE` rows, `index/GSI1` query; reads the per-tenant student counter, never academics rows |
| Plan clock, billing step (#1860) | `Query` on tenant partitions (usage snapshots); writes billing, invoice and audit rows through its tenant-scoped write. The sequence row is written only by the owner CLI |

Every principal gets its own statement; none gets `dynamodb:*`. The tenant-role statement must be written exactly like the service-table one: `ForAllValues:StringEquals` on `dynamodb:LeadingKeys` with `${aws:PrincipalTag/tenant}`, actions `GetItem` and `Query`, table ARN only. A synth snapshot test asserts the statement, because an empty `tenant-template-stack-basic` diff would hide a missing grant.

Order (CLAUDE.md change-to-deploy matrix): (1) `controlplane-stack` creates the table and the platform-role grants. (2) `tenant-template-stack-basic` adds the tenant-role read statement and the table-name environment variable in `service-info.txt`. (3) Service code that reads the plan ships with that stack. The `cdk diff` for step 2 must show the IAM statement; per the cross-service trap, an empty diff means the grant is missing. Both steps are Tier 2 (new table, IAM). A `controlplane-stack` deploy rebuilds AdminWeb through CodePipeline, so run the bundle-init simulation first only if AdminWeb inputs changed; this change should not touch them.

## 7. Implementation slices

1. Platform table and its construct, with synth snapshot test (infra; Tier 2).
2. `PLAN` and `USAGE` read path in the identity service plus the 60-second cache and the readonly gate (service; module-wiring spec in the same PR).
3. Daily job: usage snapshot and lifecycle advance.
4. Sign-up function: CAPTCHA, locks, counters, verification, approval list.
5. Hand-off to the provisioner (blocked on open question 1).
6. Plan invoice (#1860): built, dormant until the price is configured (#1952). See 3.3.

Slices 1 to 3 need no owner decision beyond approving the Tier 2 deploys. Slice 4 needs the CAPTCHA choice (a free one per #1974) and the quota requests (#1973).

## 8. Open questions

1. **Public sign-up hand-off (L1).** The independent backend review agrees with the first option; the owner has not decided. Whichever option is chosen, it is reached only after e-mail verification (section 4 rule). How does an unauthenticated sign-up reach the provisioner? Options: a machine client in the control-plane Cognito pool with a narrow scope that calls the existing `POST /tenants`; or the sign-up function puts the onboarding event on the SBT bus itself. The first keeps SBT's registration record; the second depends on how the registration service treats an event with no registration (NV, package not installed). I recommend the first.
2. **Identifier for non-PABSON schools.** The owner set the IEMIS code as the unique, verifiable identifier for PABSON (the only archetype shipped). For a `GENERIC` school with no IEMIS code there is no equivalent; until one is chosen, `GENERIC` sign-ups go to owner approval with no automatic uniqueness lock. Whether the code is also verified against CEHRD's list at sign-up is not decided.
3. **Decided (owner delegated, 2026-12-16): what "active student" means.** See the definition in section 3.2. Price per student and the free-tier size stay with #1952.
4. **Who may change `METADATA.status`** after this change (section 5).

## 9. Switching sign-up on (slice 4b)

Nothing public exists until `CDK_PARAM_SIGNUP_ENABLED=true`. With it on, `controlplane-stack` also needs `CDK_PARAM_SIGNUP_ORIGIN` (the one origin allowed to call the API), `CDK_PARAM_SIGNUP_VERIFY_URL` (the page that reads `?id=&token=` from the e-mail and POSTs them to `/signup/verify`), `CDK_PARAM_SIGNUP_FROM` (a verified SES sender) and `CDK_PARAM_TURNSTILE_SECRET_ARN`; synth stops if one is missing.

Owner steps before the first real sign-up (none can be done by an agent):
1. Create the Turnstile site and put its secret key in Secrets Manager; give the ARN to the deploy.
2. Verify the SES sender and, if the account is still in the SES sandbox, request production access.
3. Seed `PLATFORM#CAPS` / `TRIALS` with `trialCap` (and `schoolCap`); until then every verification answers AT_CAPACITY.
4. Deploy `controlplane-stack`, then `analytics-stack`.

Reviewing GENERIC schools (no public route by design; the script invokes `edforge-signup-worker` and needs `lambda:InvokeFunction` on it):

- `npx tsx scripts/signup/review.ts list` lists verified sign-ups waiting for approval (GSI1, `SIGNUP#pending_approval`).
- `npx tsx scripts/signup/review.ts approve <signupId> --actor <name>` sets `approved`, takes a trial slot and emits `SignupApproved`.
- `npx tsx scripts/signup/review.ts reject <signupId> --actor <name> --reason "<why>"` sets `rejected` with `rejectedReason`, drops `contactEmail`, and starts the 30-day `ttl` on the request and on its own e-mail lock, so the address can sign up again later.

Each decision writes `SIGNUP#{id}` / `AUDIT#{at}#{approve|reject}` with `actor` (a short name, never an e-mail address), `action`, `at` and `reason`, in the same transaction as the status change. Audit rows carry no `ttl`.

Routes: `POST /signup` (202, then the mail), `POST /signup/resend` `{email, captchaToken}` (always 202 `{accepted:true}`; a sign-up still waiting for its e-mail gets a new link and the earlier one stops working; shares the rate counters), `POST /signup/verify` (200 with the status). Answers: 400 invalid input or CAPTCHA, 409 school already registered, 410 expired link, 429 rate limit (with `retryAfterSeconds`), 503 at capacity (from `POST /signup` the request is still saved and the mail sent). A PABSON school that confirms its e-mail with no trial slot free becomes `pending_approval`, the owner's waiting list, and takes its IEMIS lock and slot when the owner approves it. The e-mail lock can be taken over 24 hours after the sign-up and is kept 7 days so an expired link can be sent again. `POST /signup` needs only `schoolName`, `email`, `captchaToken` and the accepted terms: `archetype` defaults to GENERIC and `country` is optional. The verification mail's subject is `Confirm <school name>`. A repeated e-mail answers 202 like a new one. Throttle: 5 requests per second, burst 10, plus the per-IP and per-e-mail counters in section 3.

## 10. Trial clock and student quota (slice 3c, built)

**Plan row at provisioning.** The sign-up result consumer writes `{tenantId}/PLAN` with `planCode = FREE_TRIAL`, `lifecycleState = trial`, `trialStartsOn` (the Nepal day of provisioning), `trialEndsOn` (start + 60 days, the first day not in trial), `version = 1`, and the sweep keys `gsi1pk = LIFECYCLE#trial`, `gsi1sk = {trialEndsOn}#{tenantId}`. No `activeStudentCap` during the trial: it is a full trial. Shape: `lambda/plan-rows.ts`.

**Plan clock** (`edforge-plan-clock`, controlplane-stack, EventBridge Scheduler at 00:15 Asia/Kathmandu). Reads only GSI1:
- `LIFECYCLE#trial` with `gsi1sk < {tomorrow}`: the trial has ended. The row becomes `planCode = FREE`, `lifecycleState = active`, `activeStudentCap = {free-tier cap}`, `trialEndedOn`; the sweep keys are removed. Nothing is locked (quota-based freemium): the only effect is the student quota below. How paying changes the row belongs to the invoice slice (later).
- `LIFECYCLE#trial` with `gsi1sk` in the next 7 days and no `trialWarnedOn`: one `TrialEndingSoon` event, and `trialWarnedOn` is set so it goes out once.
- `LIFECYCLE#overdue` with `gsi1sk = {readonlyFrom}#{tenantId}` due: `readonly`. Nothing writes `overdue` until plan invoices exist, so this is idle.

Every transition is a conditional `UpdateItem` on the expected state and `version` (or on `version` being absent, for a row written before versions), with an `AUDIT#` row in the same transaction; a row changed in between is skipped, not overwritten. Each transition, and the trial warning, also puts an `OUTBOX#{at}#{id}` row in the tenant's partition in the same transaction (`gsi1pk = PLAN_OUTBOX`). Every run then drains the outbox (its own rows plus any left by an earlier failed emit) onto the SBT bus as `PlanLifecycleChanged` / `TrialEndingSoon` (source `edforge.plan-clock`) and deletes each row once the bus accepts it. A failed emit is retried by the next run; delivery is at least once, and each detail carries an `eventId` for deduplication. A run with any failure finishes the other tenants first and then fails, which is a term of `edforge-control-plane-functions-errors` (no new alarm).

**Configuration, not code.** The free-tier cap is `CDK_PARAM_FREE_TIER_STUDENT_CAP` (owner decision #1952). Unset, no trial ends: the trial keeps running and the run logs one info line (not a failure, so no alarm) while the size is still an open owner decision. `CDK_PARAM_TRIAL_WARNING_DAYS` overrides the 7-day warning. The price is not used here.

**Student cap on single enrollments.** The import check (#1939) refuses a bulk import that does not fit; the same gate (`StudentCapGate`, `libs/auth/src/student-cap.ts`) now also runs in `buildEnrollment`, the step every new enrollment, admission and re-enrollment passes, when the student is not active yet (a transfer moves an already counted student and is not checked). It reads `{tenantId}/PLAN` (`activeStudentCap`) and the newest `{tenantId}/USAGE#{day}` row with the tenant's own session and refuses with 403 `PLAN_STUDENT_CAP` when `snapshot + 1 > cap`. No cap, no snapshot yet, no bearer or a failed read allows. Per the decision the count is the latest daily snapshot, so students added since the last snapshot are not counted until the next one.
