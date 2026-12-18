# CI on Google Cloud Build: logs for agents

Agent sessions have no Google Cloud login, so a failed gate has to carry its own evidence.

`cloudbuild-pr.yaml` runs each gate through [gate-capture.sh](gate-capture.sh), which keeps the
gate's log and exit code and never fails its own step. The last step, `report`
([failure_report.py](failure_report.py)):

- prints one line per gate and fails the build if any gate failed (so the status check is red);
- for each failing gate, takes the last 60 log lines, redacts them (ARNs, account ids, emails,
  AWS keys, GitHub tokens, bearer or password values, long opaque strings, control codes), and
  posts one PR comment, updated in place on the next failure of the same PR;
- never lets a reporting problem hide the real failure.

The comment needs the CI GitHub App (below). Without it the build still works and fails correctly;
the tail is only in the Cloud Build log. The app posts as a bot, so its comments never carry owner
authority (the deploy runner also ignores any comment holding the `ci-gate-failures` marker).

## One-time owner setup

1. **Trigger comment control (do this before anything else).** `COMMENTS_DISABLED` means every PR
   build runs automatically, including PRs from forks and outside contributors, and a PR build can read
   what the build service account can read. The backend trigger uses `COMMENTS_ENABLED` (Shoaib,
   2026-12-17): a build starts only when a writer comments `/gcbrun` on the PR, so agents' fix-up pushes
   don't queue 35-minute builds or spend the free build minutes. Comment `/gcbrun` once a PR is ready
   for review, and again after the last push before merge. The `superseded` step also stops a queued
   build within a minute when the PR has a newer commit or is closed.

```bash
gcloud builds triggers update github be-pr-gates --project=edforge-technologies --region=us-south1 \
  --comment-control=COMMENTS_ENABLED
```

2. **Create a GitHub App** (GitHub, Settings, Developer settings, GitHub Apps, New): name it
   `edforge-ci-reporter`, no webhook, no callback, only the permission **Pull requests: Read and
   write**, installable on this account only. Install it on `edforge` and `edforge-saas-frontend`
   only. Generate a private key (a `.pem` downloads) and note the App ID.
3. In Cloud Shell:

```bash
gcloud secrets create edforge-ci-app-id --project=edforge-technologies --replication-policy=automatic
printf %s "APP_ID_NUMBER" | gcloud secrets versions add edforge-ci-app-id --project=edforge-technologies --data-file=-
gcloud secrets create edforge-ci-app-key --project=edforge-technologies --replication-policy=automatic
gcloud secrets versions add edforge-ci-app-key --project=edforge-technologies --data-file=PATH_TO_THE_PEM
for s in edforge-ci-app-id edforge-ci-app-key; do
  gcloud secrets add-iam-policy-binding $s --project=edforge-technologies \
    --member=serviceAccount:cloudbuild-ci@edforge-technologies.iam.gserviceaccount.com \
    --role=roles/secretmanager.secretAccessor
done
```

Delete the downloaded `.pem` afterwards. Each build mints a one-hour token that can only write pull
request comments on the one repository, so a leaked build log holds nothing reusable. The build service account can read the key from any
step, which is why PRs from non-writers must not build automatically (step 1).
