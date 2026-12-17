# Moving a tenant into a user pool of its own (#1785)

New tenants get their own pool from the provisioner once `CDK_PARAM_POOL_PER_TENANT=true`. This page covers an **existing** tenant, such as the pilot, whose users live in the shared BASIC pool.

> Owner-only. Never run `--apply`, `--publish` or `--rollback` against a pilot tenant without the owner's explicit yes for that tenant and that window. Rehearse on Floci or on the internal test tenant first.

## How the move works

The move is lazy. The tenant's pool is created with the user-migration trigger (`edforge-tenant-user-migration`, controlplane-stack). A user who is not yet in the new pool moves the first time they sign in (their shared-pool password is checked) or ask for a password reset. The trigger copies email, tenant, role, tier and tenant name, and sets `custom:edforgeUserId` to the user's existing stable id, so every row keyed by user id stays theirs. Shared-pool users are never changed or deleted.

A refusal looks the same as an unknown user. The trigger never reveals whether an email exists in another tenant.

## Before you start

1. The whole #1785 stack is deployed: #2076, #2077, #2082, #2084, #2085, #2091, #2092, #2094, and the PR that adds the trigger.
2. Every shared-pool user of the tenant has `custom:edforgeUserId`. Run `scripts/operations/identity-backfill-stable-user-id.ts` (dry run first, then `--apply` with the owner's yes). The migration script refuses to go on until this is true.
3. The frontend can point this tenant at its own pool. Its sign-in must use `USER_PASSWORD_AUTH` while users are moving, because Cognito does not call the migration trigger on an SRP sign-in. **Not built yet:** the tenant-config endpoint and the frontend change.

## Steps

```bash
npx ts-node --compiler-options '{"module":"commonjs"}' scripts/operations/identity-migrate-tenant-pool.ts \
  --tenant <tenantId> --region <region>                                   # dry run: preconditions and plan
  ... --apply   --confirm-tenant <tenantId>                               # create the pool + client with the trigger (trusted by nothing yet)
  ... --publish --confirm-tenant <tenantId>                               # cutover: authorizer, services and identity use the new pool
```

Each step is recorded in `${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}/identity-migrate-tenant-pool-<tenantId>.json` (mode 0600, never committed). A re-run resumes where the last one stopped. Exit codes: 0 done or nothing to do, 2 dry run with steps planned, 3 a precondition failed, 1 error.

Publish only together with the frontend cutover for that tenant. From publish on, the authorizer and the services refuse any token that claims this tenant but comes from another pool, so the tenant's old shared-pool logins stop working at once (within the 5-minute registry cache). Users who have not moved can still move: the trigger checks their password against the shared pool directly.

## Rollback

```bash
... --rollback --confirm-tenant <tenantId>
```

This withdraws the pool from `/edforge/tenant-idp/`, which also lifts the refusal of the tenant's shared-pool logins. The authorizer and the services stop accepting its tokens (within the authorizer's 5-minute set cache plus its 30-second result cache), and identity manages the tenant in the shared pool again. Point the frontend back at the shared pool at the same time. The new pool is kept; delete it by hand once nothing needs it.

What rollback cannot undo:

- A password a user changed in the new pool is not carried back. That user signs in with their old password, or resets it.
- A user created in the new pool after publish (a new staff login) exists only there. List those before rolling back and recreate them in the shared pool.

## Known gaps before the pilot cutover

- After publish, identity manages the tenant's users in the new pool only. An admin action (disable, resend invitation, change email) on a user who has not moved yet fails with "user not found" until that user signs in once. Close this before the pilot cutover: either a migration-aware fallback in identity, or a final forced move of the stragglers.
- TOTP secrets cannot be moved. A user whose sign-in needs a second factor is not moved on sign-in (the password alone would get them in); they move through "Forgot password" and set MFA up again.
- The stragglers' forced reset (the last step in #1785) is not built.
- Not rehearsed on Floci yet, and nothing here has run against AWS.
