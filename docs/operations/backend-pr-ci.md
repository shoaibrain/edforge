# Backend PR checks on Cloud Build

GitHub Actions cannot run for this account (billing), so backend PR checks run on Google Cloud Build (DR-035).

- Trigger `be-pr-gates`: GitHub app, Pull request event, base `^main$`, config `cloudbuild-pr.yaml`. Its GitHub check is `be-pr-gates (<project>)`.
- Steps: `resolve-base` (merge base of the PR), `pr-gates` (`scripts/ci/pr-gates.sh`), `authorizer-python`, `secret-scan` (gitleaks over the PR range).
- `pr-gates.sh` filters by changed path. A docs-only PR runs only the shell guards. A change to `cloudbuild-pr.yaml` or `pr-gates.sh` runs every gate. Run `bash scripts/ci/pr-gates.sh --plan` locally to see which gates a diff turns on.
- The secret scan fails closed: if `resolve-base` cannot find the base, the build fails.
- Cloud Build reads every unescaped `$NAME` in a config as a substitution. Write shell variables as `$$NAME`; `scripts/ci/check-cloudbuild-substitutions.sh` enforces this.
- Heavy and nightly suites stay in `cloudbuild.yaml`.
- A final `report` step fails the build when any gate failed and posts the redacted tail of the failing gate as a PR comment through the CI GitHub App. Setup and details: `scripts/ci/README.md`.

- Canary: a failing run posts a `ci-gate-failures` comment on the PR; see `scripts/ci/README.md`.
