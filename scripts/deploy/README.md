# AWS CodeBuild deploy runner

`edforge-deploy-runner` is a CodeBuild project in each AWS account. It runs
`scripts/deploy.sh` there, so a deploy needs no local build, no Docker on the
operator's machine and no GitHub Actions minutes. It has no CodeBuild webhook:
builds start from `scripts/deploy-cloud.sh` or the webhook bridge below. `.github/workflows/deploy-prod.yml` stays as the fallback until the
runner has been validated on non-prod and prod.

| Piece | Where |
|---|---|
| Project + IAM role | [server/lib/deploy-runner/deploy-runner-stack.ts](../../server/lib/deploy-runner/deploy-runner-stack.ts) (standalone app [server/bin/deploy-runner.ts](../../server/bin/deploy-runner.ts)) |
| Build steps | [buildspec-deploy.yml](../../buildspec-deploy.yml) → [codebuild-run.sh](codebuild-run.sh) |
| Log redaction | [redact-stream.pl](redact-stream.pl) |
| Operator CLI | [scripts/deploy-cloud.sh](../deploy-cloud.sh) |
| Operator config in SSM | [seed-cdk-ssm.sh](seed-cdk-ssm.sh) → `/edforge/<profile>/cdk/*` |
| Post-deploy smoke | [post-deploy-readonly.ts](../smoke-tests/post-deploy-readonly.ts), inputs in `/edforge/<profile>/smoke/*` |
| Post-deploy role retest | [post-deploy-roles.ts](../smoke-tests/post-deploy-roles.ts), MODE=retest builds |
| Auto-deploy chain | [lambda/webhook/auto.ts](../../server/lib/deploy-runner/lambda/webhook/auto.ts), switch `/edforge/<profile>/runner/auto-deploy` |
| Comment trigger (optional) | [webhook-bridge.ts](../../server/lib/deploy-runner/webhook-bridge.ts) + [lambda/webhook](../../server/lib/deploy-runner/lambda/webhook/core.ts) |
| shared-types publish | `MODE=publish` in [codebuild-run.sh](codebuild-run.sh) (`cmd_publish`), started by [lambda/webhook/auto.ts](../../server/lib/deploy-runner/lambda/webhook/auto.ts) |
| Build artifacts | Runner stack bucket: each build's bundles, sharp layer and `SHA256SUMS`, kept 30 days |

## One-time setup per account

1. Create a CodeConnections GitHub connection in the target account and
   approve it in the console. Put its ARN in the gitignored
   `server/.env.<profile>` as `CDK_PARAM_DEPLOY_RUNNER_CONNECTION_ARN`.
2. Seed the operator config:
   `scripts/deploy/seed-cdk-ssm.sh --profile <profile> --env-file server/.env.<profile>`
3. Optionally set `CDK_PARAM_DEPLOY_RUNNER_OPERATOR_USERS` (comma list of
   existing IAM user names) in `server/.env.<profile>`. Those users get the
   `edforge-deploy-runner-operator-<profile>` policy: start, watch and stop
   runner builds, nothing else.
4. **Role first.** Diff, review, then deploy with the project off (the
   default). This creates the deploy role, the operator policy and the log
   group. The wrapper selects the standalone app and skips Lambda bundles:
   `./scripts/deploy.sh edforge-deploy-runner <profile> --diff-only`, then
   `./scripts/deploy.sh edforge-deploy-runner <profile>`
5. Wait a few minutes. CodeBuild checks at project creation that the role can
   use the GitHub connection, and a role created seconds earlier fails that
   check while IAM propagates.
6. **Then the project.** Set `CDK_PARAM_DEPLOY_RUNNER_PROJECT=true` in
   `server/.env.<profile>` (keep it there so later deploys keep the project),
   then diff and deploy again the same way. The diff must show only the new
   CodeBuild project.

## Every deploy

```bash
scripts/deploy-cloud.sh --profile <profile> --mode diff --stacks all-basic-ordered --ref main
# review the diff in the streamed log, then deploy exactly that commit:
scripts/deploy-cloud.sh --profile <profile> --mode deploy --diff-build <build id printed above>
```

- `STACKS` takes a comma list of `shared-infra-stack`, `tenant-template-stack-basic`,
  `analytics-stack`, `core-appplane-stack`, the preset `all-basic-ordered`
  (shared-infra, then tenant-basic), or the aliases `identity` / `academics` /
  `finance` (all ship in `tenant-template-stack-basic`). `controlplane-stack` is
  not allowed: its deploy rebuilds AdminWeb, and it needs the jsdom bundle
  check first.
- A deploy build refuses to start unless `DIFF_BUILD_ID` is a succeeded diff
  build of this project for the same commit, profile, stacks and `--allow-*`
  flags. It runs the diff again and deploys the bundles it just diffed, one
  stack at a time with `--exclusively`.
- A runner deploys only its own profile (`RUNNER_PROFILE`). Follow the ladder in
  CLAUDE.md: non-prod first, review, then prod.

## Gates

Every diff, in a diff build and in a deploy build's re-diff, must pass these
before anything deploys:

| Gate | Fails when |
|---|---|
| Packages | A workspace package the CDK app or services import has no built entry point |
| Env | A key in the seed manifest that the code reads did not load, a required key (`CDK_PARAM_SYSTEM_ADMIN_EMAIL`, `CDK_PARAM_CORS_ALLOWED_ORIGINS`) is missing, or `CDK_PARAM_SBT_SCRIPT_JOBS` is set |
| Bundles | A service bundle is missing its four PDF fonts (`scripts/ci/check-lambda-bundle.sh`, run by `deploy.sh`) |
| Tables | Any DynamoDB table destroy or replacement, always. Any other DynamoDB change unless `--allow-ddb-changes` |
| Stateful | Destroy or replacement of a Cognito user pool or user pool client, S3 bucket, KMS key, SQS queue or event bus, always. Replacement of a Lambda function (its name changes), always |
| Custom resources | Destroy of any `Custom::*` resource (it runs its delete handler), always. Replacement unless the logical id is allowlisted in `diff-gates.py` (today only `CreateTenantMapping`, which re-stamps the commit id on every deploy). Other custom resource changes are listed |
| IAM | Any IAM resource, IAM statement or security group change unless `--allow-iam-changes` |
| Exports | An exported output may change or stop being exported (definition changed, output or its `Export` removed, or it references a replaced resource) and another stack imports it |
| Health | Deploy builds only: `aws-monitor-check.sh` shows an alarm in ALARM or a disabled event source mapping before the first stack or after any stack. Diff builds print it for information |
| Smoke | Deploy builds only, after the last stack's health check: the smoke config is missing or incomplete, or the read-only smoke does not pass every probe |

Pass `--allow-iam-changes` or `--allow-ddb-changes` to the diff only after you
have read those changes. The deploy takes the flags from its diff build.

Still with the operator, outside the runner: any smoke deeper than the
post-deploy one, and the sanitized `docs/deploys/INDEX.md` entry, checked with
`npm run lint:deploy-evidence`.

After changing `server/.env.<profile>`, re-run `seed-cdk-ssm.sh`. It also
rewrites `/edforge/<profile>/cdk/_MANIFEST`, the key-name list the env gate
checks.

Each stack is diffed with `--exclusively`, so its log and gates cover that stack only.

Offline test of all gates: `bash scripts/deploy/test-runner-gates.sh`.

## Post-deploy smoke and receipt

A deploy build ends by running
[post-deploy-readonly.ts](../smoke-tests/post-deploy-readonly.ts) against the
internal test tenant, once every stack has deployed and passed its health
check.
- It signs in that tenant's TenantAdmin with `USER_PASSWORD_AUTH`.
- It refuses any tenant whose name differs from `TENANT_NAME`, or whose tag is
  not internal-dev.
- It sends GETs only: identity, academics and finance on one school.
- The build fails, so the verdict is RED, when the smoke fails, prints no
  result, or its config is missing.

Its inputs:
- `/edforge/<profile>/smoke/{USERNAME,PASSWORD,SCHOOL_ID,TENANT_NAME}`
  (SecureString). The role can read this path and nothing else under
  `/edforge/<profile>/` besides `cdk/*`.
- `TenantApiLambdaUrl`, `TenantUserpoolId` and `UserPoolClientId` from the
  stack outputs.

How the inputs are handled:
- They go to a mode-600 env file, which is sourced and then deleted before the
  smoke starts.
- Every value, and the API host, is added to the redaction list.
- The smoke prints only route templates, status codes and times, and checks
  its own output.

`post_build` exports `DEPLOY_RECEIPT`
(`health=ok;smoke=7/7;verdict=GREEN`). The webhook bridge's completion
comment on the control issue adds `Health · Smoke · Verdict`, so no GitHub
token enters CodeBuild. A build that did not succeed is always RED.

Setup, in this order (a deploy build without the config is RED):
1. Diff, review, then deploy the runner stack. It adds the
   `ReadProfileSmokeParameters` statement and the receipt line in the
   completion function:
   `./scripts/deploy.sh edforge-deploy-runner <profile> --diff-only`, then the
   same without `--diff-only`.
2. With an identity that can write SSM, store each leaf as a SecureString:
   `aws ssm put-parameter --type SecureString --name /edforge/<profile>/smoke/<LEAF> --value <value>`.
   - `USERNAME` / `PASSWORD`: a TenantAdmin of the internal test tenant, never
     the pilot. It must sign in with a password alone (no MFA, no pending
     password change).
   - `SCHOOL_ID`: one of that tenant's schools.
   - `TENANT_NAME`: the tenant's name, exactly.
3. Run `npm run smoke:post-deploy` once by hand with the same values in the
   environment (`EDFORGE_API_BASE`, `SMOKE_USER_POOL_ID`, `SMOKE_CLIENT_ID`,
   `SMOKE_<LEAF>`), then start the next runner deploy.

## Deploying from a GitHub comment (optional)

With the webhook bridge on, the owner can drive the runner from the control
issue (#1576 by default) with no GitHub Actions minutes:

```text
/deploy diff all-basic-ordered            # ref defaults to main
/deploy diff identity my-branch --allow-iam-changes
/deploy run all-basic-ordered <diff build id from the reply>
```

The bridge replies with the build number and id and, after a diff, the exact
`/deploy run` line. A deploy is pinned to the diff build's commit, stacks and
`--allow-*` flags, and the runner's diff-first gate checks it again.

It starts a build only when every check passes:
- the `X-Hub-Signature-256` HMAC is valid;
- the event is a new issue comment on this repository;
- the comment author and sender are the allowed login, with owner status on the repo;
- the comment is on the control issue;
- the comment is less than 5 minutes old;
- the delivery has not already started a build.

Anyone else gets no build and no reply. The function's role can only start and
read builds of this project and read its two SSM parameters.

Setup after the code is merged. These steps need an identity that can write SSM:
1. Create the HMAC secret as a SecureString at `/edforge/<profile>/runner/webhook-secret`, for example from `openssl rand -hex 32`.
2. Create a fine-grained GitHub token for this repository only, with *Issues: read and write*. Store it as a SecureString at `/edforge/<profile>/runner/github-token`.
3. Set `CDK_PARAM_DEPLOY_RUNNER_WEBHOOK=true` in `server/.env.<profile>`. Optional: `CDK_PARAM_DEPLOY_RUNNER_CONTROL_ISSUE` (default 1576) and `CDK_PARAM_DEPLOY_RUNNER_WEBHOOK_LOGIN` (default the repository owner).
4. Diff, review, then deploy: `./scripts/deploy.sh edforge-deploy-runner <profile> --diff-only`, then the same without `--diff-only`.
5. Add the webhook under repository *Settings → Webhooks*:
   - Payload URL: the stack's `DeployWebhookUrl` output
   - Content type: `application/json`
   - Secret: the value from step 1
   - Events: *Let me select individual events → Issue comments* only
6. Comment `/deploy diff all-basic-ordered` on the control issue and check the reply.

Rotate the token before it expires. Turning `CDK_PARAM_DEPLOY_RUNNER_WEBHOOK`
off and redeploying removes the function and its URL.

## Agent trigger (diff, inspect, and an approved run)

GitHub neutralises `/deploy` comments that agents post, and agents hold no AWS
login. With the webhook bridge on, the stack also creates the IAM user
`edforge-deploy-trigger-<profile>`. Its only permission is `lambda:InvokeFunction`
on the webhook function. The owner creates one access key for it in IAM (the
stack makes none) and stores it as the project secrets
`EDFORGE_DEPLOY_TRIGGER_KEY_ID` and `EDFORGE_DEPLOY_TRIGGER_SECRET`.

```bash
scripts/deploy/agent-trigger.sh --requester "<thread>" \
  --command "/deploy diff tenant-template-stack-basic main"
```

`handleAgentTrigger` ([core.ts](../../server/lib/deploy-runner/lambda/webhook/core.ts))
starts, with a trail comment on the control issue each time:

- a read-only **diff**: ref `main`, allowlisted stacks, no `--allow-iam-changes`
  or `--allow-ddb-changes`;
- a read-only **inspect** (below);
- a **run**, only inside the owner's approval (below).

It never approves for itself. The runner stack itself still deploys from the
owner's Mac.

### Owner approval for an agent run (DR-059)

The owner posts one line on the control issue (a signed comment, as for any
`/deploy` command):

```text
/deploy approve <diff build id> [minutes]     # default 60, at most 240
```

The signed GitHub webhook records the approval when the comment is **created**:
only the owner's login, owner association, repository, control issue and a fresh
comment (under 5 minutes old) pass, as for any `/deploy` command, and the function
writes one record per diff build id (`/edforge/<profile>/runner/approvals/<id>`,
expiry plus a used flag). Edits are ignored (only `created` events are handled),
and the agent path never re-reads comments, so an edited old comment counts for
nothing. Only the webhook function's role can write that prefix; every other
parameter write stays denied to it, and agents hold no SSM access.

The agent trigger may then start `/deploy run <stacks> <diff build id>` for that
one diff build until the approval expires. The bridge applies the same blocker as
auto-deploy (`autoDeployBlocker` in
[auto.ts](../../server/lib/deploy-runner/lambda/webhook/auto.ts)): the diff
succeeded, every gate passed, every stack is `noop` or `function-only`, no
`--allow-*` flag, `main` has not moved, no deploy is running, the last deploy and
retest were GREEN, and every commit since the last deploy belongs to a reviewed
PR. An approval covers one run: the record is marked used when the run starts, and
a diff build that already has a deploy build among the last 50 runner builds is
refused. Anything else (IAM, tables, other stacks) stays the owner's own
`/deploy run`. The started build carries `AGENT_RUN=true` and
`APPROVAL_EXPIRES_AT`.

Owner check, not for agents to probe: GitHub comments written by agent sessions go
out under the owner's account, so confirm that the outbound `/deploy` comment filter
also blocks `/deploy approve`, on both create and edit. The record is created by a
created event, so an approval comment that slips through the filter on create would
count.

### Read-only inspection (`MODE=inspect`)

```bash
scripts/deploy/agent-trigger.sh --requester "<thread>" --command "/deploy inspect dlq"
```

Checks: `dlq` (visible and in-flight messages of each dead-letter queue),
`tables` (status and item count of each `edforge-*` table and index; DynamoDB
refreshes counts about every six hours), `alarms` (alarms in ALARM), `dlq-history` (messages sent to each dead-letter queue per day for 14 days, metrics only, nothing is received), `errors` (Lambda invocations, errors and throttles per
`edforge-*` function and API Gateway 4XX/5XX counts over the last 60 minutes,
from CloudWatch metrics only: no log lines, so no request or student data). `cost` (unblended cost by service for the last full month and this month, and
this month's top usage types, from Cost Explorer: two requests at USD 0.01 each) and
`logs` (stored bytes, retention and 7-day ingested bytes of the largest log groups, from
`DescribeLogGroups` and the `AWS/Logs` metric: no log line is read) need
`ce:GetCostAndUsage` and `logs:DescribeLogGroups`, another runner-stack IAM change the
owner deploys from the Mac with `--allow-iam-changes`.
An inspect build runs on the small build machine and skips `npm ci` (it needs only the
AWS CLI and python). An inspect of a check that is still running, or that succeeded in the
last 10 minutes, is not started again: the reply points at that build. A diff with the same
stacks, ref and allow flags as one still queued (or, for a pinned commit, still running) is not
started either, since it diffs the same commit against the same deployed state; the reply gives
that build's `/deploy run` line. A finished diff is never reused, because a deploy may have run
since.

[inspect.sh](inspect.sh) runs inside the runner with its existing role plus
`dynamodb:DescribeTable` on `edforge-*` tables and the read-only
`cloudwatch:ListMetrics` / `GetMetricStatistics`; the explicit deny on item reads
stays. Nothing is built, diffed or deployed, and no new key exists. The result is
posted on the control issue as names and counts only (route-safe characters,
at most 40 lines). Adding the `DescribeTable` statement is an IAM change to the
runner stack: the owner deploys it once from the Mac with `--allow-iam-changes`.

## Auto-deploy on reviewed merge, and retest after GREEN

With the webhook bridge on, the SSM String parameter
`/edforge/<profile>/runner/auto-deploy` decides what happens without a comment:

| Value | Effect |
|---|---|
| missing or `off` | Nothing automatic. Only `/deploy` comments start builds. |
| `retest` | After any deploy build ends GREEN, a MODE=retest build starts. |
| `on` | The retest above, plus auto-deploy of reviewed merges (below). |

It is read on every event, so setting it to `off` stops the chain at once.

Auto-deploy (`on`):
1. A pull request merged into `main` by the allowed login starts a diff build
   of its merge commit (`all-basic-ordered`, no `--allow-*` flag), but only when
   the newest verdict on the PR that names its head commit is
   `safe to merge at <sha>` or `SAFE-TO-MERGE at head <sha>` (7+ hex characters), posted by the owner account
   as a review or comment. Otherwise the control issue gets a "not
   auto-deployed" note.
2. When that diff build succeeds, a deploy build of exactly that diff starts
   only if every gate passed, every stack is `noop` or `function-only`
   (`diff-gates.py classify`: in-place Lambda function updates and the
   allowlisted tenant-mapping re-stamp only, no IAM or security group lines),
   at least one stack changed, `main` still points at that commit, no deploy
   build is running, the last finished deploy build succeeded, and every
   commit since that deploy (at most 50) belongs to a PR merged into `main`
   whose head has a safe verdict, so an unreviewed commit cannot ride along. Any other
   diff waits for the owner's `/deploy run` line, with the reason posted.
3. A RED deploy pauses auto-deploy until the owner ships a GREEN one.

Retest (`retest` or `on`): a MODE=retest build diffs and deploys nothing. It runs
the read-only smoke and [post-deploy-roles.ts](../smoke-tests/post-deploy-roles.ts):
seven agent personas on the internal test tenant (principal, teacher,
accountant, staff, counselor, parent, student) must be allowed or refused each
of 14 GET routes exactly as recorded on 2026-12-14, and scoped lists must not
show a parent, student or teacher more rows than the principal. A changed
answer fails the retest; look at it before the next deploy. `RETEST_RECEIPT`
(`smoke=7/7;roles=168/168;verdict=GREEN`) goes into the completion comment.

Deploy, retest and "not auto-deployed" comments are also posted on the merged
pull request.

Setup, in this order:
1. Store the persona key (the `EDFORGE_TEST_PERSONAS` value) as a SecureString
   at `/edforge/<profile>/smoke/PERSONAS_KEY`. The runner role can already read
   `/smoke/*`.
2. Give the bridge's GitHub token *Pull requests: read* and *Contents: read*
   besides *Issues: read and write*.
3. Diff, review, then deploy the runner stack (the bridge gains the switch
   parameter read and the merge handler).
4. Add the *Pull requests* event to the repository webhook.
5. `aws ssm put-parameter --type String --name /edforge/<profile>/runner/auto-deploy --value retest`
   first; after a GREEN retest, `--overwrite --value on`.

## Security notes

- The role `edforge-deploy-runner-<profile>` is the production deploy
  identity. Only CodeBuild in its own account can assume it. It can only
  assume the CDK bootstrap roles (which do every CloudFormation, S3 and ECR
  write), read `/cdk-bootstrap/*`, `/edforge/<profile>/cdk/*` and
  `/edforge/<profile>/smoke/*`, describe
  CloudFormation and list export importers, read its own builds, write its
  own logs, run the read-only health check and use the GitHub connection. All of it is inline on the role, so nothing is granted in a
  later step. It carries the same explicit deny on DynamoDB data,
  Cognito admin calls and SSM writes as the OIDC deploy role.
- SSM values go to a mode-600 file that is sourced and deleted. Each loaded
  value, plus account ids, emails, UUIDs and JWTs, is masked before output
  reaches CloudWatch. Raw `deploy.sh` logs stay in the build container.

## Publishing `@aibrains/shared-types` and `@aibrains/pdf-renderer`

A merged PR (owner login, base `main`) that changes
`packages/shared-types/package.json` or `packages/pdf-renderer/package.json` starts a `MODE=publish` build of the merge
commit. It runs whatever the auto-deploy switch says, deploys nothing and:

1. for each package, shared-types first (pdf-renderer depends on it), reads the version from its `package.json`; if the registry
   already serves it, it ends green (a re-run is a no-op);
2. builds and tests the package, then runs `npm stage publish --access public` (staged, no 2FA) with
   the token below, output redacted;
3. fails if staging fails, and says so on the PR and the control issue with a
   short reason. A staged version is not public until the owner approves it on
   the Mac. One command does all of it: `bash scripts/deploy/approve-staged.sh`
   lists every staged version of both packages, oldest first, asks for the 2FA
   code once and approves each. It runs `npx -y npm@11.21.3`, so the Mac's own npm can be older (npm 10 has no `stage`). Until then the frontend must not pin that
   version (`pnpm lint:shared-types-pin` enforces it).

One version bump per release slice: put the shared-types and pdf-renderer
version bump in a single PR for the slice (or the slice's last PR), not one per
feature PR. Each merged bump stages two versions that each need an approval, and
a pin on a staged version breaks every runner build from main until it is
approved.

One-time setup (the token never goes in chat, a PR or a log): create an npm
granular access token limited to `@aibrains/shared-types` and `@aibrains/pdf-renderer` with read and write
permission (bypass 2FA is not needed for staging; a token without it is safer), then from CloudShell in the target account:

```bash
read -rs NPM_TOKEN && aws ssm put-parameter --region <region> \
  --name /edforge/<profile>/npm/publish-token --type SecureString \
  --value "$NPM_TOKEN" --overwrite; unset NPM_TOKEN
```

The runner role gets `ssm:GetParameter` on that one parameter, so deploy the
`edforge-deploy-runner` stack (IAM change, `--allow-iam-changes`) before the
first publish. npm trusted publishing is not used: it supports only GitHub
Actions, GitLab CI and CircleCI as the publishing host, not CodeBuild. npm is
ending direct publishing with 2FA-bypass tokens (target January 2027), which is
why the runner stages (edforge#1949).
