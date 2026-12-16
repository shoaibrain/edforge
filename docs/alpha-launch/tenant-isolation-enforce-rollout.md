# Enforcing the issuer check and the tenant claim check (#1970)

Both checks are already in the code. Nothing is enforced until the operator
sets two parameters and deploys. This page is the order to do it in. It changes
no behavior by itself. Prod values today were last recorded in
`docs/operations/finance-go-live-checklist.md` (rows for `AUTH_CLAIM_CHECK` and
`CDK_PARAM_AUTHORIZER_ISSUER_CHECK`); whether they changed since is not verified.

| Check | Where it runs | Parameter (operator `server/.env.<profile>`) | Default | Stack to deploy |
|---|---|---|---|---|
| Issuer and audience | API authorizer (`cognito_authorizer.py`) | `CDK_PARAM_AUTHORIZER_ISSUER_CHECK` = `warn` / `enforce` | `warn` | `shared-infra-stack` |
| Tenant in groups | every service (`libs/auth` `jwt.strategy.ts`) | `CDK_PARAM_AUTH_CLAIM_CHECK` = `off` / `warn` / `enforce` | `off` | `tenant-template-stack-basic` |

Neither parameter needs a change to `service-info.txt`, `ecs-dynamodb.ts` or the route files.

## What each check refuses

- **Issuer check, `enforce`:** a token whose issuer pool or app client is not in the SSM set under `/edforge/tenant-idp/`, or an access token, or a token with more than one audience. `warn` counts the same cases and lets them through.
- **Claim check, `enforce`:** a token whose `custom:tenantId` is not one of its `cognito:groups`, or that has no groups (401 from the service). `warn` counts them and lets them through.

## Preconditions that would turn `enforce` into an outage

1. **Issuer check:** the trusted set must be non-empty and loadable. With an empty or unreadable set, `enforce` refuses every token. The metric `AuthorizerTrustedSetMissing` (namespace `EdForge/Auth`) must be 0, and each pool and client in use must have a parameter under `/edforge/tenant-idp/`.
2. **Claim check:** every user must already be in a group named for their tenant id. The backfill is the identity-ops tenant-group script from FIN-1.7 (#702, dry run by default). Run it dry first and read the count of users without the group; the number for the pilot is not verified.

## Order (DR-026: off, warn, enforce, one flag at a time, test tenant first)

1. Nonprod account first (#1941). Never test enforcement against prod or the pilot first.
2. Set the issuer check to `warn` (already the default) and read `AuthorizerIssuerMismatch` (dimensions `Mode`, `Reason`) for the soak period. Required value before `enforce`: 0, and `AuthorizerTrustedSetMissing` 0.
3. Deploy `shared-infra-stack` with `enforce`. Smoke: a valid token passes, a token from a pool not in SSM gets 401.
4. Set the claim check to `warn`. Read `AuthClaimMismatch` (dimension `Reason`: `no-groups`, `tenant-not-in-groups`). Run the group backfill until it is 0.
5. Deploy `tenant-template-stack-basic` with `enforce`. Smoke: a normal sign-in works; a token whose groups were removed gets 401.
6. Repeat 2 to 5 on prod, one check per release slice, after the nonprod soak. Each is a Tier 2 step and needs the owner's explicit yes (DR-041, DR-026).

## Rollback

Set the parameter back (`warn` or `off`) and redeploy the same stack. No data changes.

## Watching it

Both metrics are written as embedded-metric log lines, so they show in CloudWatch metrics and Logs Insights with no new resource. No alarm exists for the two mismatch metrics: the account's alarm budget has no free slot (see the comment in `analytics-stack.ts`), and only `AuthorizerTrustedSetMissing` is folded into `edforge-analytics-functions-errors`. During the soak, read the metrics daily by hand or ask the owner whether to spend a slot.

## Preparing the trusted pool set (read-only, owner runs it)

The set is the parameters under `/edforge/tenant-idp/`, one per tenant-template stack, written by `identity-provider.ts` as `{ userPoolId, appClientId }`. Before the issuer check enforces, on each account:

1. List the parameters under the path and compare them with the pools and app clients that real users sign in with (the shared BASIC pool and its client today, plus any per-tenant pool once #1984 option A lands). Every pool in use needs one parameter; a pool with none would lock its users out under `enforce`.
2. Confirm `AuthorizerTrustedSetMissing` is 0 for the soak window, and that `AuthorizerIssuerMismatch` has no `Reason` for a pool you expected to be trusted.
3. When the provisioner starts creating a pool per tenant, its stack publishes the parameter in the same deploy, so a new tenant joins the set without an operator step. Nothing may be provisioned before the sign-up email is verified (owner rule, 2026-12-16).

## Preparing the tenant-group backfill (dry run is gated)

`scripts/operations/identity-backfill-tenant-groups.ts` adds the missing group membership and nothing else. Its header says not to run it, even as a dry run against a pool, until Sprint H (FIN-H.1, FIN-H.2) has landed and its forensic check is clean, because until then a user's own `custom:tenantId` cannot be trusted. Whether that check is clean is not verified here.

1. Owner confirms the Sprint H forensic check is clean for the account.
2. Dry run with `--user-pool-id`, `--region` and `--identity-table`, and read the counts: planned adds, `identity-mismatch` (claim names a tenant with no USER row, investigate each by hand) and `identity-unchecked` (never added).
3. `--apply` only after the owner approves it for that pool. The run log goes to `${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}`, never into the repository, and `--undo <run-log.json>` reverses exactly that run.
4. Repeat the dry run until it plans nothing, then start the claim check soak (order step 4).

## Production switch-to-enforce runbook

Each flip is Tier 2: it needs the owner's explicit yes, it rides the deploy ladder (nonprod first, `cdk diff`, then prod), and it goes out alone, not inside a larger release. Do the issuer check first and the claim check in a later release.

### Flip 1: issuer check to `enforce` (`shared-infra-stack`)

Before:

1. Trusted pool set: follow "Preparing the trusted pool set". Each pool and app client that real users sign in with has a parameter under `/edforge/tenant-idp/`.
2. Soak in `warn` for at least 7 days. During the soak, `AuthorizerIssuerMismatch` (namespace `EdForge/Auth`) and `AuthorizerTrustedSetMissing` must both stay at 0 for the whole window. Read them in Logs Insights on the authorizer's log group.
3. Nonprod: set `CDK_PARAM_AUTHORIZER_ISSUER_CHECK=enforce` in `server/.env.<nonprod profile>`, run `cdk diff shared-infra-stack`, and deploy with `scripts/deploy.sh`. The diff must show only the authorizer function's `IDP_DETAILS` environment changing, updated in place. A replaced authorizer function is a stop: a cross-stack export depends on it.

Flip:

4. Set `CDK_PARAM_AUTHORIZER_ISSUER_CHECK=enforce` in `server/.env.<prod profile>`, run `cdk diff shared-infra-stack` (same shape as nonprod), then `scripts/deploy.sh shared-infra-stack`.

Watch for the first hour, then daily for 3 days:

5. A sign-in on the internal test tenant loads the dashboard. A request with a token from another pool (for example the control-plane pool) gets 401.
6. `AuthorizerIssuerMismatch` with `Mode=enforce`: every point is a refused request. Any count above the background of stray tokens means a real pool is missing from the set. Roll back first, then investigate.
7. `AuthorizerTrustedSetMissing`: one point means the authorizer could not read the set and is refusing everyone. That is an outage, and `edforge-analytics-functions-errors` fires. Roll back at once.
8. API Gateway 4xx on the tenant API, compared with the previous day.

Rollback: set the value back to `warn` and redeploy `shared-infra-stack` (about 5 minutes; no data changes). Authorizer results are cached for 30 seconds, and the trusted set is cached for 5 minutes in a warm authorizer. Both clear on their own.

### Flip 2: claim check to `enforce` (`tenant-template-stack-basic`)

Before:

1. Sprint H forensic check confirmed clean by the owner, then the tenant-group backfill dry run plans nothing (see "Preparing the tenant-group backfill").
2. Set `CDK_PARAM_AUTH_CLAIM_CHECK=warn` and deploy `tenant-template-stack-basic` (nonprod, then prod). Soak for at least 7 days with `AuthClaimMismatch` at 0 (dimension `Reason`: `no-groups`, `tenant-not-in-groups`). Users are counted only when they make a request, so the soak must cover a full school week.
3. Every path that creates a Cognito user adds the tenant group in the same call sequence: `users.service.ts` `createUser`, `login-reissue.service.ts`, and the tenant provisioner (checked 2026-12-16). A new path that creates users without the group would lock those users out under `enforce`.
4. Nonprod: set `enforce`, run `cdk diff tenant-template-stack-basic` (only the three service functions' `AUTH_CLAIM_CHECK` environment changes), and deploy.

Flip:

5. Set `CDK_PARAM_AUTH_CLAIM_CHECK=enforce` in `server/.env.<prod profile>`, diff, and deploy `tenant-template-stack-basic` with `scripts/deploy.sh`.

Watch:

6. The test-tenant sign-in works. `AuthClaimMismatch` with `Mode=enforce`: each point is a user who got 401. One point on a pilot user means roll back. Re-adding that user's group fixes only that user.
7. Service 401 counts per function compared with the previous day.

Rollback: set the value to `warn` (or `off`) and redeploy `tenant-template-stack-basic`. No data changes. A user's next request after the deploy succeeds.

### Rehearsal on Floci (2026-12-16)

Both flips, their failure cases and the rollback were rehearsed on the Floci emulator (`scripts/floci`, edforge#2036) with the four BASIC stacks and two onboarded tenants. The flips were made by changing the functions' environment, the same variables the parameters set; a CloudFormation update was not rehearsed, because Floci starts from empty every run. All 18 checks passed:

- Cross-tenant smoke with both checks in `enforce`: 8 of 8 (cross-tenant read, list and rename get 404; no token and a token from another pool get 401).
- Claim check: a user in their tenant group gets 200 under `enforce`. The same user removed from the group gets 401 under `enforce`, 200 under `warn` (with an `AuthClaimMismatch` metric line), and 200 after rolling back to `off`. Restoring the group and `enforce` gives 200.
- Issuer check: with the trusted set deleted, `enforce` refuses a valid token (401) and writes `AuthorizerTrustedSetMissing`, while `warn` lets it through (200). Restoring the parameter with `enforce` gives 200.

Not proven by the rehearsal: the real Cognito issuer URL, the CloudFormation update path, and the metrics in CloudWatch (Floci only has the log lines). The post-deploy checks in `scripts/floci/FIDELITY.md` still apply.

## What these checks do not cover

On the shared pool the tenant still comes from `custom:tenantId`, which only admin APIs can write (the app client cannot write custom attributes). A pool per tenant (#1785, decision #1984) removes that trust by giving each tenant its own issuer.

GSI reads are not covered by the per-tenant IAM layer either: each service's ABAC role allows `dynamodb:Query` on its table's indexes with no `LeadingKeys` condition, because index partition keys are not all tenant ids. GSI isolation rests on service code, and CI guards it with `gsi-tenant-prefix.spec.ts` and `gsi-reads-tenant-bound.spec.ts` in `server/application/test/`.
