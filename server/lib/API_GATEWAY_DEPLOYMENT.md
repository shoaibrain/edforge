# API Gateway Deployment Guide

How a tenant API change reaches the deployed REST API. For the change-to-stack
matrix and the deploy ladder, see the repository's `CLAUDE.md`.

## Architecture

Clients call one REST API (API-B, `TenantAPILambda`) in `shared-infra-stack`:

- **Lambda authorizer**: `server/lib/shared-infra/api-gateway.ts` (construct
  `ApiGateway`, handler `Resources/tenant_authorizer.py`). It validates the
  Cognito JWT and passes the tenant context on. Its logical ID and function
  name must not move: API-B and the tenant stack reference it.
- **REST API**: `server/lib/shared-infra/api-gateway-lambda.ts`
  (`ApiGatewayLambda`, a `SpecRestApi`). It imports the generated
  `tenant-api-lambda.json`. Every method integrates directly with one service
  function (`identityFn`, `academicsFn`, `financeFn`, `analyticsFn`) through
  stage variables. There is no VPC link, load balancer or container.

## Route sources

1. `server/lib/tenant-api-prod.json` is the hand-maintained OpenAPI source.
2. `server/lib/route-map.json` maps each top-level path prefix to the function
   that serves it. A new prefix needs an entry here, or the generator refuses it.
3. `npm run openapi:generate` writes `server/lib/tenant-api-lambda.json`.
   Commit the regenerated file. `npm run openapi:check` and
   `npm run lint:routes` fail CI when it or the controllers drift.

A new route also needs its NestJS controller method; see "Two-way route
registration" in `CLAUDE.md`.

## What to deploy

| Change | Stack |
|---|---|
| Route, CORS or authorizer change (the files above) | `shared-infra-stack` |
| NestJS service code (identity, academics, finance) | `tenant-template-stack-basic` (the deploy builds the function bundles from the worktree) |
| Both | `shared-infra-stack`, then `tenant-template-stack-basic` |

Deploy through the CodeBuild runner (`scripts/deploy/README.md`: diff build,
review, deploy build) or through `scripts/deploy.sh <stack> <profile>`. Never
run `npx cdk deploy` directly. `cdk synth` and `cdk diff` are the read-only
exceptions.

## Before deploying

```bash
npm run openapi:check
npm run lint:routes
cd server && npx jest lib/route-map.spec.ts lib/shared-infra
```

## Troubleshooting

- `403` with `Missing Authentication Token`, or an `Invalid key=value pair`
  body: the route is not in the deployed `tenant-api-lambda.json`. Regenerate
  it and deploy `shared-infra-stack`.
- `401` or `403` from the authorizer: check the authorizer function's CloudWatch
  logs and the token's `custom:tenantId` claim.
- `404` JSON body from the service: the controller is missing or the path has
  a typo.
- A PDF or zip that arrives as base64 text: the client did not send an
  `Accept` header naming the binary media type.
