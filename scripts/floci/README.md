# Floci: a free local stand-in for a nonprod AWS account

[Floci](https://github.com/floci-io/floci) (MIT) emulates AWS on port 4566 in one
container. `scripts/floci/` deploys the four BASIC stacks into it with the real
CDK app and runs a cross-tenant smoke, with no AWS account and no cost.

```bash
bash scripts/floci/up.sh                    # fresh emulator, bundles, synth, deploy (~3.5 min)
bash scripts/floci/smoke-cross-tenant.sh    # onboard two tenants, check isolation
bash scripts/floci/up.sh --enforce          # restart with IAM enforcement on, state kept
bash scripts/floci/smoke-cross-tenant.sh    # same checks under IAM
bash scripts/floci/isolation-suite.sh       # #1969: smoke, route sweep, negative token-vending test
bash scripts/floci/first-day.sh             # one new customer: invite, school, year, student, first bill
```

`cloudbuild-floci.yaml` runs `up.sh` and `isolation-suite.sh` on Cloud Build.

`first-day.sh` runs with IAM enforcement off past the academic year, for the
index-query reason below; steps 1 to 8 also pass with it on.

Needs Docker, Node 22, the AWS CLI and python3. The scripts force
Floci's all-zero fake account and `AWS_ENDPOINT_URL`, and Floci resolves every
AWS service hostname inside its Lambda containers to itself
(`FLOCI_DNS_SPOOF_AWS_ENDPOINTS`), so nothing reaches a real account.

## What runs

- `shared-infra-stack`, `controlplane-stack` (Cognito, SBT, HTTP API, EventBridge,
  provisioner, seeder), `core-appplane-stack`, `tenant-template-stack-basic`
  (DynamoDB with GSIs, the three service functions, SQS, schedules).
- The tenant API path: Cognito sign-in, the Python authorizer with the issuer and
  claim checks in `enforce`, the NestJS functions, DynamoDB.
- Onboarding: `POST /tenant-registrations` → EventBridge → `edforge-tenant-provisioner`
  → `sbt_aws_provisionSuccess` → tenant seeder → identity METADATA and settings rows.
- With `--enforce`, Floci evaluates each function role's IAM policy, so a missing
  cross-service DynamoDB grant fails here instead of silently in prod. It also
  refuses the services' GSI queries, unlike AWS (FIDELITY.md), so run route-level checks
  with enforcement off.

## Gaps and the workaround for each

| Gap | Workaround |
|---|---|
| Cognito tokens carry `iss = https://floci:4566/<pool>`, not the AWS Cognito URL | `COGNITO_ISSUER_BASE_URL` (unset in AWS) on the authorizer and services; the control-plane JWT authorizer's issuer is updated after deploy (`wire.sh`) |
| `AWS::ApiGateway::Stage` drops `Variables`; stage variables in authorizer and integration URIs are not substituted | function names inlined in the synthesized API asset; stage variables and authorizer URI set after deploy |
| AWS's public Powertools layer (SBT) has no content locally | a local Powertools layer is published and attached after deploy |
| Lambda runs on the host architecture | `docker-no-platform.sh` builds arm64 assets natively on x86 |
| SBT's EventBridge API destination calls `*.amazoncognito.com`, which is not redirected | registration status stays `In progress`; provisioning still completes |
| `analytics-stack` builds a ClamAV image and needs a container registry login | not deployed yet |
| CloudFront, CodePipeline, SES delivery | created as control-plane records only; not exercised |

How close this is to production, and which checks still have to run after a real deploy: [FIDELITY.md](FIDELITY.md).
