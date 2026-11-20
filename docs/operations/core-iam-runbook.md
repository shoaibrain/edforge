# Platform Core — operator runbook (CORE-13.G04)

How to operate identity, people and access in production. The policy decisions it follows are in
[core-iam-policy-v1.md](../decisions/core-iam-policy-v1.md). Never paste tenant ids, user ids,
emails, ARNs or tokens into a GitHub issue or a committed file; keep them in your terminal.

## 1. Runtime flags

One SSM String parameter per service, `/edforge/core-flags/<service>` (`identity`, `academics`,
`finance`), holding a JSON object of flag → mode. Services cache the value for **60 seconds**.

- A missing parameter, a missing key or a malformed value reads as `off`, the old behaviour.
- An SSM error keeps the last good value; `CoreFlagReadFailed` counts those errors.
- The stack never creates or overwrites the parameter. A flip is a `put-parameter`, with no deploy.
- Valid modes: `off`, `warn`, `enforce`, `on`, `dual`, `inline`, `queue`. Use only the modes a flag lists.

Flags that are still read by the code:

| Service | Flag | Live value | What `on` does |
|---|---|---|---|
| identity, academics | `principalPortalGrant` | `on` | A Principal may grant parent and student portal access at their own school (POL-08) |
| identity | `inviteOnlyAccounts` | not set (`off`) | Accounts are created only through invitations (POL-10) |
| academics | `studentLoginExplicit` | `on` | A student login is created only by the explicit action (POL-06) |
| academics | `ownFamilyView` | `on` | A linked guardian or student sees their own family only (POL-04) |
| academics | `historicalStudentView` | `on` | After a transfer the old school keeps a read-only projection (POL-05) |
| academics | `guardianAccessLifecycle` | `on` | Withdraw, graduate and transfer update guardian and student access; access ends 90 days later (POL-05) |
| identity, academics, finance | `versionCheck` | see the deploy ledger | Updates to USER, ROLE, STAFF and STUDENT fail with 409 `VERSION_CONFLICT` if the row changed after it was read |

Flip one flag (read, edit, write back the whole object):

```bash
aws ssm get-parameter --name /edforge/core-flags/academics --query Parameter.Value --output text
aws ssm put-parameter --name /edforge/core-flags/academics --type String --overwrite \
  --value '{"studentLoginExplicit":"on","ownFamilyView":"on"}'
```

After a flip: wait 60 seconds, run `npm run core:smoke` against an internal tenant, and watch the
`EdForge/Core` metrics (`CoreFlagReadFailed`, `IamFailure`) and the service logs for 5xx.
Rollback is the same `put-parameter` with the previous value.

## 2. Revocation SLA

- Revoking a session, suspending a user or ending employment refuses that session's tokens in
  identity, academics and finance **within 30 seconds** (each service caches the session row for 30 s).
- A token whose session row is missing (sessions from before the session register) is let through,
  so an old token is not wrongly refused.
- ID tokens last 60 minutes. Revocation does not wait for them to expire.
- To check a revocation: the revoked token gets 401 from all three services, and the user's other
  sessions still get 200. `GET /users/{id}/timeline` (TenantAdmin) shows the revocation.

## 3. Invite recovery

A user who never received or lost their invitation:

1. `GET /users/{id}/invitations` (TenantAdmin) lists the invitations sent, newest first.
2. `POST /users/{id}/invitations` resends it, or issues a new one if it has lapsed.
3. A user who has signed in but still reads `pending` is reported by the nightly reconcile as R2 and
   fixed by the 8.B02 backfill (dry run first).

Admin-chosen passwords and admin-asserted email verification are not allowed (POL-10).

## 4. Portal triage (GP-01)

A parent says the portal shows no children, or the guardian shows "Portal Access" but
"Grant Portal Access" is still offered:

1. Find the account: `GET /schools/{schoolId}/users/lookup?email=` (TenantAdmin, or a Principal or
   VicePrincipal at the school) returns the user and their account status, or 404.
2. 404: the parent has no account. Grant portal access from the guardian's row.
3. Found and active: repair the link with
   `POST /academics/students/{id}/guardians/{guardianId}/repair-link?schoolId=`. It links the guardian
   to that account, and the parent's children list then returns the child.
4. Found but disabled: the repair refuses with `ACCOUNT_DISABLED`. Re-enable the account first, if
   that is right, then repair.
5. The nightly reconcile reports remaining cases as R5 (`PORTAL_FLAG_WITHOUT_LINK`, `LINK_WITHOUT_USER`,
   `LINK_TO_OTHER_TENANT_USER`, `USER_NOT_PARENT_AT_SCHOOL`).

## 5. Offboarding checklist

**A staff member leaves**

1. Preview: `PATCH /staff/{staffId}/employment-status?dryRun=true` returns the effect plan and writes nothing.
2. Apply the same call without `dryRun`. A future `effectiveDate` schedules it.
3. Effects (POL-02): staff-derived grants end, TenantAdmin is removed, sessions end, and the login is
   disabled unless another active grant (for example Parent) remains. `suspended` disables the login
   and keeps grants; `on_leave` changes nothing.
4. The last TenantAdmin cannot be terminated (`LAST_TENANT_ADMIN`). Promote another admin first.
5. Archive, do not delete (POL-07).
6. Check: R3 (active role on ended staff) and R6 (ended staff with login enabled) stay at 0.

**A student leaves or transfers**

Withdraw, graduate or transfer from the student's record. Guardians keep read-only access for
90 days, then it ends; on transfer, access moves to the new school (POL-05).

**A tenant is removed**

Delete it from AdminWeb. The deprovisioner refuses any tenant with no METADATA row, no `tenantTag`,
or the `production` tag; a production tenant needs `scripts/tenant/offboard.ts`, which sets
`confirmProduction`. Check the result with
`TENANT_ID=… EXPECT=deprovisioned npx tsx scripts/smoke-tests/tenant-lifecycle-lambda.ts`.

## 6. Nightly reconciliation

`CoreReconcile` runs every night and publishes `ReconcileFindings` per check to `EdForge/Core`.
Run it by hand, read-only:

```bash
npx tsx scripts/operations/core-iam-reconcile.ts --region <region> --tenant <tenant id> \
  --identity-table edforge-identity-basic --academics-table edforge-academics-basic \
  --user-pool-id <pool id> --csv /tmp/edforge-deploys/recon.csv
```

| Check | Means | Fix |
|---|---|---|
| R1 | Cognito group and USER rows disagree | Investigate before changing anything |
| R2 | Signed in but `pending` | 8.B02 backfill |
| R3 / R6 | Ended staff still has a role / an enabled login | `core-staff-lifecycle-repair.ts` |
| R4 | Staff and user links disagree | Investigate |
| R5 | Guardian portal link broken | Portal triage above |
| R8 | Staff assignment rows and the embedded list disagree | `core-staff-assignment-repair.ts` |
| R12 | TenantAdmin count | Informational |

Every repair script is a dry run unless given `--apply --confirm <tenant name>`. Review the dry run
first. Student counts are reconciled separately: [core-student-counts.md](core-student-counts.md).
