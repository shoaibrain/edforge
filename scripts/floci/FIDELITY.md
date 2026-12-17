# How close Floci is to production

Floci is a stand-in for a nonprod AWS account, not a copy of production. Use it
to catch logic, wiring, isolation and IAM-grant mistakes before a real deploy.
A green run here never replaces the post-deploy checks at the bottom of this
page.

This file lives next to the scripts because `/docs/*` is ignored by git.

Each status below means one of three things:

- **matches**: the same behaviour was seen in this spike with the real CDK app.
- **patched**: it works only because `up.sh` or `wire.sh` changes something
  after the deploy, so production behaviour is not proven here.
- **not covered**: it isn't deployed or exercised.

"Not verified" means that nothing has tested it either way yet.

| AWS piece | Status | Notes |
|---|---|---|
| CloudFormation create from empty | matches | All four BASIC stacks deploy in about 3.5 minutes. |
| CloudFormation update of a live stack, replacements, export-in-use refusal | not covered | Every run starts from empty. `cdk diff` against the real stack is still the gate. |
| DynamoDB tables, GSIs, conditional writes | matches | Proven only for the paths the smoke and seeder use. Capacity, throttling and item-size limits are not verified. |
| IAM identity policies (`--enforce`) | matches | A role with no policy is denied, so a missing cross-service table grant fails here. |
| IAM ABAC: session tags and `dynamodb:LeadingKeys` on the table | matches | `tvm-negative.sh` checks that tenant A's scoped client reaches A's partition and is refused B's (get, query, put, delete) in all three services. The same test fails when enforcement is off. |
| IAM on a GSI query | differs | Floci 2.7.0 checks an index query against the table ARN as well as the index ARN, which AWS does not. Under enforcement, the services' index reads are refused, so the route sweep runs with enforcement off. |
| IAM resource policies, SCPs, boundaries | not covered | |
| Cognito user pools, `USER_PASSWORD_AUTH`, groups, admin APIs | matches | |
| Cognito token `iss` | patched | Floci signs `https://floci:4566/<pool>`. `COGNITO_ISSUER_BASE_URL` is accepted only for local emulator hosts and is never set in AWS (`server/lib/issuer-override-guard.spec.ts`). |
| Cognito invite email, hosted UI, custom domain | not covered | |
| REST API (API-B) routes, Lambda authorizer, proxy integration | patched | Floci drops stage variables, so the function names are inlined and the authorizer URI is set after deploy. Route and authorizer logic is real. |
| API Gateway binary media types, throttling, resource policy | not verified | |
| Control-plane HTTP API and JWT authorizer | patched | The issuer is updated after deploy. |
| Lambda (Node and Python) | patched | Functions run on the host architecture, not arm64. Memory, timeout and cold-start behaviour is not faithful. |
| SBT Powertools layer | patched | The public layer has no content in Floci, so a locally built layer is attached. |
| EventBridge onboarding (registration, provisioner, seeder) | matches | |
| SBT registration status callback (API destination) | not covered | The status stays `In progress`, but provisioning completes. |
| SQS, EventBridge Scheduler (service jobs) | not verified | Deployed, but not exercised by the smoke. |
| `analytics-stack` (ClamAV image) | not covered | Needs a container registry login. |
| CloudFront, CodePipeline (AdminWeb), SES delivery | not covered | |
| CloudWatch alarms, DLQ redrive | not covered | |

## What a local run can be trusted for

- Unit and spec suites: jest in `server/application`, the authorizer's pytest
  suite, and the CDK specs. These run the same way on any machine.
- Request handling end to end through the real authorizer, the services and
  DynamoDB. That covers route wiring, the issuer and claim checks in `enforce`,
  and the tenant partitioning in service code. The smoke runs 8 such checks:
  cross-tenant reads, lists and edits return 404, and requests with no token or
  a token from another pool return 401.
- The route sweep (`cross-tenant-routes.ts`) sends every operation in
  `tenant-api-prod.json` with tenant A's token and tenant B's ids. It fails
  when B's marker shows up in any response to A, or when B's fixtures change.
  Some routes get B's real ids: school, academic year, department, staff,
  student and tenant. The other ids are synthetic. Many writes stop at request
  validation (400) before any lookup, so a write that would pass validation
  is exercised less than a read.
- The ABAC scoping of the token vending machine, with `--enforce`
  (`tvm-negative.sh`).
- Onboarding through the real control-plane path.
- Missing identity-policy grants, with `--enforce`.

## What must still run after a real deploy

These checks follow the ladder in `CLAUDE.md` and stay required whatever
Floci shows:

1. Before the deploy, `cdk diff` of each stack against the real account.
2. Runner `/deploy inspect dlq`, `tables`, `alarms` and `errors`, after the deploy
   and again after the monitor window.
3. `scripts/smoke-tests/post-deploy-readonly.ts` and `post-deploy-roles.ts`.
4. `scripts/smoke-tests/rbac-smoke-test.ts` and the relevant flow smokes, on
   the internal test tenant, never on pilot data. These cover the real Cognito
   issuer, real stage variables, the arm64 bundles and real IAM, including ABAC.
5. After any change to onboarding or offboarding,
   `scripts/smoke-tests/tenant-lifecycle-lambda.ts`.

`up.sh` and `smoke-cross-tenant.sh` print a short version of this list after
each run, so the output says which results come from the emulator.
