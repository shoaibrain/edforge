# EdForge — Architecture

This document explains EdForge's runtime shape: the stacks it deploys, the
services that run inside them, how data and events flow between those
services, and the conventions that hold the codebase together. It is the
companion to [README.md](README.md) for evaluators, contributors, and
self-hosters.

> **Scope.** This document describes the V1 BASIC tier — the only tier that
> ships running today. V1 runs pooled multi-tenant workloads on pay-per-use
> AWS serverless primitives (Lambda, API Gateway, DynamoDB, Cognito,
> EventBridge, SQS) with zero fixed-cost NAT, ALB, NLB, ECS, or `rproxy`
> infrastructure.

---

## Bird's-eye view

EdForge is a **multi-tenant serverless SaaS** deployed into a single AWS
account per environment, with a **control plane** that manages tenants and an
**application plane** that runs each tenant's workloads. The two planes
communicate via Amazon EventBridge: SBT lifecycle events
(`sbt_aws_onboardingRequest`, `sbt_aws_provisionSuccess`, etc.) drive tenant
provisioning and deprovisioning.

```
                    ┌────────────────────────────────────────────────────┐
                    │                    CONTROL PLANE                    │
                    │                                                      │
                    │   ┌─────────────┐    ┌──────────────────────┐       │
                    │   │  AdminWeb   │ →  │  Control-Plane API   │       │
                    │   │  (S3 + CF)  │    │  (Lambda + SBT)      │       │
                    │   └─────────────┘    └──────────┬───────────┘       │
                    │                                  │                    │
                    │   ┌──────────────────┐    SBT EventBridge bus         │
                    │   │ System-admin     │    (onboarding, provision,     │
                    │   │ Cognito pool     │     deprovision, domain events)│
                    │   └──────────────────┘           │                    │
                    │   ┌──────────────────────────────┴──────────────┐    │
                    │   │ Tenant lifecycle Lambdas + tenant-seeder    │    │
                    │   │ (Cognito user/group, alert topic, DDB seed) │    │
                    │   └─────────────────────────────────────────────┘    │
                    └────────────────────────────────────┬─────────────────┘
                                                          │
                                                          ▼
        ┌──────────────────────────────────────────────────────────────────┐
        │                          APPLICATION PLANE                         │
        │                                                                     │
        │  ┌───────────────────────────────────────────────────────────┐     │
        │  │ Shared infrastructure (API-B)                             │     │
        │  │ • API Gateway REST API (TenantAPILambda)                  │     │
        │  │ • Python Lambda Authorizer (JWT + issuer verification)    │     │
        │  │ • Tenant-mapping DDB · SES identity · AdminWeb CloudFront │     │
        │  └──────────────────────────┬────────────────────────────────┘     │
        │                             │ stage-variable Lambda proxy          │
        │                             ▼                                      │
        │  ┌────────────────────── BASIC tier (pooled) ────────────────────┐ │
        │  │                                                                │ │
        │  │   AWS Lambda (Node.js 22, NestJS bundles + SQS workers)        │ │
        │  │     ├── identity   (HTTP + jobs/outbox + DDB table)            │ │
        │  │     ├── academics  (HTTP + SQS worker + reconcile + DDB table) │ │
        │  │     └── finance    (HTTP + SQS worker + schedules + DDB table) │ │
        │  │                                                                │ │
        │  │   Tenant Cognito pool, ABAC roles (TVM), post-auth trigger     │ │
        │  │   Service domain events → EventBridge → analytics + result     │ │
        │  └────────────────────────────────────────────────────────────────┘ │
        └──────────────────────────────────────────────────────────────────┘
```

Each tenant in `BASIC` is logically isolated by an ABAC partition key
(`aws:PrincipalTag/tenant`) enforced via DynamoDB `LeadingKeys` conditions on
shared single-table DynamoDB tables, served by pooled Lambda functions.

---

## CDK stack topology

The application is defined as five [AWS CDK](https://aws.amazon.com/cdk/)
stacks in `server/bin/ecs-saas-ref-template.ts` (plus a standalone
`edforge-deploy-runner` stack in `server/bin/deploy-runner.ts`). Explicit
`addDependency` calls enforce deploy ordering:

```
shared-infra-stack
   ├── API Gateway (TenantAPILambda / API-B, generated from
   │   server/lib/tenant-api-prod.json + server/lib/route-map.json)
   ├── Python Lambda Authorizer + shared Python layer
   ├── Tenant-mapping DDB table (RETAIN + prod deletion protection)
   ├── CloudFront distribution + S3 logs bucket for AdminWeb
   └── Optional SES sending identity + reputation alarms

controlplane-stack   (depends on shared-infra-stack)
   ├── System-admin Cognito user pool
   ├── SBT EventBus + Control Plane API (`@cdklabs/sbt-aws`)
   ├── EventDLQ sub-stack (poison-pill capture for EventBridge)
   ├── TenantLifecycleLambdas (provisioner + deprovisioner)
   ├── TenantSeederLambda (writes METADATA + SETTINGS rows to identity DDB)
   └── AdminWeb S3 source bucket + CodePipeline (builds `client/AdminWeb/`)

analytics-stack   (depends on controlplane-stack)
   ├── Write-path & read-path Lambdas (EventBridge fan-out + API-B queries)
   ├── Analytics DDB tables (RETAIN + prod deletion protection) + AggregatorDLQ
   ├── S3 buckets (pdf-assets, pdfs output, reports-staging, export, reporting-archive)
   └── Operator-alert SNS topic + CloudWatch dashboards/alarms

core-appplane-stack   (depends on analytics-stack)
   └── ProvisioningAlertTopic SNS topic (notified by lifecycle Lambdas)

tenant-template-stack-basic   (depends on shared-infra-stack and controlplane-stack)
   ├── Lambda HTTP services: identity, academics, finance (Node.js 22 bundles)
   ├── Async Lambdas: identity-jobs, academics-worker (SQS), finance-worker (SQS),
   │   finance-scheduled (EventBridge Scheduler), result-batch, reconcile jobs
   ├── Sharp Lambda layer (finance logo/PDF processing)
   ├── Per-service DynamoDB tables (RETAIN + PITR + prod deletion protection)
   ├── Tenant Cognito user pool + post-auth trigger Lambda
   ├── ABAC IAM roles (Token Vending Machine) + Secrets Manager internal keys
   └── CloudWatch alarms (held within the 10-alarm free-tier budget)
```

`scripts/deploy.sh` wraps `cdk deploy` with the guardrails the deploy ladder
expects: SHA stamping, log tee, `cdk-nag` toggle, `service-info.json`
regeneration from `server/service-info.txt`, and Lambda bundle compilation +
verification (`scripts/build-lambda.sh` + `scripts/ci/check-lambda-bundle.sh`).
Production deploys run on the in-account `edforge-deploy-runner` CodeBuild
project (`scripts/deploy-cloud.sh`).

---

## Backend services

Each core backend service is a [NestJS](https://nestjs.com/) application
bundled with esbuild into a Node.js 22 AWS Lambda package by
`scripts/build-lambda.sh` (`dist-lambda/<service>/index.js`) and invoked
directly by API Gateway (API-B) via stage-variable proxy integrations. There
are three core domain services (plus the `analytics` Lambdas in
`analytics-stack`):

### `identity`

The tenant boundary. Owns:

- **Users + roles** — Cognito-backed authentication; ABAC roles encoded in
  JWT claims; `RolesService` + `RoleAssignmentService` manage assignments.
  **One account per person per tenant, one tenant per person (V1):** the
  BASIC tier shares one Cognito pool with the email as the username, so an
  email address belongs to a single account in a single tenant. A duplicate
  is the same `409 EMAIL_IN_USE` whether the account is in this tenant or
  another, so no response reveals that an address is used elsewhere
  (POL-01, CORE-8.B11). Per-tenant usernames are a later change.
- **Schools** — each tenant has one or more schools; school profile,
  operator-chosen `enabledGradeLevels`, academic structure, and school
  branding live here (regional settings — currency, timezone, calendar,
  locale — are inherited from tenant `WorkspaceSettings` and cannot be
  overridden per school).
- **Workspace settings** — tenant-level settings (locale, calendar,
  currency, regional defaults) sourced from archetype + country defaults
  at provision time, mutable afterward at tenant-admin level.
- **EMIS codes** — opaque external identifiers (e.g., national reporting
  identifiers) attached to schools and credentials for regional reporting.
- **Branding** — tenant logo / colors / contact / PAN / VAT for invoice +
  receipt + admit-card rendering.
- **Audit log** — all identity-domain writes emit `*.{c,e,d}` events
  (`created`, `edited`, `deleted`) to EventBridge with the actor's claims.

### `academics`

The academic year. Owns:

- **Academic years + terms** — calendar shape, term boundaries.
- **Calendar** — sessions, holidays, grading periods, multi-day events
  (parent-teacher conferences, sports week, etc.).
- **Grade levels + courses** — Ed-Fi-aligned grade level descriptors
  (incl. archetype-specific extensions like `ECD/PPC` for early childhood
  in Nepal); courses extend the Ed-Fi course descriptor.
- **Exams + results** — exam subsystem (component-based, weighted), result
  cards (generated asynchronously by `result-batch` Lambda on
  `ExamStatusTransitioned` with `detail.toStatus === 'closed'`),
  grading policies, gradebook.
- **Enrolment** — student-section enrolments, SQS-backed IEMIS bulk imports
  (`academics-worker`).

### `finance`

The money. Owns:

- **Fee structures** — per-grade-level recurring fees, one-off charges.
- **Invoices** — auto-generated from fee structures, currency from tenant
  workspace settings (locked currency-from-tenant-settings).
- **Payments** — manual entry + receipt rendering; atomic
  `TransactWriteItems` over payment + invoice + ledger + billing-account.
- **Ledger** — per-school running balance; appended on every payment,
  void, refund.
- **Credit notes + refund requests** — non-cash adjustments with audit.
- **Scheduled timers & bulk PDFs** — EventBridge Scheduler (`finance-scheduled`)
  for recurring billing/overdue/sweep jobs and an SQS worker (`finance-worker`
  with the Sharp layer) for bulk invoice/receipt PDF exports.

### Request routing (API-B)

API Gateway (`TenantAPILambda`) routes each URL prefix directly to the
corresponding Lambda function (`identity`, `academics`, `finance`, or
`analytics`) using stage variables resolved from `server/lib/route-map.json`
and `server/lib/tenant-api-prod.json` via `npm run openapi:generate` (which
produces `server/lib/tenant-api-lambda.json`). There is no reverse proxy
container (`rproxy` was retired in Cost-Redesign Sprint 6).

---

## Data model

EdForge uses **DynamoDB single-table design per service**: every service
has one table whose primary key encodes the entity type and tenant ABAC
boundary. Cross-service writes never cross table boundaries (they go through
EventBridge or signed internal calls); a small set of explicitly granted,
tenant-bound read paths (such as `academics` `GetItem` on `edforge-identity-*`
and `finance` TVM-scoped reads via `applyFinanceDirectReadGrant` on
`edforge-identity-*` and `edforge-academics-*`) read another service's main
table directly under `dynamodb:LeadingKeys` ABAC enforcement.

### Tenant boundary on every key

Every item in every per-service table carries:

- A bare tenant UUID as the partition key (column-level; entity files
  describe the logical `TENANT#<tid>` notation, but the stored value is the
  bare UUID — trust the factory functions over file headers).
- A composite sort key encoding entity type + entity id, e.g.
  `SCHOOL#<schoolId>`, `USER#<userId>`, `INVOICE#<invoiceId>`.
- GSI projections for common access patterns (e.g., GSI1 for `SCHOOL`
  partitioned by tenant for listings).

### Settings inheritance

Tenant-wide settings live on `WorkspaceSettings` in the `identity` table.
School entities **must not override** regional settings (currency,
timezone, calendar, locale, number format, week start) — they are
inherited from the tenant. This rule is enforced by code review and by
the archetype-aware default-resolution in `ArchetypeDefaultsService`.

Archetype defaults override country defaults when both are set. Branching
on archetype, not country: `archetype === 'PABSON'` is the right check;
`country === 'NPL'` is not. The codebase scales to additional archetypes
by adding entries to `ArchetypeDefaults`, not by sprinkling country checks.

---

## Event flow

Domain mutations emit events to **Amazon EventBridge** with a consistent
envelope:

```
{
  source:        "edforge.<service>",                // edforge.identity, edforge.academics, ...
  detailType:    "<entity>.<verb>",                  // user.created, exam.scheduled, invoice.voided
  detail: {
    tenantId, schoolId, userId, ...,                 // ABAC + correlation
    actor: { sub, roles[], claims },                 // who did it
    before, after,                                   // optional diff payload
    correlationId,                                   // optional idempotency key
    ts
  }
}
```

Consumers fan out from the shared SBT EventBridge bus:

- **Analytics write-path Lambda** — projects domain events into the
  analytics DDB tables (with `AggregatorDLQ` in `analytics-stack`).
- **Alert SNS topics** — `OperatorAlertTopic` (`edforge-alerts-operator` in
  `analytics-stack`) receives CloudWatch service/analytics alarms;
  `ProvisioningAlertTopic` (`edforge-provisioning-alerts` in
  `core-appplane-stack`) receives tenant provisioning/deprovisioning
  refusals and failures from `TenantLifecycleLambdas`.
- **Tenant seeding** — `TenantSeederLambda` (`controlplane-stack`) listens
  for `sbt.application.plane` / `sbt_aws_provisionSuccess` and writes
  `METADATA` + `SETTINGS#WORKSPACE` rows into `edforge-identity-basic`.
- **Cross-service & batch consumers** — `result-batch` Lambda consumes
  `ExamStatusTransitioned` (`toStatus: 'closed'`); signed outbox events
  (`GuardianUnlinked`, `PortalAccessChanged`, `UserEmailChanged`) route
  between `academics` and `identity`.
- **Audit-log archival** — every audit event lands in an immutable
  log GSI partition for compliance.

The `controlplane-stack`'s `EventDLQ` sub-stack captures failed EventBridge
deliveries with a CloudWatch alarm on DLQ activity, while `analytics-stack`
and individual `tenant-template-stack-basic` consumers maintain their own
per-consumer DLQs.

---

## Identity and access (IAM)

The Platform Core epic (CORE-0 … CORE-13) settled how people, roles and
access work. This section is the map; the code paths are named so they can
be followed.

### Who a caller is

- **Sign-in.** One Cognito user pool serves all BASIC tenants. A user
  belongs to a tenant through the `custom:tenantId` claim and the
  tenant's Cognito group. The API Gateway authorizer checks the token, and
  can also check the tenant claim (`CDK_PARAM_AUTH_CLAIM_CHECK`). The
  services read the tenant only from the verified token, never from a
  request body.
- **Global role.** Each USER row carries one global role: `TenantAdmin` or
  `TenantUser`. A TenantAdmin cannot remove the last TenantAdmin who can
  sign in (`UsersService.assertAdminRemains`), and cannot deactivate their
  own account.
- **School roles.** Each school a user works at has a ROLE row,
  `USER#<userId>#ROLE#<schoolId>`.
  - The row is defined by `grants[]`, a list of
    `{ role, source, sourceId, grantedBy, grantedAt }`. The source is one
    of `admin`, `staff`, `guardian`, `student` or `legacy`.
  - `role` (the most senior) and `roles[]` are derived from the grants
    (`rolesFromGrants`). Each writer owns only its own grants, so a
    Teacher who is also a parent keeps both roles.
- **Role context.** A user with several roles picks one per request with
  the `X-Role-Context` header (`common/role-context.ts`).

### Who writes grants

| Source | Writer | Trigger |
|---|---|---|
| `staff` | `RoleSyncService.syncRoleAssignment` | a STAFF_ASSIGNMENT row created, changed or ended (the rows are the only source of a staff member's schools; the staff row's `schoolAssignments` is a copy) |
| `guardian` | identity jobs function | academics links a guardian (outbox `PROVISION_GUARDIAN_PORTAL`) or unlinks one (`GuardianUnlinked`) |
| `student` | `UsersService` (student account), called by academics with the internal key | an explicit student login (`POST /academics/students/:id/account`) |
| `admin` | `RolesService` | an admin grant, within `assertCanDelegate` |

Every grant change writes a people-audit row (`AUDIT#PEOPLE#…`), naming the
actor (a person, or `system:*`). The user timeline reads these rows
(`GET /users/:id/timeline`).

### What a role may read

- **Academics data scope.** Reads in academics resolve a scope
  (`DataScopeService`) and refuse anything outside it:
  - `school` for school-wide staff;
  - `section` for a Teacher's sections;
  - `student` for a guardian's linked children, read from the
    `GUARDIAN_LINK#<userId>#<studentId>` rows, and for a student's own
    record.
- **After a transfer.** The school a student left reads only the
  historical view (identity and its own enrollments).
- **Families.** Guardians may see their own family when that is turned on.
- **Staff records.** Reads go through `StaffReadScopeService`: school-wide
  roles see their schools' staff, and others see only themselves.
- **Writes.** A write binds the student to the school it names
  (`student-school-binding.ts`). Cross-service calls use the internal key
  together with a tenant claim.

### Account and access lifecycle

- **Accounts.** Accounts are invited, not handed a password
  (`inviteOnlyAccounts`). An invitation's history and the account status
  (`accountStatusOf`) are read, not guessed.
- **Staff lifecycle.** A staff status change (terminate, suspend, rehire)
  runs `StaffLifecycleService`. It ends the matching assignments and staff
  grants, ends sessions, demotes a TenantAdmin, and disables the login
  unless another grant remains. A transition with an effective date is
  scheduled through the identity outbox.
- **Revocation.** Revoking access revokes every session
  (`UsersService.revokeAccess`). All three services check the session on
  each request (`SessionRevocationGate`, `revoked-session.guard.ts`).
- **Portal access follows the student.** A transfer moves the guardians'
  and the student's grants to the new school. A withdrawal or graduation
  ends them when the POL-05 window closes (`portal-access-lifecycle.ts`).
- **Tenant lifecycle.** The control-plane provisioner creates the tenant
  admin, the group and the alert topic. The deprovisioner removes the
  group's users, users carrying the tenant's claim outside the group, the
  three service partitions, the tenant's analytics rows, the
  `tenants/<tid>/` objects and the topic. Both refuse a production tenant
  unless that is confirmed.

### Cross-service events

All of these events are signed with the shared job key (`signDetail`,
`JOB_CONTEXT_KEY`). Each one is written to an outbox in the same
transaction as the change it reports, then published by the outbox sweep;
a rejected publish is retried.

| Event | From → to | Effect |
|---|---|---|
| `GuardianUnlinked` | academics → identity jobs | ends that guardian grant |
| `PortalAccessChanged` | academics → identity jobs | grants the role at the new school, ends it at the old one |
| `StaffStatusChanged` | identity → bus | lets consumers follow staff status changes |
| `UserEmailChanged` | identity → academics worker | updates the guardian copies of a changed sign-in email |

### Integrity guards

- **Optimistic concurrency.** USER, ROLE, STAFF and STUDENT updates
  condition on the version they read, and return 409 `VERSION_CONFLICT`
  (flag `versionCheck`).
- **Opaque cursors.** Pagination cursors leave the services sealed
  (`OpaqueCursorInterceptor`, AES-256-GCM bound to the tenant, key
  `CURSOR_KEY`). A changed cursor, a raw one, or another tenant's is 400.
- **Normalised emails.** Emails are stored trimmed and lower-cased
  (`normaliseEmail`). A verified Cognito email change follows to the USER
  and STAFF rows and to guardian copies.
- **Complete reads.** Reads that must see every row page through the
  partition (`queryEveryPage`).

### Runtime flags

Tightenings ship behind `flag(service, key)` (`@app/common-utils`), read
from the SSM parameter `/edforge/core-flags/<service>`. The default is off.
`CORE_FLAGS_JSON` replaces SSM in local runs and tests. A flag is removed
once it has run `on` in production. The live flags are listed in the Core
implementation ledger on the epic tracker.

### Reconciliation and repair

- **Reconciliation.** `scripts/operations/core-iam-reconcile.ts` counts the
  drift that the audit found (R1–R6, R8, R12), read-only and without
  identifiers in its output.
- **Nightly run.** The reconcile function publishes one
  `ReconcileFindings` metric per check, plus an increase count
  (`core-reconcile/`).
- **Repairs.** Repairs work from a reviewed reconcile CSV, are dry runs by
  default, and need `--apply --confirm <tenant name>`:
  - `core-staff-lifecycle-repair.ts` (R3/R6);
  - `core-staff-assignment-repair.ts` (R8);
  - `core-role-grant-repair.ts` (collapsed role rows).

---

## Frontends

### AdminWeb (`client/AdminWeb/`)

The system-administrator portal. React + MUI, built with Create React App.

- Deployed via the `controlplane-stack` CodePipeline (S3 → CloudFront).
- **Requires every dependency to resolve from the npm registry** — npm
  workspace symlinks are invisible to CodeBuild. Any dependency that
  AdminWeb imports must be published (or made workspace-only and
  manually inlined). This constraint is unique to AdminWeb's StaticSite
  deploy model — backend services (resolved at local `nest build`) do
  not have it.
- Bundled with webpack via CRA, which is sensitive to `package.json`
  pin drift (see [Dependency pins](#dependency-pins-that-must-not-drift)
  below) — silent browser-bundle failures are a documented failure mode.

### Tenant-facing frontend

The tenant-facing web is a **separate repository** (module-federation host
+ per-domain MFEs) and is **not** in this repo today. Its public release
is planned as a follow-up. The backend services in this repo serve its
APIs; CORS origins must include the tenant frontend URL or requests fail.

---

## Shared libraries (`packages/`)

EdForge's npm-workspace packages are the cross-service contract.

| Package | Distribution | Consumers |
|---|---|---|
| `@aibrains/shared-types` | **Published to npm** (public) | Every service, every MFE, AdminWeb |
| `@aibrains/pdf-renderer` | Published to npm | finance (invoices/receipts), academics (admit cards/report cards) |
| `@edforge/edfi-ts-models` | Workspace + (optional) npm | TypeScript projections of Ed-Fi v6 JSON schemas |
| `@edforge/pilot-fixtures` | Workspace-only (private) | Synthetic demo data, parametric per archetype |
| `@edforge/tenant-settings-resolver` | Workspace-only (private) | analytics + finance (cached tenant settings read) |

**Rule of consumption**: anything AdminWeb imports must be in the
**`@aibrains/*` (published)** column. Workspace-only packages are fine for
backend services + Lambdas (which resolve symlinks locally during build),
but they will break the AdminWeb CodeBuild pipeline.

---

## Archetype model

EdForge builds for **archetypes** of school operations, not individual
schools or countries:

- `Tenant.archetype` is a first-class field, **write-once** at
  provisioning, immutable afterward. Field-governance enforces this.
- V1 archetype values: `'PABSON'` (the first shipped) and `'GENERIC'`.
  Reserved (type-only, not runtime-valid): `'CBSE_IN'`, `'NAIS_US'`,
  `'GEMS_UAE'`.
- Each archetype carries `ArchetypeDefaults`: locale, calendar system,
  currency, week-start, number format, grade-level catalog, allowed
  IEMIS code shapes, etc.
- Regional settings live **only** on `WorkspaceSettings` at the tenant
  level. Schools may not override them.

### Bikram Sambat calendar

The first archetype (`PABSON`) is a Nepal-aligned community-school
archetype, which means EdForge ships a [Bikram Sambat
↔ Gregorian](https://en.wikipedia.org/wiki/Vikram_Samvat) converter
([`packages/shared-types/src/utils/bikram-sambat.ts`](packages/shared-types/src/utils/bikram-sambat.ts), BS 2000–2090). The
analytics Lambda and the `BsDatePicker` UI component both depend on it.
**Do not build a second BS converter** — import from `@aibrains/shared-types`.

---

## Dependency pins that must not drift

A small number of package versions are pinned tighter than `^semver`
would suggest because a newer "compatible" release breaks a downstream
bundler or runtime. These pins are **load-bearing**, not paranoia.

### `zod` → `~3.24.4` (repo-wide)

zod `3.25+` ships a "v4 preview" via a circular ESM re-export through
`./v4/classic/external.js`. The re-export chain cannot be statically
analyzed by webpack (as used by AdminWeb's CRA build), and the runtime
symptom is silent and severe: a `TypeError` fires at module-init on the
AdminWeb bundle before React can call `createRoot` — the browser tab
stays white, and the HTML reveals nothing.

- All consumer `package.json` files use **`"~3.24.4"`** (tilde, patch
  range), not `"^3.x"`.
- The `@aibrains/shared-types` peerDependency is `">=3.22.0 <3.25.0"` —
  the `<3.25.0` upper bound is the bug-fence.
- Migration to zod v4 is a deliberate coordinated effort, gated on
  AdminWeb webpack compatibility and an end-to-end jsdom bundle-init
  simulation that catches silent module-init crashes.

### General rule — guard the bundle, not just the type-check

When any frontend-consumed package's dep graph shifts (`@aibrains/*`
publish, lockfile churn, `npm audit fix`), a clean `npm run build` of
AdminWeb is **not** sufficient evidence. webpack will build a bundle
that crashes at module init without producing any error in the build
output. The defensive check is a jsdom bundle-init simulation; before
the next AdminWeb publish you should be able to reproduce the
simulation locally.

---

## Local development

Backend services run locally against emulated AWS storage via
`server/docker-compose.local.yml`:

- **LocalStack** — emulates AWS APIs (EventBridge, Cognito, STS, IAM).
- **DynamoDB Local** — local table CRUD without network round-trips.
- **Services** — run directly with Node (`npm run dev:identity`,
  `npm run dev:academics`, or `npm run invoke:local`) rather than Docker
  service containers.

---

## Production deployment

EdForge deploys to a **single AWS account and region per environment**.
Production deploys execute inside the target AWS account via the
`edforge-deploy-runner` CodeBuild project (`scripts/deploy-cloud.sh`),
which runs mandatory `cdk diff` gates and pre/post health checks:

1. CDK bootstrap the target account / region (one-time per environment).
2. Store environment configuration (CORS origins, tenant frontend URL,
   system-admin email, etc.) in `server/.env.<profile>` or SSM Parameter Store.
3. Deploy the stacks in dependency order via `scripts/deploy.sh` (or
   `edforge-deploy-runner`):
   `shared-infra-stack` → `controlplane-stack` → `analytics-stack` →
   `core-appplane-stack` → `tenant-template-stack-basic`.
   The wrapper compiles and verifies the Lambda bundles for `identity`,
   `academics`, and `finance` plus the Sharp layer before synthesizing.
4. Provision the first tenant via the AdminWeb UI or `scripts/tenant/`.

Every CDK deploy requires `cdk diff` first with **0 stateful replacements**;
mutating an export that another stack imports must be staged in two passes.

Specifics of regions, account IDs, and per-environment settings are
**not** in this document — those live in operator-private configuration
files. The CDK code is parameterized so the same stack synthesizes for
any region or account given the right context values.

---

## Frontends, services, and CDK — where to look next

| Question | Read |
|---|---|
| What's the data model? | `packages/shared-types/src/` (Zod schemas + types) |
| How does archetype/locale work? | `packages/shared-types/src/archetype/` and `packages/shared-types/src/locale/` |
| How does identity work end-to-end? | `server/application/microservices/identity/src/` |
| What does the academic year look like? | `server/application/microservices/academics/src/` |
| How are stacks wired? | `server/bin/ecs-saas-ref-template.ts` (entry) + `server/lib/` (stack defs) |
| How is auth claims-mapped? | `server/application/libs/auth/` |
| How are events emitted? | look for `EventsService` or `eventBridge.putEvents` in each service |
| How does AdminWeb authenticate? | `client/AdminWeb/src/services/` + Amplify Cognito setup |
| Where are the PDF templates? | `packages/pdf-renderer/src/` |
| Where is the BS converter? | `packages/shared-types/src/utils/bikram-sambat.ts` |

---

## Acknowledgements

EdForge extends and re-deploys substantial work from the upstream
[`aws-samples/saas-reference-architecture-ecs`](https://github.com/aws-samples/saas-reference-architecture-ecs)
reference architecture (MIT-0) and the
[AWS SaaS Builder Toolkit](https://github.com/awslabs/sbt-aws). Without
those primitives the V1 control plane would not exist. See
[NOTICE](NOTICE) for the upstream attribution preserved with each
distribution.

The data model aligns to the [Ed-Fi Data Standard v6](https://www.ed-fi.org/)
maintained by the Ed-Fi Alliance.
