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

The comment needs a GitHub token. Without one the build still works and fails correctly; the
tail is only in the Cloud Build log.

## One-time owner setup (about two minutes)

1. Create a **separate GitHub account for CI (a machine user, not your own login)** and add it as a collaborator
   on `edforge` and `edforge-saas-frontend` with Triage access. Under that account create a fine-grained token:
   only those two repositories, permission **Pull requests: Read and write** only (no Contents, no other
   permission), 90-day expiry. Do not create the token under your own account: comments would then carry owner
   authority and could be read as a merge verdict, and the report step runs a script from the PR branch with the
   token. The deploy webhook also ignores any comment holding the `ci-gate-failures` marker.
   The comments are posted under that account's login.
2. In Cloud Shell:

```bash
gcloud secrets create edforge-ci-github-token --project=edforge-technologies --replication-policy=automatic
printf %s "PASTE_THE_TOKEN" | gcloud secrets versions add edforge-ci-github-token --project=edforge-technologies --data-file=-
gcloud secrets add-iam-policy-binding edforge-ci-github-token --project=edforge-technologies \
  --member=serviceAccount:cloudbuild-ci@edforge-technologies.iam.gserviceaccount.com \
  --role=roles/secretmanager.secretAccessor
```

Rotate by adding a new version. The token is read only inside the final `report` step.
