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
3. Diff, review, then deploy the runner stack through the wrapper (it selects
   the standalone app and skips Lambda bundles for this stack):
   `./scripts/deploy.sh edforge-deploy-runner <profile> --diff-only`, then
   `./scripts/deploy.sh edforge-deploy-runner <profile>`

## Every deploy

```bash
scripts/deploy-cloud.sh --profile <profile> --mode diff --stacks all-basic-ordered --ref main
# review the diff in the streamed log, then deploy exactly that commit:
scripts/deploy-cloud.sh --profile <profile> --mode deploy --diff-build <build id printed above>
```

- `STACKS` takes a comma list of `shared-infra-stack`, `tenant-template-stack-basic`,
  `analytics-stack`, `controlplane-stack`, `core-appplane-stack`, the preset
  `all-basic-ordered` (shared-infra, then tenant-basic), or the aliases
  `identity` / `academics` / `finance` (all ship in `tenant-template-stack-basic`).
- A deploy build refuses to start unless `DIFF_BUILD_ID` is a succeeded diff
  build of this project for the same commit, profile and stacks. It runs the
  diff again and deploys the bundles it just diffed.
- A runner deploys only its own profile (`RUNNER_PROFILE`). Follow the ladder in
  CLAUDE.md: non-prod first, review, then prod.

## Security notes

- The role can only assume the CDK bootstrap roles, read `/cdk-bootstrap/*` and
  `/edforge/<profile>/cdk/*`, describe CloudFormation, read its own builds and
  use the GitHub connection. It carries the same explicit deny on DynamoDB data,
  Cognito admin calls and SSM writes as the OIDC deploy role.
- SSM values go to a mode-600 file that is sourced and deleted. Each loaded
  value, plus account ids, emails, UUIDs and JWTs, is masked before output
  reaches CloudWatch. Raw `deploy.sh` logs stay in the build container.
