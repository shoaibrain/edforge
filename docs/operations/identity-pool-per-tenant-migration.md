# Moving a tenant into a user pool of its own (#1785)

New tenants get their own pool from the provisioner once `CDK_PARAM_POOL_PER_TENANT=true`. This page covers an **existing** tenant, such as the pilot, whose users live in the shared BASIC pool.

> Owner-only. Never run `--apply`, `--publish` or `--rollback` against a pilot tenant without the owner's explicit yes for that tenant and that window. Rehearse on Floci or on the internal test tenant first.

## How the move works

The move is lazy. The tenant's pool is created with the user-migration trigger (`edforge-tenant-user-migration`, controlplane-stack). A user who is not yet in the new pool moves the first time they sign in (their shared-pool password is checked) or ask for a password reset. The trigger copies email, tenant, role, tier and tenant name, and sets `custom:edforgeUserId` to the user's existing stable id, so every row keyed by user id stays theirs. Shared-pool users are never changed or deleted.

A refusal looks the same as an unknown user. The trigger never reveals whether an email exists in another tenant.

## Before you start

1. The whole #1785 stack is deployed: #2076, #2077, #2082, #2084, #2085, #2091, #2092, #2094, and the PR that adds the trigger.
2. Every shared-pool user of the tenant has `custom:edforgeUserId`. Run `scripts/operations/identity-backfill-stable-user-id.ts` (dry run first, then `--apply` with the owner's yes). The migration script refuses to go on until this is true.
3. The frontend can point this tenant at its own pool and signs in with `USER_PASSWORD_AUTH` while users are moving. See [Frontend sign-in spec](#frontend-sign-in-spec). The backend read is built (`GET /tenants/sign-in-config`); the frontend change is not.

## Steps

```bash
npx ts-node --compiler-options '{"module":"commonjs"}' scripts/operations/identity-migrate-tenant-pool.ts \
  --tenant <tenantId> --region <region>                                   # dry run: preconditions and plan
  ... --apply   --confirm-tenant <tenantId>                               # create the pool + client with the trigger (trusted by nothing yet)
  ... --publish --confirm-tenant <tenantId>                               # cutover: authorizer, services and identity use the new pool
```

Each step is recorded in `${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}/identity-migrate-tenant-pool-<tenantId>.json` (mode 0600, never committed). A re-run resumes where the last one stopped. Exit codes: 0 done or nothing to do, 2 dry run with steps planned, 3 a precondition failed, 1 error.

Publish only together with the frontend cutover for that tenant. From publish on, the authorizer and the services refuse any token that claims this tenant but comes from another pool, so the tenant's old shared-pool logins stop working at once (within the 5-minute registry cache). Users who have not moved can still move: the trigger checks their password against the shared pool directly.

## Finishing the move: users who never sign in

The trigger moves a user only when they sign in or reset their password. Some users never come back, and until they move, identity cannot manage them (it now looks only in the tenant's pool). A week or so after publish, finish the move:

```bash
npx ts-node --compiler-options '{"module":"commonjs"}' scripts/operations/identity-finish-tenant-pool-move.ts \
  --tenant <tenantId> --region <region>                                   # dry run: who moved, who did not, what would change
  ... --apply         --confirm-tenant <tenantId>                         # create the rest in the tenant pool, add everyone to the tenant group
  ... --retire-shared --confirm-tenant <tenantId>                         # disable the moved users' shared-pool accounts
```

- `--apply` creates each user who has not moved with the same username, attributes and `custom:edforgeUserId`, and a random password nobody knows. **No email is sent.** Those users sign in with "Forgot password" (the reset code goes to their verified email). Whether and how to tell them is the owner's call; the tool never messages anyone.
- `--apply` also creates the tenant group in the tenant pool and adds every user to it. The lazy trigger cannot add groups, and the nightly reconcile reads group members, so run `--apply` before the first reconcile that matters.
- `--retire-shared` runs only once nobody is left to move. The API already refuses the tenant's shared-pool tokens from publish on; disabling the old accounts also stops the old password from signing in at Cognito at all, and keeps them from coming back if the pool is ever withdrawn by mistake.
- The state file is `${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}/identity-finish-tenant-pool-move-<tenantId>.json` (0600). Every change is recorded as it happens, so a re-run resumes. Exit codes are the same as the migration script's.

Undo:

```bash
... --undo --confirm-tenant <tenantId>
```

This re-enables the shared accounts the tool disabled. While the pool is still published it deletes nothing else, because the accounts it created may be in use. After the migration script's `--rollback`, run `--undo` again: it then deletes the tenant-pool accounts the tool created, except any that changed after creation (most likely a user who set their own password), which are listed and kept. Group memberships are left in place; they are harmless in a withdrawn pool.

## Rollback

```bash
... --rollback --confirm-tenant <tenantId>
```

This withdraws the pool from `/edforge/tenant-idp/`, which also lifts the refusal of the tenant's shared-pool logins. The authorizer and the services stop accepting its tokens (within the authorizer's 5-minute set cache plus its 30-second result cache), and identity manages the tenant in the shared pool again. Point the frontend back at the shared pool at the same time. The new pool is kept; delete it by hand once nothing needs it.

What rollback cannot undo:

- A password a user changed in the new pool is not carried back. That user signs in with their old password, or resets it.
- A user created in the new pool after publish (a new staff login) exists only there. List those before rolling back and recreate them in the shared pool.
- If `--retire-shared` ran, run `identity-finish-tenant-pool-move.ts --undo` too, or moved users stay disabled in the shared pool.

## Frontend sign-in spec

For the frontend project. Nothing here changes until a tenant is published with its own pool.

1. **Which pool.** Before sign-in the app needs the tenant's `userPoolId` and `appClientId`. A public read returns only `{ userPoolId, appClientId, region, migrating }`, from the `/edforge/tenant-idp/pool-<tenantId>` parameter, falling back to the shared pool: `GET /tenants/sign-in-config?subdomain=<slug>` (public, own stage throttle, five-minute cache). `migrate --publish` writes `migrating: true` on the parameter; `finish --retire-shared` rewrites it without the mark, and `finish --undo` after a retire puts the mark back. The route's throttle (50 rps, burst 100) is shared by every school, so one caller can use it up for everyone. The page should retry a 429 or 5xx with backoff, keep the last good answer for each tenant, and fall back to the shared pool only when it has no saved answer for that tenant.
2. **Username case.** Lowercase the typed email before sign-in. The shared pool's usernames are lowercased emails, and the migration trigger looks the username up exactly as given.
3. **Sign-in flow.** While `migrating` is true, sign in with `USER_PASSWORD_AUTH` (`signIn` with `authFlowType: 'USER_PASSWORD_AUTH'` in Amplify v6, or `InitiateAuth` with that flow). Cognito does not call the migration trigger on an SRP sign-in, so an SRP attempt fails with "user not found" for a user who has not moved. After the move is finished (`--retire-shared` done), switch back to SRP.
4. **Errors.** A refused move reads exactly like an unknown user or a wrong password (`NotAuthorizedException` / `UserNotFoundException`). Show the usual "email or password is incorrect" and offer "Forgot password"; never say the account exists elsewhere.
5. **Forgot password.** Unchanged API. For a user who has not moved, Cognito runs the trigger and then sends the reset code from the tenant's pool. For a user created by `--apply`, this is how they set a password.
6. **MFA.** A user who had TOTP set up is asked to enrol again after moving (`MFA_SETUP` challenge). Check that the sign-in screen handles that challenge (not verified from here).
7. **Tokens.** Tokens from the tenant's pool carry the same `custom:tenantId`, `custom:userRole` and `custom:edforgeUserId` claims. The API accepts them with no change in the app. Refresh must use the same pool's client that issued the token.
8. **Rollback.** If the tenant is rolled back, the config read returns the shared pool again. Users signed in with tenant-pool tokens get 401 within about 5 minutes and must sign in again.

## Floci rehearsal (run before any pilot cutover)

Not yet run. Uses `scripts/floci/` from PR #2036 (not merged yet: run from a branch that has both #2036 and this stack). All steps are local; no AWS account.

1. Start Floci and deploy the stacks: `bash scripts/floci/up.sh && bash scripts/floci/wire.sh`. `CDK_PARAM_POOL_PER_TENANT` can stay off; moving an existing tenant does not need it.
2. Onboard a test tenant into the shared pool: `bash scripts/floci/onboard.sh`. Create two more users in its group: one who will sign in, and one who will not.
3. Backfill the stable id: `identity-backfill-stable-user-id.ts --apply`, pointed at Floci (`AWS_ENDPOINT_URL=http://localhost:4566`, account `000000000000`).
4. `identity-migrate-tenant-pool.ts` dry run (expect exit 2), `--apply` (expect a pool `edforge-tenant-<id>` with the trigger), then `--publish`.
5. Sign in as the first user with `USER_PASSWORD_AUTH` against the **new** pool's client with their old password. Expect tokens, a new `sub`, and `custom:edforgeUserId` equal to the old id. Call `GET /users/me` through API-B with the token and expect 200 with the same profile. Try a wrong password and a user of another tenant: both must read as "user not found".
6. `identity-finish-tenant-pool-move.ts` dry run (expect one user to create), `--apply`, then confirm the second user exists in the new pool, every user is in the tenant group, and the core reconcile reports no new findings for the tenant.
7. `--retire-shared`, then confirm the shared-pool password of a moved user is refused.
8. Roll back: `identity-finish-tenant-pool-move.ts --undo` (re-enables shared accounts), `identity-migrate-tenant-pool.ts --rollback`, then `--undo` again (deletes the created accounts). Confirm shared-pool sign-in works again for both users, and a tenant-pool token gets 401 once the authorizer cache expires.
9. Deprovision the test tenant and confirm the pool and its parameter are gone.
10. Record a sanitized summary (no ids) in `docs/architecture/` like `signup-floci-rehearsal.md`.

Floci limits to keep in mind (from `scripts/floci/FIDELITY.md`): token issuers use the Floci host, and IAM enforcement differs from AWS for index reads. The tag-conditioned Cognito grants from #2082 and #2091 must still be confirmed once in non-prod AWS.

## Known gaps before the pilot cutover

- The frontend change above is not built.
- Core reconcile's "linked from outside the tenant" check looks in the tenant's own pool only. After the move, a user linked from the shared pool or another tenant's pool can show up there as a finding even when nothing is wrong. That check only reports; it changes nothing. The sign-in config read is cached for five minutes, so allow that long after `--publish` or `--retire-shared` before the new flow is seen everywhere.
- TOTP secrets cannot be moved. A user whose sign-in needs a second factor is not moved on sign-in (the password alone would get them in); they move through "Forgot password" and set MFA up again.
- Between publish and `--apply` of the finishing step, identity admin actions on a user who has not moved fail with "user not found". Keep that window short.
- The nightly reconcile looks guardian ids up in the pool by `sub` (`lookUpInPool`). A moved guardian has a new `sub`, so that informational check can report them until it looks them up by `custom:edforgeUserId` (Cognito cannot filter on a custom attribute; it needs a scan of the pool). Group members are already matched by their stable id.
- Production tenant pools have deletion protection copied from the shared pool, so deprovisioning a production tenant keeps its pool and emails the operator, who turns protection off and deletes it.
- Not rehearsed on Floci yet, and nothing here has run against AWS.
