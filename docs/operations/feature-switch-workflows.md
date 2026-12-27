# Changing a feature switch from GitHub

Two manual workflows, both on `main` only, started by the repository owner, and held for a required reviewer before each job:

| Workflow | What it does |
|---|---|
| Feature switch (one tenant) | Preview, then turn one listed switch on, off or unset for the `test` or `pilot` tenant |
| Faster attendance reads (stored days) | Preview, then fill, compare and switch `acadAttendanceDaySheets` on; or switch it off |

For either tenant, switches that let people read something are listed, and the classroom and leave switches below. A separate list, `TEST_ONLY_SWITCHES`, is refused for the pilot. Adding a switch is a reviewed change to `scripts/operations/feature-switch.ts` and the workflow. The logs are public: they carry no tenant ids, names or parameter values, and the attendance workflow prints only pass or fail, never how many schools or days there are.

## A teacher's own class, either tenant

| Switch | What it does | Who it can message once on |
|---|---|---|
| `acadSectionStaffWrite` | staff on a classroom post and edit its classwork, scores, lesson log, diary and class attendance without the school-wide permission | no one |
| `acadClassroomStream` | the classroom's posts; its families read what is meant for them in the app, and students and families can comment on homework and diary posts (a family sees only its own and staff comments) | no one |

## Leave, either tenant

| Switch | What it does | Who it can message once on |
|---|---|---|
| `acadStudentLeave` | families ask for a child's leave; staff decide | no one |
| `acadApprovalsInbox` | the leader's list of what is waiting | teachers, in the app, when a leader presses Remind |
| `acadStaffSelfLeave` | staff ask for their own leave and withdraw it while it waits | no one |

## Test workspace only

| Switch | Who it can message once on |
|---|---|
| `acadTransportTripEvents` | no one |

None sends a text or an email.

## One-time setup

Do this **before** merging: a workflow that names a missing environment creates it with no reviewer. It would still fail, having no role and no tenant id, but the environment must be protected before the secrets go in.

**GitHub**, repository Settings, Environments, New environment `feature-switches`:

1. Required reviewers: the repository owner. Leave "Prevent self-review" off.
2. Turn off "Allow administrators to bypass configured protection rules".
3. Deployment branches and tags: Selected, add `main`.
4. Environment variable `AWS_REGION`.
5. Environment secrets `TENANT_ID_TEST`, `TENANT_ID_PILOT`, and (after the next step) `AWS_ROLE_ARN`. The test-only switches do not run until `TENANT_ID_PILOT` is set, because the script needs it to refuse the pilot. Each run for the pilot still needs its own approval.

**AWS**, IAM, Roles, Create role, custom trust policy, name `edforge-github-oidc-feature-switches`:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Federated": "arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com" },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": { "StringEquals": {
      "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
      "token.actions.githubusercontent.com:sub": "repo:shoaibrain/edforge:environment:feature-switches"
    } }
  }]
}
```

Inline permissions policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["ssm:GetParameter", "ssm:PutParameter"],
      "Resource": [
        "arn:aws:ssm:<REGION>:<ACCOUNT_ID>:parameter/edforge/core-flags/academics",
        "arn:aws:ssm:<REGION>:<ACCOUNT_ID>:parameter/edforge/core-flags/identity",
        "arn:aws:ssm:<REGION>:<ACCOUNT_ID>:parameter/edforge/core-flags/finance"
      ]
    },
    {
      "Effect": "Allow",
      "Action": "dynamodb:Query",
      "Resource": "arn:aws:dynamodb:<REGION>:<ACCOUNT_ID>:table/edforge-identity-basic",
      "Condition": { "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": ["<TEST_TENANT_ID>", "<PILOT_TENANT_ID>"] } }
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:GetItem", "dynamodb:PutItem"],
      "Resource": "arn:aws:dynamodb:<REGION>:<ACCOUNT_ID>:table/edforge-academics-basic",
      "Condition": { "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": ["<TEST_TENANT_ID>", "<PILOT_TENANT_ID>"] } }
    },
    {
      "Effect": "Allow",
      "Action": "dynamodb:Query",
      "Resource": "arn:aws:dynamodb:<REGION>:<ACCOUNT_ID>:table/edforge-academics-basic/index/GSI3",
      "Condition": { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["TENANT#<TEST_TENANT_ID>#*", "TENANT#<PILOT_TENANT_ID>#*"] } }
    }
  ]
}
```

What the policy cannot narrow: IAM cannot limit a write to one switch inside a parameter, or to one kind of item inside the academics table. The script does that, so review changes to these files as access changes.

## Running one

Actions, pick the workflow, Run workflow (branch `main`), choose, Run. Open the run, Review deployments, tick `feature-switches`, Approve and deploy. Read the first job's summary, then approve the second the same way, or reject it to change nothing.
