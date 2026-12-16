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

## What these checks do not cover

On the shared pool the tenant still comes from `custom:tenantId`, which only admin APIs can write (the app client cannot write custom attributes). A pool per tenant (#1785, decision #1984) removes that trust by giving each tenant its own issuer.
