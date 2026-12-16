# Self-serve sign-up and billing: storage design (#1958)

Status: design for review, 2026-12-16. Read from `origin/main` a20d12a. Extends `data-model-gsi-budget.md` (section 5 there is superseded by this document). No code or CDK change rides with it.
"NV" means not verified; the `@cdklabs/sbt-aws` package is not installed in this checkout, so what SBT's own tables allow is NV.

## 1. Decisions

1. **A new small platform table, `edforge-platform-basic`, in `controlplane-stack`.** It holds sign-up requests, abuse counters, entitlements, the usage meter and (later) plan invoices. It is not one of the three service tables and not an SBT table.
2. **Entitlements leave the tenant's own partition.** Verified today: `PATCH /tenants/:tenantId` is open to a `TenantAdmin` of that tenant and writes `status` (`tenants.service.ts:142`) and merges `features` (`:481`) on the `METADATA` row. So a school can already flip its own status. Plan, trial and cap fields must not go on that row.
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

Active students: the job counts enrolled, non-withdrawn students per tenant. The count query against the academics table is NV; read the enrollment entity and its indexes before building, and measure the read cost on a tenant of about 1,000 students. The snapshot is what the quota reads. Enrollment create checks the snapshot, and only when it is within 10 percent of the cap does it confirm with a live count before refusing.

### 3.3 Plan invoice (tenant-readable, provisional)

`pk = {tenantId}`, `sk = INVOICE#{yyyy-mm}#{invoiceId}`. Amounts in whole paisa. `gsi1pk = PLAN_INVOICE#{status}`, `gsi1sk = {dueDate}#{tenantId}#{invoiceId}` for the "who owes" sweep.

Number sequence: `pk = PLATFORM#SEQ`, `sk = INVOICE#{fiscalYear}`, atomic `ADD` in the same transaction as the invoice put.

**Deferred.** #1860 says the owner approves the design before any build, and the owner has not decided the platform invoice home. This shape is a sketch to keep the keys from colliding; do not build it.

### 3.4 Sign-up request (platform only)

`pk = SIGNUP#{requestId}`, `sk = REQUEST`, `ttl` = 30 days after a terminal state.

| Field | Meaning |
|---|---|
| `status` | `pending_verify`, `pending_approval`, `approved`, `rejected`, `expired`, `provisioned` |
| `schoolName`, `country`, `archetype` | as the provisioner needs them (`normalizeArchetype`) |
| `contactEmail` | needed to send the invite; removed from this row once the tenant is provisioned |
| `tenantId`, `registrationId` | set at approval |
| `ipHash` | HMAC of the source address, key from a secret; never the raw address |
| `createdAt`, `verifiedAt`, `decidedAt`, `decidedBy` | |

`gsi1pk = SIGNUP#{status}`, `gsi1sk = {createdAt}#{requestId}`. This one index serves the owner's approval list and the expiry sweep.

Child rows in the same partition: `pk = SIGNUP#{requestId}`, `sk = VERIFY#{tokenHash}`, `ttl` 24 hours. Only the hash of the e-mail verification token is stored.

### 3.5 Locks, counters and caps (platform only)

| Row | `pk` / `sk` | Rule |
|---|---|---|
| Open sign-up per e-mail | `LOCK#email#{sha256(normalizedEmail)}` / `LOCK` | `attribute_not_exists`; `ttl` set when the request ends, so a rejected school can try again later |
| One tenant per school registration number | `LOCK#reg#{normalizedRegNo}` / `LOCK` | `attribute_not_exists`; no TTL while the tenant exists. The registration number field is NV; confirm what a school actually has (PAN or a CEHRD code) |
| Per-IP window | `RATE#ip#{ipHash}#{yyyy-mm-dd-hh}` / `COUNT` | conditional `ADD`, refuse above the limit, `ttl` 2 hours |
| Per-e-mail window | `RATE#email#{hash}#{yyyy-mm-dd}` / `COUNT` | same, `ttl` 2 days |
| Live trial cap | `PLATFORM#CAPS` / `TRIALS` | `{ trials, trialCap, schools, schoolCap }`; approval does one conditional `ADD` while `trials < trialCap`, in the same transaction as the status change |
| Audit | `{tenantId}` or `SIGNUP#{id}` / `AUDIT#{ts}#{id}` | one row per plan or sign-up transition; no index |

Uniqueness comes from the lock items, never from the GSI (the existing symbol-number and agreement locks are the precedent). The caps row is one hot item, which is fine: sign-ups are a few a day, and the cap exists to hold that number down.

Not stored: the disposable-e-mail list (a static list shipped with the function) and the CAPTCHA secret (a secret, not a row).

## 4. Flows

**Sign-up.** Public function checks the CAPTCHA, then in one transaction: puts the request (`pending_verify`), puts the e-mail lock, increments the IP and e-mail windows. A verified e-mail moves it to `pending_approval` (owner tap, optional per #1958) or straight to `approved`. Approval, in one transaction, assigns the tenant id, increments the trial counter, writes the `PLAN` row (`lifecycleState = trial`, `trialEndsOn` = start + 60 days), and sets the status.

**Hand-off to provisioning.** Today provisioning starts from `POST /tenants` on the control-plane API, which is behind the system-admin pool; the provisioner reacts to `sbt_aws_onboardingRequest`. A public sign-up has no admin token. **Open question 1** below. Either way the existing provisioner and seeder run unchanged, and the seeder stops being the source of plan state.

**Daily job.** Writes the `USAGE` row, advances `lifecycleState` by the dates in the `PLAN` row (trial to overdue, overdue to readonly), and keeps the sweep keys in step.

**Enforcement.** Tenant services read `{tenantId}/PLAN` with `GetItem` and cache it for 60 seconds per warm environment. `readonly` rejects writes with one error code; `suspended` rejects everything but login and the invoice screen. The cache means a state change takes up to a minute to bite, which is acceptable for billing.

## 5. Existing fields that must change

- `METADATA.status` stays as the operator-facing lifecycle label but stops being an entitlement. Whether `updateDto.status` stays writable by `TenantAdmin` is a product call; it must not gate anything.
- `METADATA.features`, `limits`, `trialStartDate`, `trialEndDate`, `subscription*` exist on the `Tenant` entity (`tenant.entity.ts`) and the seeder writes `features` from `DEFAULT_FEATURES.BASIC`. They become display copies. Nothing may read them to decide access.
- The seeder keeps writing `status: 'active'`; sign-up tenants get `trial` through the plan row, not this field.

## 6. IAM and deploy order

| Principal | Rights on `edforge-platform-basic` |
|---|---|
| Tenant-scoped service roles (identity, academics, finance) | `GetItem`, `Query` on the table ARN only, `LeadingKeys = ${aws:PrincipalTag/tenant}`; no `index/*` |
| Sign-up function | read and write `SIGNUP#`, `LOCK#`, `RATE#`, `PLATFORM#CAPS`; no tenant partitions except creating the `PLAN` row at approval |
| Provisioner | write the `PLAN` row; read `SIGNUP#` |
| Daily job | read and write tenant `PLAN` and `USAGE` rows, `index/GSI1` query |
| Billing job (#1860, later) | invoice rows and the sequence row |

Every principal gets its own statement; none gets `dynamodb:*`.

Order (CLAUDE.md change-to-deploy matrix): (1) `controlplane-stack` creates the table and the platform-role grants. (2) `tenant-template-stack-basic` adds the tenant-role read statement and the table-name environment variable in `service-info.txt`. (3) Service code that reads the plan ships with that stack. The `cdk diff` for step 2 must show the IAM statement; per the cross-service trap, an empty diff means the grant is missing. Both steps are Tier 2 (new table, IAM). A `controlplane-stack` deploy rebuilds AdminWeb through CodePipeline, so run the bundle-init simulation first only if AdminWeb inputs changed; this change should not touch them.

## 7. Implementation slices

1. Platform table and its construct, with synth snapshot test (infra; Tier 2).
2. `PLAN` and `USAGE` read path in the identity service plus the 60-second cache and the readonly gate (service; module-wiring spec in the same PR).
3. Daily job: usage snapshot and lifecycle advance.
4. Sign-up function: CAPTCHA, locks, counters, verification, approval list.
5. Hand-off to the provisioner (blocked on open question 1).
6. Plan invoice (blocked on #1860 and #1952).

Slices 1 to 3 need no owner decision beyond approving the Tier 2 deploys. Slice 4 needs the CAPTCHA choice (a free one per #1974) and the quota requests (#1973).

## 8. Open questions

1. **Public sign-up hand-off (L1).** How does an unauthenticated sign-up reach the provisioner? Options: a machine client in the control-plane Cognito pool with a narrow scope that calls the existing `POST /tenants`; or the sign-up function puts the onboarding event on the SBT bus itself. The first keeps SBT's registration record; the second depends on how the registration service treats an event with no registration (NV, package not installed). I recommend the first.
2. **Registration number.** What identifier does a school have that can be locked for one-tenant-per-school (NV)?
3. **What "active student" means** for the cap and the invoice, and whether a withdrawn-then-readmitted student counts twice in a year (#1952).
4. **Who may change `METADATA.status`** after this change (section 5).
