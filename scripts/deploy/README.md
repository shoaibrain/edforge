# AWS CodeBuild deploy runner

`edforge-deploy-runner` is a CodeBuild project in each AWS account. It runs
`scripts/deploy.sh` there, so a deploy needs no local build, no Docker on the
operator's machine and no GitHub Actions minutes. It only starts manually (no
webhook). `.github/workflows/deploy-prod.yml` stays as the fallback until the
runner has been validated on non-prod and prod.

| Piece | Where |
|---|---|
| Project + IAM role | [server/lib/deploy-runner/deploy-runner-stack.ts](../../server/lib/deploy-runner/deploy-runner-stack.ts) (standalone app [server/bin/deploy-runner.ts](../../server/bin/deploy-runner.ts)) |
| Build steps | [buildspec-deploy.yml](../../buildspec-deploy.yml) → [codebuild-run.sh](codebuild-run.sh) |
| Log redaction | [redact-stream.pl](redact-stream.pl) |
| Operator CLI | [scripts/deploy-cloud.sh](../deploy-cloud.sh) |
| Operator config in SSM | [seed-cdk-ssm.sh](seed-cdk-ssm.sh) → `/edforge/<profile>/cdk/*` |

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
| IAM | Any IAM resource, IAM statement or security group change unless `--allow-iam-changes` |
| Exports | An exported output may change or stop being exported (definition changed, output or its `Export` removed, or it references a replaced resource) and another stack imports it |
| Health | Deploy builds only: `aws-monitor-check.sh` shows an alarm in ALARM or a disabled event source mapping before the first stack or after any stack. Diff builds print it for information |

Pass `--allow-iam-changes` or `--allow-ddb-changes` to the diff only after you
have read those changes. The deploy takes the flags from its diff build.

Still with the operator, outside the runner: the signed-in smoke test on the
internal test tenant (no tokens go into CodeBuild) and the sanitized
`docs/deploys/INDEX.md` entry, checked with `npm run lint:deploy-evidence`.

After changing `server/.env.<profile>`, re-run `seed-cdk-ssm.sh`. It also
rewrites `/edforge/<profile>/cdk/_MANIFEST`, the key-name list the env gate
checks.

Offline test of all gates: `bash scripts/deploy/test-runner-gates.sh`.

## Security notes

- The role `edforge-deploy-runner-<profile>` is the production deploy
  identity. Only CodeBuild in its own account can assume it. It can only
  assume the CDK bootstrap roles (which do every CloudFormation, S3 and ECR
  write), read `/cdk-bootstrap/*` and `/edforge/<profile>/cdk/*`, describe
  CloudFormation and list export importers, read its own builds, write its
  own logs, run the read-only health check and use the GitHub connection. All of it is inline on the role, so nothing is granted in a
  later step. It carries the same explicit deny on DynamoDB data,
  Cognito admin calls and SSM writes as the OIDC deploy role.
- SSM values go to a mode-600 file that is sourced and deleted. Each loaded
  value, plus account ids, emails, UUIDs and JWTs, is masked before output
  reaches CloudWatch. Raw `deploy.sh` logs stay in the build container.
