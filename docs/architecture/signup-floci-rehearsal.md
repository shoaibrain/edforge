# Sign-up rehearsal on Floci (2026-12-16)

The full public sign-up path was rehearsed with `CDK_PARAM_SIGNUP_ENABLED=true` on Floci, the local AWS emulator from `scripts/floci/` (#2036). The emulator ran the real CDK app: `shared-infra-stack`, `controlplane-stack` with the sign-up service, `core-appplane-stack` and `tenant-template-stack-basic`. No AWS account was used. Emulator-only results: see `scripts/floci/FIDELITY.md` for what Floci does not prove.

## Result

The path works end to end after one fix, which is in this PR. The provisioner called `POST /tenants`. SBT authorizes that route with IAM, not JWT, because only its registration service calls it. So the machine token got 403, and no signed-up school would ever have been provisioned. The same template is deployed to AWS (`POST /tenants AWS_IAM` in the synthesized `controlplane-stack`), so this would have failed in production too. The provisioner now registers the tenant through `POST /tenant-registrations`, the JWT route AdminWeb uses.

A second problem showed up during the same run. SBT assigns the tenant id itself (`create_tenant` sets `uuid4()`) and ignores the one in the request. A re-delivered `SignupApproved` therefore registered a second tenant: two SBT tenants and two Cognito admins for one sign-up. The deterministic tenant id never made the call idempotent. The provisioner now first looks for a tenant whose SBT record carries the sign-up id (`GET /tenants`, paginated) and treats one as done.

## What was checked

| Step | Result |
|---|---|
| `POST /signup` with a CAPTCHA the verifier rejects | 400 `CAPTCHA`, nothing written |
| `POST /signup` (GENERIC) | 202. Rows written: request (`pending_verify`, terms version, server time, IP /24 prefix), verify token, e-mail lock, two rate counters. Verification e-mail sent with the link |
| Before verification | No PLAN row, no trial counter, no SBT tenant or registration, no identity row, provisioner never invoked |
| Verify with a wrong token | 400 `INVALID_TOKEN` |
| Verify with the right token, then again | `pending_approval` both times; still nothing provisioned |
| `review.ts list` | Lists the verified GENERIC sign-up |
| `review.ts approve` with `PLATFORM#CAPS/TRIALS` not seeded | Refused, "No trial slot is free" (owner step 3) |
| `review.ts approve` after seeding | Approved, `AUDIT#…#approve` row with the actor, trial counter 1, `SignupApproved` emitted |
| Provisioning (before the fix) | Provisioner: `POST /tenants answered 403` |
| Provisioning (after the fix) | Registration → onboarding → tenant provisioner → seeder → success event → sign-up worker. The request is `provisioned` with the SBT tenant id, and `contactEmail` is removed. `{tenantId}/PLAN` is `FREE_TRIAL`, `trial`, ends 60 days later. `{tenantId}/CONSENT#terms#2026-12-v1` is present. The SBT tenant record has tier BASIC, tag `production`, the archetype and `signupId`. The identity `METADATA` and `SETTINGS#WORKSPACE` rows are present, and there is one tenant admin in the tenant's group |
| PABSON sign-up | Verify returns `approved` straight away. IEMIS lock `LOCK#emis#FL-001` (code uppercased), provisioned as above |
| A second `SignupApproved` for the same sign-up, 8 s later | One SBT tenant, not two (provisioner outcome `exists`) |
| Row forced back to `approved` and the event re-delivered | Lookup finds the tenant: outcome `exists`, no new tenant, no refusal |
| A second PABSON sign-up with the same IEMIS code | The request is accepted (202), and verify answers 409 `SCHOOL_TAKEN` |
| `review.ts reject` | `rejected` with the reason, `contactEmail` removed, 30-day ttl, `AUDIT#…#reject` row; nothing provisioned |

## Not covered

- Real Cloudflare Turnstile: a local stand-in answered the site-verify call (success only for one test token). The real secret is an owner step.
- Real SES delivery: Floci records the message, and the link was read from the record.
- IAM: run with Floci's IAM enforcement off; the rehearsal did not run `up.sh --enforce`.
- The registration status callback (SBT's API destination; a known Floci gap) and the alarm and DLQ terms.

## Floci-only wiring used (not product changes)

For the Floci thread to fold into `scripts/floci/` if it wants the sign-up path there:

- Point the provisioner's `TOKEN_ENDPOINT` at `https://floci:4566/cognito-idp/oauth2/token` (Floci does not answer `*.amazoncognito.com`).
- Create the Turnstile secret, set `TURNSTILE_SECRET_ARN` on `edforge-signup-api` to its real ARN, and run a site-verify stand-in on the Floci network under the alias `challenges.cloudflare.com`, with its certificate trusted through `NODE_EXTRA_CA_CERTS`.
- Create the SES identity for `CDK_PARAM_SIGNUP_FROM`, seed `PLATFORM#CAPS/TRIALS`, and read the link from `/_aws/ses`.
