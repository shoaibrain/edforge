# EdForge Platform Core — Sprint & Ticket Plan

**Scope:** identity, user accounts, roles, staff, guardians, and the parent and student portals.

**Status:** plan for owner approval. Nothing in it is implemented.

**Inputs**
- [EDFORGE_IAM_PEOPLE_AUDIT.md](EDFORGE_IAM_PEOPLE_AUDIT.md) — findings SEC, XM, LC, GP, UX, DATA and the POL decisions.
- [UI_WALKTHROUGH_EVIDENCE.md](UI_WALKTHROUGH_EVIDENCE.md) — live confirmation, plus new findings SEC-16..18, LC-15 and UX-19..22.
- [EDFORGE_CORE_PRODUCTION_READINESS_PLAN.md](EDFORGE_CORE_PRODUCTION_READINESS_PLAN.md) — epics C0–C11. This document re-cuts those epics into deployable vertical slices and supersedes its sprint order.
- [CORE_IAM_TEST_MATRIX.md](CORE_IAM_TEST_MATRIX.md).

**Source baseline:** backend `7f5cbe0`, frontend `origin/main` `751f501`. Re-check file:line references against `origin/main` when a ticket is cut.

**Path abbreviations**
| Prefix | Path |
|---|---|
| `ID/` | `server/application/microservices/identity/src/` |
| `AC/` | `…/academics/src/` |
| `FIN/` | `…/finance/src/` |
| `LIB/` | `server/application/libs/` |
| `TST/` | `server/application/test/` |
| `LC/` | `server/lib/bootstrap-template/lambda/tenant-lifecycle/` |
| `FE/` | `edforge-saas-frontend/` |

**Revision 2 — delivery workflow.** The unit of delivery is the sprint:
- ticket branches merge into a sprint branch named after the sprint, in both repos;
- each sprint ships in one deployment, run by a separate deployer agent that works from GitHub (§0.1, §0.5);
- a design consult with the UI/UX designer precedes every frontend wave (§0.6a);
- removals that must wait until their callers have moved off now ride the next sprint's deploy: `/internal/*` routes → 4.B14, dead auth endpoints → 10.B06, authorizer enforcement → 10.B07.

**Review history:** a reviewer subagent read the first draft against the audit, the walkthrough and the source. Its corrections are folded in. The main changes:
- reuse the existing test harnesses;
- runtime flags instead of stack deploys;
- a deploy-drift gate before every release;
- a dual-key rotation;
- service-to-service callers listed for every tightening;
- the outbox and the job-context change moved earlier;
- CORS entries for new headers;
- warn-mode for every tightening;
- smaller sprints;
- a shared-types publish ticket per sprint;
- session reuse keyed on `origin_jti`;
- a full design-review gate;
- added tickets for XM-04, XM-05, POL-01, POL-13, token storage, PII logging and XM-06.

---

## 0. How this plan works

### 0.1 Delivery workflow: one sprint, one deployment
**The unit of delivery is the sprint, not the ticket.** Every ticket is built on its own feature branch and reviewed on its own. All of a sprint's tickets collect on one **sprint branch**, and the sprint ships as a whole in one deployment.

```
 Kickoff                 BE wave                    Design consult (parallel)    FE wave                    Release
 ──────────────────      ───────────────────────    ─────────────────────────    ───────────────────────    ─────────────────────────────
 sprint branches cut  →  ticket branch → PR into →  designer gets the API     →  ticket branch → PR into →  deployer: deploy PR, BE stacks
 from origin/main in     the BE sprint branch       contract + affected          the FE sprint branch       in one run (already dark),
 both repos; ticket      (one PR per ticket)        screens/states; returns      built against the LIVE     FE promoted, flags flipped,
 issues cut as        →  BE sprint deploy (DARK)    a signed-off design;         dark API → Vercel          persona smoke, 30-min watch,
 sub-issues              flags off/warn             FE tickets revised to it     Preview → design review    sanitized report → owner merges
```

**Branches and pull requests**
| Item | Rule |
|---|---|
| Sprint branch | `sprint/core-s<N>-<slug>` (names in §0.8). Cut from `origin/main` at kickoff, in **both** repos, with the same name. |
| Ticket branch | `core/s<N>/<ticket-id>-<slug>`, for example `core/s1/1.B03-families-staff-only`. Cut from the sprint branch. |
| Ticket PR | Ticket branch → **sprint branch**. Title `CORE-<id>: <summary>`; body `Closes <ticket issue>`. Reviewed and merged one at a time. It never targets `main`. |
| Keeping current | Merge `main` into the sprint branch regularly, and always right before the deploy PR. Other work (Finance) keeps landing on `main`. |
| Deploy PR | `deploy(core): Sprint <N> — <slice>`, sprint branch → `main`, opened by the deployer (§0.5). One per repo per sprint. The owner merges. |
| After merge | The deployer closes the ticket PRs and issues with "merged via #N" and closes the sprint issue. |

**Tracking**
- Each repo has one **sprint issue** per sprint (umbrella, with the ticket checklist) and one **tracker**.
- At kickoff, each checklist item in the sprint issue becomes a **ticket issue**, attached as a GitHub sub-issue. Ticket issues are cut per sprint, not all up front, because tickets are refined as earlier sprints land and after the design consult.

**Order inside a sprint**
1. **BE wave.** All backend tickets merge into the backend sprint branch.
2. **BE sprint deploy, dark.** One deploy of the backend sprint branch with every new behaviour **dark**: additive fields, routes no client calls yet, or runtime flags in `off`/`warn`. This proves the contracts against the running service before any UI depends on them.
3. **Design consult** (§0.6a), which starts in parallel with the BE wave, because it needs only the API contract.
4. **FE wave.** Starts when the dark deploy is live **and** the design is signed off. Frontend tickets merge into the frontend sprint branch, built and checked on Vercel Preview against the live API, and end with the design review (§0.6b).
5. **Release.** The FE sprint build goes to production and the sprint's flags flip, in the same window. Users see the sprint arrive at once.

If FE work finds a backend defect, the fix is a ticket PR into the backend sprint branch plus a patch deploy. That is the exception, not the routine.

**One deployment per sprint — what that implies**
- **Staging inside a sprint is done with runtime flags (§0.4), not extra deploys.** "Warn first, then enforce" is a flag change after the deploy. It may run into the next sprint as a carry-over item, and needs no release.
- **Anything that must wait until callers have moved off goes into the next sprint's deploy.** That covers route and endpoint removals, flag removals (`B99` tickets) and dropping old keys.
- **A sprint that touches several stacks deploys them in one run, in a fixed order:** `tenant-template-stack-basic` → `shared-infra-stack` (routes, CORS, authorizer) → `controlplane-stack`. A route addition is safe in this order because the handler is live before the route.
- **Sprints deploy strictly one at a time.** Implementation of sprint N+1 may start on its own sprint branch while sprint N is being released. Before N+1's deploy PR, `main` (now containing N) is merged into it.

**Every tightening starts in `warn`.** This covers any refusal a legitimate caller could hit, including service-to-service calls. A tightening moves to `enforce` only after its warn metric shows zero unexpected callers for the stated window.

### 0.2 Definition of done for every ticket
A ticket is **one ticket branch, one PR into the sprint branch, one concern**. It must:
1. carry its own tests (unit, role-table, integration, vitest or Playwright), or a named non-test validation (script output, `cdk diff`, CDK assertion, signed document, screenshot set) where tests do not apply;
2. pass the local gates for its repo (§0.3), with sanitized gate output pasted on the PR — GitHub Actions minutes are exhausted, so this is the evidence until CI returns (13.G05);
3. update in the same PR:
   - `__tests__/module-wiring.spec.ts`, for any new provider or guard;
   - `scripts/audit/authz-allowlist.txt`, for any authorization change;
   - `tenant-api-prod.json` + `route-map.json`, then `npm run openapi:generate`, for any route change;
   - the CORS `Access-Control-Allow-Headers` in API-B, for any new request header;
4. read new fields with defaults, so old rows and old clients keep working;
5. name its rollback: a flag value, a revert plus redeploy, or a compensating script.

### 0.3 Local gates
**Backend**
- `npm run typecheck`
- `npm run lint`
- `npm test`, plus `test:identity` / `test:academics` for the affected service
- `npm run test:integration` (LocalStack or DynamoDB Local via `LOCALSTACK_ENDPOINT`)
- `npm run test:scripts` (when scripts change)
- `npm run lint:routes`
- `npm run openapi:check`
- `npm run lint:authz`
- `npm run typecheck:cdk`
- `cdk synth` (infra tickets)

**Frontend**
- `pnpm typecheck`
- `pnpm lint`
- `pnpm test`
- `pnpm test:e2e` (mocked, for the flows touched)
- `pnpm lint:test-collection`
- `pnpm build`

### 0.4 Runtime flags (introduced in S0)
Flags live in **one SSM parameter per service**: `/edforge/core-flags/<service>` (one environment per AWS account; `CORE_FLAGS_PARAM_PREFIX` overrides). The value is JSON mapping flag → mode. Services read it through `LIB/common-utils/runtime-flags.ts` with a 60 s cache.
- A missing parameter or missing key means `off` — the old behaviour — and a test enforces this.
- Flipping a flag is an owner-run `aws ssm put-parameter` recorded on the release PR. No stack deploy.
- Each flag gets a removal ticket in the sprint after it reaches its final value.

| Flag | Service | Modes | Introduced in | Removed in |
|---|---|---|---|---|
| `familiesStaffOnly` | academics | off · warn · enforce | 1.B03 | 2.B99 |
| `exportStaffOnly` | academics | off · warn · enforce | 1.B04 | 2.B99 |
| `studentRecordSchoolBinding` | academics | off · warn · enforce | 1.B05 | 2.B99 |
| `roleReadScope` | identity | off · warn · enforce | 1.B07 | 2.B99 |
| `studentReadScope` | academics | off · warn · enforce | 2.B01 | 3.B99 |
| `staffReadScope` | identity | off · warn · enforce | 2.B05 | 3.B99 |
| `revokedRoleNoScope` | academics | off · warn · enforce | 2.B08 | 3.B99 |
| `academicAggregatesStaffOnly` | academics | off · warn · enforce | 2.B09 | 3.B99 |
| `studentWriteSchoolBinding` | academics | off · warn · enforce | 3.B01 | 4.B99 |
| `delegationGuard` | identity | off · warn · enforce | 3.B04 | 4.B99 |
| `grantsWrite` | identity | off · dual · on | 4.B02 | 5.B99 |
| `guardianLinkIndexRead` | academics | off · on | 5.B05 | 6.B99 |
| `portalProvisioningMode` | academics | inline · queue | 5.B07 | 6.B99 |
| `lifecycleRevoke` | identity | off · on | 6.B04 | 7.B99 |
| `sessionRevoke` | identity | off · on | 9.B01 | 10.B99 |

### 0.5 Sprint deployment — handoff to the deployer
The deployer is a separate agent running under a different Claude account with access to the source and the deploy tools. It has **no access to this planning session**, so the handoff happens entirely on GitHub.
- The backend sprint issue's **Release** section is the deployer's runbook.
- The ticket PRs, flags and smoke expectations it relies on are all in the repo.
- Nothing the deployer needs lives only in a chat.

**Handoff (implementation side) — the sprint is ready to deploy when:**
1. every ticket issue in the sprint is closed by a PR merged into the sprint branch;
2. the sprint issue's checklist is ticked, and its Release section lists:
   - the stacks to deploy, in order;
   - the flags and their dark values;
   - the owner-approved scripts (backfills, repairs) with their dry-run commands;
   - the flips and their watch windows;
   - the carry-over items from the previous sprint;
3. `core-iam-smoke.expected.json` on the sprint branch reflects the sprint's dark state (no user-visible change yet), plus a second expectations block for the post-flip state;
4. a comment on the sprint issue says "ready for deploy", naming the sprint branches in both repos.

**Deployment (deployer side) — two phases**

*Phase A — backend dark deploy (end of the BE wave):*
1. Merge `main` into the backend sprint branch. Open `deploy(core): Sprint <N> — <slice>` → `main`.
2. Run the local gates (§0.3) on the sprint branch; paste the sanitized output on the deploy PR.
3. **Drift gate.** Run `git log <last-deployed-sha>..HEAD -- server/application server/lib` and the prod `cdk diff` for every stack in the run. List every function and resource that will change.
   - If a **Finance** function changes because of a Finance PR merged but not yet deployed, get the Finance owner's sign-off on the deploy PR first.
   - `deploy.sh` builds every function from the worktree.
   - A Cognito user-pool **replacement** in any diff stops the deploy.
4. Deploy through `scripts/deploy.sh`, stacks in the order listed (§0.1). Every flag stays at its dark value.
5. Run `npm run core:smoke`. It must match the dark expectations; any difference is a stop.
6. Post a sanitized dark-deploy report on the deploy PR. **The deploy PR stays open:** the FE wave builds against this live API.

*Phase B — release (end of the FE wave, after the design review passes):*
1. Merge `main` into the FE sprint branch; open the FE deploy PR; promote the build to production through Vercel.
2. Run the owner-approved scripts in the order listed (dry-run first; the sanitized counts go on the PR).
3. Flip the sprint's flags in SSM as listed. Each flip is recorded on the PR with the time.
4. Run `npm run core:smoke` against the post-flip expectations, plus the Finance read subset (`finance-term-rehearsal.ts` reads). Hold a 30-minute watch on Lambda Errors and the IAM metrics (10.B03).
5. Add a sanitized report to `docs/deploys/INDEX.md` and run `npm run lint:deploy-evidence`.
6. The owner merges both deploy PRs. The deployer closes the ticket PRs and issues as "merged via #N", closes the sprint issue, and opens the **carry-over** items (later `enforce` flips, watch windows) as a checklist on the next sprint's issue.

**Patch deploys.** A backend fix found during the FE wave: ticket PR into the backend sprint branch, then Phase A steps 2–5 again on the same open deploy PR.

**Rollback.** In order of preference:
1. flip the flag back (SSM, about 60 s);
2. revert the deploy PR and redeploy the previous `main`;
3. a compensating script named in the ticket.

### 0.6a Design consult (every FE wave: `…F-DC` ticket, first)
Runs **before any FE ticket starts**, and in parallel with the BE wave.
- **Who:** the UI/UX designer, with the FE implementer.
- **What the designer gets:**
  - the API contract the sprint's BE wave delivers: fields, statuses, error codes, permissions per persona (the shared-types changes in `S·B00` and the BE ticket text);
  - the screens and personas affected;
  - the states each screen must handle (loading, 403, 5xx, empty, data, plus the sprint's domain states, for example link status);
  - today's screenshots (the 0.F04 baseline);
  - the walkthrough findings the sprint fixes.
- **Output:** a signed-off design spec or mockups, attached to the FE sprint issue, plus any changes to the FE ticket list (tickets added, split or rewritten). **The FE ticket list in this plan is provisional until the consult signs off.**
- **Gate:** FE implementation starts only when the design is signed off **and** the BE dark deploy is live.

### 0.6b Design review gate (every FE wave: `…F-DR` ticket, last)
Runs before the FE build is promoted, and checks the build against the design agreed in the consult.
- **Command:** the owner's `/design…` review pass (exact command name to confirm), plus the CLAUDE.md route→component trace and a `npm run dev:shell` visual check.
- **Inputs:**
  - the Vercel Preview URL;
  - a matrix of every changed screen × each affected persona × states (loading, 403, 5xx, empty, data) × light/dark × mobile width × `en`/`ne`;
  - the BE-only enforcement surfaces from the same sprint (for example 403 screens).
- **Output:** findings rated blocker / major / minor. Each blocker becomes an F-ticket in the same wave, and the review is re-run until no blocker remains. Majors become tickets in the next wave.
- **Evidence:** screenshots attached to the ticket must follow the PII rule — synthetic personas only, no personal emails visible.
- **Baseline:** 0.F04 captures today's IAM screens, so every later review compares against a before state.

### 0.7 Policy decisions
0.B10 records the owner's choice for each decision (recommended defaults are in the audit's POL table). A sprint cannot release until its blocking decisions are signed.

| Sprint | Blocking decisions |
|---|---|
| S2 | POL-03, POL-04, POL-13 |
| S3 | POL-11 |
| S4 | POL-11 |
| S5 | POL-08, POL-12 |
| S6 | POL-02, POL-07 |
| S8 | POL-01, POL-10 |
| S9 | POL-09 |
| S11 | POL-05, POL-06 |

### 0.8 Sprint map
| # | Slice | Demo at the end | Findings |
|---|---|---|---|
| S0 | Delivery runway | Seed synthetic personas; `core:smoke` prints the live probe matrix; runtime flags work; GP-01 rank decided | XM-07, SEC-02, walkthrough Q1/Q3 |
| S1 | Stop the leaks | Probe-matrix rows for export, families, cross-school timeline/sections, role reads, backfill and snapshots flip to 403; lifecycle functions refuse foreign users | SEC-01, 04, 05, 07, 08, 15, 16; XM-03; LC-03 |
| S2 | Read scope | Per-student reads are bound to scope; staff HR is visible only to permitted roles; Parent and Student see no staff or academic admin surfaces | SEC-06, 09, 13, 17; XM-02; POL-13; UX-04 (routes); UX-09 (403) |
| S3 | Write binding and service boundary | Writes are bound to the guard school; delegation is enforced; `/internal/*` is off the public API; tenant comes from the auth context | XM-01, XM-06, SEC-03, SEC-15 (full), XM-03 (check-duplicate) |
| S4 | Truthful roles and audit trail | A Teacher who is also a Parent keeps both roles; every role change has an audit row; the UI hides actions the backend refuses | LC-05, DATA-01, 03, 11; UX-04; UX-08; GP-06 (BE) |
| S5 | Guardian link and parent portal | The GP-01 parent sees their child; operators see and repair link status; portal errors are honest | GP-01..07, GP-11, XM-05, DATA-02 (outbox), LC-14 (unlink) |
| S6 | Staff lifecycle command | Terminating staff ends assignments, removes staff grants and, per policy, the login, and records history | LC-01, 02, 04, 06 |
| S7 | Staff logins and truthful directory | The staff wizard keeps data; existing staff can be given a login; directory KPIs and chips are true | LC-07, LC-08, DATA-07, UX-01, 02, 05, 10, 11 |
| S8 | Accounts, invites, sessions | Account status is real; invites can be resent; one page manages users and school roles; reloads stop creating sessions | LC-09..12, LC-15, DATA-04, DATA-10, UX-07, 12, 13, UX-09 (MFA), POL-01 |
| S9 | Revocation and sign-in hardening | A suspended user is cut off within the SLA; MFA and change-password work; debug and token exposure are gone | SEC-10, 11, 12, 14 |
| S10 | Access timeline and observability | Per-person timeline; audit log shows real actors; IAM alarms; nightly reconciliation | DATA-01 (read), UX-22, UX-05 (activity) |
| S11 | Relationship lifecycle and guardian directory | Transfer and withdrawal move or end access per POL-05; guardians are searchable; student logins only on request | LC-13, LC-14, XM-04, GP-08, 09, 10 |
| S12 | UI truth, accessibility, i18n | Counts agree across pages; no dead links or mock screens; IAM screens pass axe and render in `ne` | UX-03, 06, 14..21 |
| S13 | Data hygiene and production gate | Reconciliation at zero for 14 days; runbook and security report signed | DATA-05, 06, 08, 09, 12, 13; SEC-18; XM-07 |

**Sprint branches** (the same name in both repos):
| Sprint | Branch |
|---|---|
| S0 | `sprint/core-s0-delivery-runway` |
| S1 | `sprint/core-s1-stop-the-leaks` |
| S2 | `sprint/core-s2-read-scope` |
| S3 | `sprint/core-s3-write-binding` |
| S4 | `sprint/core-s4-roles-and-audit` |
| S5 | `sprint/core-s5-guardian-link-portal` |
| S6 | `sprint/core-s6-staff-lifecycle` |
| S7 | `sprint/core-s7-staff-logins-directory` |
| S8 | `sprint/core-s8-accounts-invites-sessions` |
| S9 | `sprint/core-s9-revocation-signin` |
| S10 | `sprint/core-s10-timeline-observability` |
| S11 | `sprint/core-s11-relationship-lifecycle` |
| S12 | `sprint/core-s12-ui-truth-a11y-i18n` |
| S13 | `sprint/core-s13-data-hygiene-gate` |

**Ordering.** Implementation dependencies are below. Deployments are strictly one sprint at a time.
- S0 → S1 → S2 → S3 → S4 run strictly in order.
- S5 and S6 both need S4's grants model; S6 also needs S5's outbox (5.B00).
- S7 follows S6. S8 follows S7. S9 follows S8, because revocation reuses S8's session keys.
- S10–S12 follow S9. S13 is last.

**Shared types.** Each sprint whose DTOs change starts with an `S·B00` ticket: the schema change, a version bump, an **owner-approved** `npm publish @aibrains/shared-types`, and consumer pin bumps (`server/application`, `server`, root lockfile; FE app pins in the FE wave), per the CLAUDE.md caret rule.

---

# S0 — Delivery runway

**Goal:** make every later ticket fast to build, test, verify and roll back, and settle the open diagnostic questions. No user-visible change.

**Demo**
- `npm run core:seed-personas -- --dry-run`, then a real run, creates synthetic personas idempotently on the internal-dev tenant.
- `npm run core:smoke` prints the role × probe matrix the walkthrough gathered by hand, with today's known failures tagged by finding.
- A runtime flag flipped in SSM changes behaviour within 60 s, with no deploy.
- A no-op `cdk diff tenant-template-stack-basic` shows zero asset changes.

### BE wave
**CORE-0.B01 · Add the academics table and a fake Cognito to the integration setup**
- **Files:** `TST/integration/setup.ts`, new `TST/integration/fake-cognito.ts`.
- **Change:**
  - create the academics table with its real key schema and GSIs, taken from `server/lib/tenant-template/ecs-dynamodb.ts`;
  - add an in-memory Cognito adapter covering `AdminCreateUser`, `AdminGetUser`, `AdminAddUserToGroup`, `AdminDisableUser`, `AdminUserGlobalSignOut` and `ListUsersInGroup`, injectable where identity uses the SDK.
- **Tests:** `academics-core.integration.spec.ts` (create a student with a guardian, then read it back); the fake-Cognito self-test.

**CORE-0.B02 · Generalise the access harness to identity and academics guards**
- **Files:** `TST/finance-access-harness.ts` → `TST/access-harness.ts` (finance re-exports it so existing specs are untouched).
- **Change:** `describeRoleTable(route, rows)` builds the real guard chain for any service. It covers the rule-6 personas: TenantAdmin, Principal, VicePrincipal, Teacher, Accountant, Staff, Counselor, Nurse, Parent, Student, no-role, inactive role, expired role, other-school role.
- **Tests:** harness self-spec; the existing finance access specs still pass unchanged.

**CORE-0.B03 · Persona fixtures, including multi-role and two-school**
- **Files:** `TST/integration/fixtures/personas.ts`.
- **Change:** builders for the Test Matrix §2 personas, plus Teacher+Parent, Teacher at schools A and B, a terminated staff member with a login, and an other-tenant user. Each fixture includes JWT claims.
- **Tests:** fixture self-test — each persona resolves to the expected `effectiveSchoolRoles`.

**CORE-0.B04 · Runtime flag reader**
- **Files:** `LIB/common-utils/src/runtime-flags.ts` + spec; IAM `ssm:GetParameter` on `/edforge/core-flags/*` for each service role in `tenant-template-stack.ts`.
- **Change:** `flag(service, key): 'off'|'warn'|'enforce'|…` with a 60 s cache and a default of `off`. The stack grants read access only and does **not** create the parameters (a template-owned value would reset a flipped flag); the operator creates each on its first flip.
- **Tests:**
  - unit: a missing parameter or key returns `off`; the cache expires; a malformed value returns `off` and logs.
  - CDK assertion that each role has the SSM grant.
- **Validation:** the tenant-stack `cdk diff` shows only the IAM and parameter additions.

**CORE-0.B05 · Deterministic Lambda bundles**
- **Files:** `server/application/scripts/build-lambda.sh` (or its equivalent), the esbuild options.
- **Change:** a stable output — sorted inputs, no timestamps, `legalComments` fixed — so unchanged functions produce identical assets.
- **Validation:** two consecutive builds hash identically, and a no-op `cdk diff` shows zero asset changes. Record both on the PR.

**CORE-0.B06 · Synthetic persona seeder for the internal-dev tenant**
- **Files:** `scripts/operations/core-seed-personas.ts` + spec.
- **Change:**
  - Idempotently create a synthetic Parent, Student, Teacher, Teacher+Parent, Principal, VP, Accountant, a no-role user, a terminated staff member with a login, and a two-child, two-guardian family across two test schools — one guardian linked, one not.
  - Cognito invites use `MessageAction:'SUPPRESS'`, so production SES sends nothing.
  - Assert `tenantTag=internal-dev` before any write. Default to dry-run. Print counts only.
  - Store credentials only in the operator's local secret store, never in git.
- **Tests:** mocked AWS clients — dry-run writes nothing; a second run does nothing; the script refuses when the tag differs.
- **Validation:** owner-approved run; sanitized counts posted on the PR.

**CORE-0.B07 · Core IAM probe runner (`npm run core:smoke`)**
- **Files:** `scripts/smoke-tests/core-iam-smoke.ts`, `core-iam-smoke.expected.json`, spec.
- **Change:**
  - Sign in each synthetic persona with SRP, then run the walkthrough probes.
  - Probes: children list and `linked=true`; families list, members and siblings; timeline and sections (own school and cross-school); enrollment export; `/users/:id/roles`; `/staff` and `/staff/:id`; `/users`; `/users/:id/security`; `/users/me/permissions`; dashboard overview; and a positive finance-billing probe (enroll a synthetic student → billing setup exists).
  - Output role × probe → status and count. Exit non-zero on any difference from `expected.json`. No ids or emails in the output.
- **Tests:** spec with recorded fake responses (comparison logic, sanitizer).
- **Validation:** against internal-dev it reproduces the walkthrough matrix, with today's leaks tagged `KNOWN:<finding>`.

**CORE-0.B08 · authz-coverage counts decorator-without-guard as authn-only**
- **Finding:** SEC-02.
- **Files:** `scripts/audit/authz-coverage.ts:152-168`, `authz-coverage.spec.ts`, `authz-allowlist.txt`, `docs/alpha-launch/authz-coverage.generated.md`.
- **Tests:** a fixture route with only a decorator is classified `authn-only`. The known gaps (SEC-01, SEC-08) go into the baseline with their finding ids until S1 removes them.

**CORE-0.B09 · Read-only reconciliation (R1–R6, R12)**
- **Files:** `scripts/operations/core-iam-reconcile.ts` + spec.
- **Change:** paginated, read-only checks:

| Check | What it counts |
|---|---|
| R1 | Cognito group members vs USER rows |
| R2 | `pending` users with a `lastLoginAt` (LC-10) |
| R3 | Active role rows for terminated staff (LC-01) |
| R4 | `STAFF.userId` ↔ `USER.staffId` mismatches (DATA-07) |
| R5 | Guardians with `hasPortalAccess` but no `userId` (GP-02) |
| R6 | Terminated staff whose login is still enabled |
| R12 | TenantAdmin count, by creation path |

  Output is counts per code. An optional opaque-id CSV goes to a path outside the repo.
- **Tests:** fixture rows for each code.
- **Validation:** owner-run against prod (read-only); counts recorded in §Baseline.

**CORE-0.B10 · Record policy decisions POL-01..13**
- **Files:** `docs/decisions/core-iam-policy-v1.md`, plus a `!/docs/decisions/` allowlist line in `.gitignore` if it is missing.
- **Validation:** an owner sign-off line for each decision.

**CORE-0.B11 · GP-01 read-only diagnosis**
- **Validation (owner-run):**
  - `GetItem` on the GG student row; record whether `guardians[i].userId` is absent (rank 1) or different from the parent's `sub` (rank 2), as a boolean only;
  - for rank 1, search the academics logs around the guardian's creation for `createParentAccount` 403/409 or an unfinished background run.
- **Output:** the rank, recorded in the audit's GP-01 section. It decides the behaviour of 5.B10.

**CORE-0.B12 · Disposition of walkthrough Q1 and Q3**
- **Q1:** the sign-in bounce to the landing page, then "User does not exist".
- **Q3:** a Teacher with no sections receives 20 students.
- **Validation:** for each, a written disposition on the PR or a new fix ticket — read the code paths (`data-scope.service.ts` teacher scope; the shell auth redirect) and reproduce with the synthetic personas.

### FE wave
**CORE-0.F01 · Contract tests: FE request bodies parse with the shared-types schemas**
- **Files:** `FE/test/contract/*.contract.test.ts` (vitest), MSW handlers.
- **Change:** every identity, people and academics service function is called through MSW. The handler checks the method against `tenant-api-lambda.json` and parses the body with the matching `@aibrains/shared-types` Zod schema. The route list is regenerated by `scripts/sync-route-fixture.mjs`, and a check fails when the copy is stale.
- **Tests:** the suite itself. `updateEmploymentStatus` (LC-03) and `changeGlobalRole` (LC-11) are marked `.fails` with their finding ids.

**CORE-0.F02 · Add missing personas to the e2e role data**
- **Files:** `FE/e2e/fixtures/role-data.mjs`, `roles.ts`, `scripts/e2e/write-auth-states.mjs`.
- **Change:** add Teacher+Parent, no-role and two-school personas, with storage states.
- **Tests:** a Playwright smoke shows that each persona lands on its expected sidebar.

**CORE-0.F03 · Route-affordance snapshot**
- **Files:** `FE/e2e/tests/core-affordances.spec.ts`.
- **Change:** for each persona, visit the IAM routes with mocked APIs and snapshot (a) whether the route renders or shows Access Denied, and (b) the visible action buttons. This is the UX-04 baseline that later tickets change.
- **Validation:** the committed snapshot matches the walkthrough.

**CORE-0.F04 · Design-review baseline capture**
- **Validation:** a screenshot set of today's IAM screens per persona (synthetic data only), stored as a ticket attachment or under `FE/e2e/baselines/core/`.

### Release S0
**CORE-0.R** *(no FE wave)*
- **Phase A (deploy):** after the drift gate, deploy `tenant-template-stack-basic`: 0.B04 flags, SSM parameters and IAM; 0.B05 deterministic bundles.
- **Operations (owner-approved):** run the seeder (0.B06), the `core:smoke` baseline (0.B07) and reconciliation (0.B09), and record the counts in §Baseline. 0.B10 decisions and 0.B11 diagnosis signed.
- **No flips.**

---

# S1 — Stop the leaks

**Goal:** close every live cross-boundary read and tenant-wide write found by the audit and the walkthrough, using minimal tightening behind warn-capable flags.

**Demo:** `core:smoke` shows these changes:
- Parent and Student → 403 on enrollment export, family routes, cross-school timeline and sections, and other users' role reads;
- Teacher → 403 on the families list;
- anyone except TenantAdmin → 403 on backfill and snapshots.

Also: an integration test shows the provisioner refusing a foreign-tenant email, and terminating staff from the profile succeeds.

### FE wave first (compatibility)
**CORE-1.F-DC · Design consult (before any FE ticket starts)** — §0.6a. The designer gets this sprint's API contract (1.B00 types where present, plus the BE ticket text), the affected screens and personas, the states to handle, and the 0.F04 baseline screenshots.
- **Output:** a signed-off design attached to the FE sprint issue; FE tickets below added, split or rewritten to match.
- **Validation:** designer sign-off recorded on the FE sprint issue.

**CORE-1.F02 · Family tab handles 403** *(promoted before the 1.B03 flag flip)*
- **Files:** `FE/apps/academics/src/components/students/profile/FamilyTab.tsx`.
- **Change:** a 403 shows "Family details are visible to school staff", not an error or an empty state.
- **Tests:** vitest with an MSW 403.

### BE wave
**CORE-1.B01 · `POST /roles/backfill-from-staff`: TenantAdmin only; skip non-active staff**
- **Finding:** SEC-01.
- **Files:** `ID/roles/roles.controller.ts:177-190`, `ID/roles/role-sync.service.ts:344-393`.
- **Change:** `GlobalRoleGuard` + `@RequireGlobalRole('TenantAdmin')`. The backfill skips staff with `employmentStatus ∉ {active, on_leave}` and never reactivates an inactive row.
- **Why there is no flag:** the route has no legitimate non-admin caller. A grep listing callers is attached to the PR.
- **Tests:** role table; service spec (terminated staff skipped; an inactive row stays inactive).

**CORE-1.B02 · IEMIS snapshot list, read and download: TenantAdmin only**
- **Finding:** SEC-08.
- **Files:** `ID/external-reporting/reporting-snapshot.controller.ts:108-163`.
- **Why there is no flag:** the only caller is the admin UI (grep on the PR).
- **Tests:** role table on all three routes.

**CORE-1.B03 · Families: list, get and members staff-leader only; student-family staff in scope (flag `familiesStaffOnly`)**
- **Finding:** SEC-05.
- **Files:** `AC/families/families.controller.ts:67-254`.
- **Change:**
  - list, get and members require TenantAdmin, Principal, VicePrincipal, Staff or Accountant at the school;
  - `GET /students/:id/family` additionally allows Teacher, Counselor and Nurse when the student is in their scope (keeps the Teacher Family tab and does not pre-empt POL-04);
  - Parent and Student get 403 until S11 (own-family view).
- **Tests:** role table in `warn` and `enforce`; integration: a Teacher with no sections gets 403 on the families list.

**CORE-1.B04 · Enrollment export requires `enrollment:export` (flag `exportStaffOnly`)**
- **Finding:** XM-03.
- **Files:** `AC/enrollment/enrollment.controller.ts:274-291`, `ID/common/entities/role-assignment.entity.ts` defaults.
- **Change:** new permission `enrollment:export`, granted to VicePrincipal. Principal already holds it through `enrollment:*`; TenantAdmin bypasses. Staff does **not** get it, so access is not widened.
- **Tests:** role table; permission-matrix spec.

**CORE-1.B05 · Timeline: bind to the student's school (flag `studentRecordSchoolBinding`)**
- **Finding:** SEC-16, SEC-06 (part).
- **Files:** `AC/students/student-timeline.controller.ts:45-70`, `student-timeline.service.ts:63-126`.
- **Change:** load the student by `(tenantId, studentId)`. Return 404 unless `student.primarySchoolId === guardSchoolId`, or the caller is TenantAdmin.
- **Tests:** unit and role table; integration reproducing the walkthrough (a GG Parent with an SC student id → 404 in `enforce`).

**CORE-1.B06 · Student sections: bind to the student's school (same flag)**
- **Finding:** SEC-06.
- **Files:** `AC/students/students.controller.ts:552-565`, `AC/sections/section-enrollment.service.ts:391-409`.
- **Tests:** role table; integration.

**CORE-1.B07 · Timeline and section GSI2 reads filter by tenant**
- **Finding:** XM-03 (bare-`studentId` GSI2 key).
- **Files:** `student-timeline.service.ts:63-126`, `section-enrollment.service.ts:391-440`.
- **Change:** filter results by `tenantId` (key condition if the key allows it, else a filter expression), with the key change tracked in the GSI audit R2.2.
- **Tests:** integration — two tenants share a student id; no cross-tenant rows come back.
- **Not flagged:** a correctness filter with no legitimate cross-tenant caller.

**CORE-1.B08 · Role reads: self, TenantAdmin, or an active leader filtered to their schools (flag `roleReadScope`)**
- **Finding:** SEC-07.
- **Files:** `ID/roles/roles.controller.ts:63-90`, `ID/roles/roles.service.ts:224-284`.
- **Change:**
  - a Principal or VP gets the target's role rows **filtered to the schools where the caller leads**;
  - everyone else gets 403 for other users;
  - `warn` logs and emits the EMF metric `RoleReadOutOfScope{callerRole}`.
- **Callers to keep working** (listed on the PR with harness proof under `enforce`):
  - academics `identity-client.service.ts:735-806` (`getUserRole` / `resolveScope`, which use the caller's own id);
  - finance `getSchoolRoles` (finance turns a non-404 into a 503).
- **Tests:** role table in both modes; harness runs a Teacher and an Accountant through academics `resolveScope` and finance `getSchoolRoles` under `enforce`.

**CORE-1.B09 · Provisioner refuses an admin email that belongs to another tenant**
- **Finding:** SEC-04.
- **Files:** `LC/provisioner.ts:89-114,180-182`; `server/lib/bootstrap-template/tenant-lifecycle-lambdas.ts:114-123` (add `cognito-idp:AdminGetUser`).
- **Change:** on `UsernameExistsException`, read `custom:tenantId`. If it differs, fail with `PermanentFailure('ADMIN_EMAIL_BELONGS_TO_ANOTHER_TENANT')`.
- **Tests:** handler spec.
- **Deploy:** `controlplane-stack`, after a read-only claims-forensics count.

**CORE-1.B10 · Deprovisioner never deletes another tenant's user**
- **Finding:** SEC-04.
- **Files:** `LC/deprovisioner.ts:91-110`.
- **Change:** collect all group members first. Skip and alert on any `custom:tenantId` mismatch (EMF metric `LifecycleForeignUserSkipped`), then delete.
- **Tests:** handler spec; `tenant-lifecycle-lambda.ts` smoke on synthetic tenants.

**CORE-1.B11 · Internal service key: random secret, both keys accepted for one release**
- **Finding:** SEC-15 (containment).
- **Files:** `server/lib/tenant-template/tenant-template-stack.ts:144-150`; the internal key guard in `LIB`.
- **Change:**
  - A Secrets Manager secret, created once and passed to the functions as a CloudFormation dynamic reference (`{{resolve:secretsmanager:…}}`), so no runtime fetch or new IAM is needed.
  - The guard accepts `INTERNAL_API_KEY` **or** `INTERNAL_API_KEY_PREVIOUS`, the old derived value, for one release. This removes the mixed-key window while CloudFormation updates the three functions in any order. Without it, academics' fire-and-forget enrollment webhooks (`AC/enrollment/enrollment.service.ts:261-290`) would silently lose finance billing.
- **Tests:** guard spec (either key accepted, any other rejected).
- **Validation:** `cdk diff` shows the environment change on all three functions; the positive `core:smoke` billing probe passes.

**CORE-1.B12 · `student-withdrawn` webhook takes the tenant from auth and checks the student exists**
- **Finding:** SEC-15 / XM-06 (part). The Finance owner reviews.
- **Files:** `FIN/webhooks/enrollment-webhook.controller.ts:138-171`, `FIN/webhooks/enrollment-billing.service.ts:324-360`.
- **Tests:** an unknown student → no cancellation; a mismatched tenant → 403.

### FE wave
**CORE-1.F01 · Employment-status update uses PATCH**
- **Finding:** LC-03.
- **Files:** `FE/apps/people/src/services/staff.service.ts:207-214`, `FE/apps/people/src/hooks/useStaff.ts:265-269`.
- **Change:** switch to `apiPatch`; invalidate the staff detail and list keys; modal copy "Ending employment removes this person's school roles".
- **Tests:** the 0.F01 contract test flips from `.fails` to pass; hook vitest.

**CORE-1.F-DR · Design review** — the Family-tab 403 state, the employment modal copy, and the 403 surfaces S1 creates for Parent, Student and Teacher.

### Release S1
**CORE-1.R**
- **Phase A, one run:** `tenant-template-stack-basic` (1.B01–B08, B11, B12), then `controlplane-stack` (1.B09, B10).
  - Flags `familiesStaffOnly`, `exportStaffOnly`, `studentRecordSchoolBinding` and `roleReadScope` are at `warn`.
  - Live at deploy, because those routes have no legitimate non-admin caller: 1.B01, 1.B02, 1.B07, 1.B09, 1.B10.
  - `core:smoke` must match the dark expectations, including the billing probe for the dual-key change.
- **Phase B:**
  1. Promote the FE sprint build (1.F02, 1.F01).
  2. After 24 h of warn metrics with zero unexpected callers, flip the four flags to `enforce`.
  3. `core:smoke` against the post-flip expectations.
- **Carry-over:** none expected.

---

# S2 — Read scope

**Goal:** every per-student read honours the caller's scope; staff HR data follows POL-03; Parent and Student never reach staff or academic admin surfaces; medical fields follow POL-13.

**Demo:**
- a Teacher reading an out-of-section student's grades or attendance → 404;
- a Teacher → directory projection only on `/staff/:id`;
- Parent and Student opening `/people` or `/academics/students` see an access screen, and no API 403s are fired;
- the teacher's student list carries no medical or notes fields.

### BE wave
**CORE-2.B00 · Shared types: staff directory projection, scoped student-list item** — schema, publish, pin bumps (§0.8).

**CORE-2.B01 · `isStudentInScope` checks the student's school for school-scope roles (flag `studentReadScope`)**
- **Finding:** XM-02. **Decision:** POL-05 (historical access).
- **Files:** `AC/common/services/data-scope.service.ts:426-431`.
- **Tests:** unit table — same school allowed, other school denied, past enrollment per POL-05.

**CORE-2.B02a · Grades per-student reads call `assertStudentInScope`** — grades service. Tests: role table; integration (Teacher out of section → 404).
**CORE-2.B02b · Attendance per-student reads** — attendance and section-attendance services. Same tests.
**CORE-2.B02c · Enrollment per-student reads** — enrollment service. Same tests.

**CORE-2.B03 · Teacher student list without medical or notes fields**
- **Finding:** POL-13.
- **Files:** `AC/common/mappers/student.mapper.ts` (list projection by role).
- **Tests:** mapper spec per role.

**CORE-2.B04 · List the identity staff callers before tightening**
- **Validation:** a PR-attached inventory (grep) of service-to-service callers of `/staff/:id`, `/schools/:id/staff` and `/staff/by-email`. The known one: academics `AC/sections/sections.service.ts:106,495` resolves teacher names on section create and update with the caller's JWT. Each caller gets a harness test in 2.B05–B07.

**CORE-2.B05 · Staff read guard by POL-03 (flag `staffReadScope`)**
- **Finding:** SEC-13. **Decision:** POL-03.
- **Files:** `ID/common/guards/staff-read.guard.ts:28-81`.
- **Change:** a full record for self, TenantAdmin, and Principal/VP at the staff member's schools; a directory projection for other staff roles; 403 for non-staff.
- **Tests:** role table in both modes; harness proof that a Staff or VP section create still resolves the teacher's name under `enforce`.

**CORE-2.B06 · Staff directory projection mapper**
- **Files:** staff mapper.
- **Change:** the projection keeps `staffId`, `firstName`, `lastSurname`, `role`, school assignments and work email. It drops birth date, phone, addresses, HR notes and employment history.
- **Tests:** mapper spec.

**CORE-2.B07 · Staff sub-resources (leave, credentials, trainings, employment history) follow the guard**
- **Files:** those controllers.
- **Tests:** role table per route.

**CORE-2.B08 · Revoked or expired school roles yield no data scope (flag `revokedRoleNoScope`)**
- **Finding:** SEC-09.
- **Files:** `AC/common/services/identity-client.service.ts:735-806`, `data-scope.service.ts:132-155`.
- **Pre-check (validation):** reconciliation count of expired-but-active-looking rows still in use. Fix pilot-school data before `enforce`.
- **Tests:** an inactive role → empty scope and 403.

**CORE-2.B09 · Academic dashboard and attendance aggregates: staff only (flag `academicAggregatesStaffOnly`)**
- **Finding:** SEC-17.
- **Files:** academics dashboard and attendance overview, trend and alerts controllers.
- **Change:** require a staff role at the school; the cache key includes the caller's scope.
- **Tests:** role table.
- **Release:** enforced only after 2.F01 is promoted.

### FE wave
**CORE-2.F-DC · Design consult (before any FE ticket starts)** — §0.6a. The designer gets this sprint's API contract (2.B00 types where present, plus the BE ticket text), the affected screens and personas, the states to handle, and the 0.F04 baseline screenshots.
- **Output:** a signed-off design attached to the FE sprint issue; FE tickets below added, split or rewritten to match.
- **Validation:** designer sign-off recorded on the FE sprint issue.

**CORE-2.F00 · Pin bump for 2.B00 types** — pins in the people and academics apps; typecheck.

**CORE-2.F01 · Route guards for staff-only modules**
- **Finding:** UX-04 (routes), UX-09.
- **Files:** `FE/apps/shell/src/router.tsx` and the people/academics MFE route trees.
- **Change:** `/people/*`, `/academics/students*`, `/academics/classrooms*`, `/academics/teachers` and `/settings/organization` require a staff role at the active school. Everyone else sees Access Denied with a link to their portal.
- **Tests:** 0.F03 snapshot updated — Parent and Student get Access Denied, and the network log shows no calls.

**CORE-2.F02 · A shared `QueryState` component: a 403 is never shown as empty**
- **Finding:** UX-09.
- **Files:** `FE/packages/ui` (new component); `FE/apps/people/src/routes/staff.tsx:261`, `overview.tsx`, `AttentionCorner.tsx`.
- **Change:** 403 → access message; 5xx → retry; empty → empty state. Applied to the People overview, the directory and the attention corner.
- **Tests:** vitest for each state.

**CORE-2.F03 · Staff profile handles the directory projection**
- **Finding:** SEC-13.
- **Files:** `FE/apps/people/src/routes/staff/detail.tsx`.
- **Change:** hide the HR tabs, with an explanation, when the projection is returned.
- **Tests:** vitest for both shapes.

**CORE-2.F-DR · Design review** — access screens, the `QueryState` states, the projected profile, the teacher student list.

### Release S2
**CORE-2.R**
- **Phase A:** `tenant-template-stack-basic`, with the S2 flags at `warn`. 2.B99 removes the S1 flags; it needs them at `enforce` in production.
- **Phase B:**
  1. Promote the FE sprint build; 2.F01 route guards must be live before `academicAggregatesStaffOnly` is enforced.
  2. Flip the S2 flags to `enforce` once their 7-day warn window shows zero unexpected callers.
- **Carry-over:** any flip whose window has not elapsed at release goes onto the S3 sprint issue as a carry-over item. It is a flag change, not a deploy.

**CORE-2.B99 · Remove the S1 flags** — the code paths become unconditional. Tests: the specs from the S1 tickets, without flag rows.

---

# S3 — Write binding and service boundary

**Goal:** writes are bound to the school the guard checked; role delegation honours seniority and active state; service-to-service calls no longer use the public API or a header-supplied tenant.

**Demo:**
- a Principal at school A editing a school-B student → 403;
- `link-guardian` with an unknown user → 400;
- a peer Principal mutating a Principal → `DELEGATION_DENIED`;
- enrollment billing fires through the new transport, with nothing calling `/internal/*` (route removal is 4.B14, in S4's deploy).

### BE wave
**CORE-3.B01 · Student writes bound to the guard school (flag `studentWriteSchoolBinding`)**
- **Finding:** XM-01.
- **Files:** `AC/students/students.controller.ts:83-247,625-705`, `AC/students/students.service.ts:126-152,598-930`, `AC/common/guards/permission.guard.ts:84-88`.
- **Change:** a write loads the student and requires `primarySchoolId === guardSchoolId` (TenantAdmin exempt). When `?schoolId` differs from `body.schoolId`, return 400 `SCHOOL_MISMATCH`. In `warn`, emit `SchoolBindingViolation`.
- **Tests:** unit and role table in both modes.

**CORE-3.B02 · `link-guardian` validates the user and the school**
- **Finding:** XM-01, GP-11.
- **Files:** `AC/students/students.controller.ts:628-634`, `students.service.ts:1921-1981`.
- **Change:** the user must exist in the tenant, through an identity lookup on the existing `/users/:id` call path with the caller's JWT. The URL school must equal `student.primarySchoolId`.
- **Tests:** unknown user → 400; cross-school → 403.

**CORE-3.B03 · check-duplicate requires `students:create` and returns masked results**
- **Finding:** XM-03.
- **Files:** `AC/students/students.service.ts:1218-1300`, controller.
- **Tests:** role table; response-shape spec (ids and masked names only).

**CORE-3.B04 · Delegation guard (flag `delegationGuard`)**
- **Finding:** SEC-03. **Decision:** POL-11.
- **Files:** `ID/roles/roles.service.ts:65-220,290-541`.
- **Change:** `assertCanDelegate` requires:
  - an active, unexpired assigner;
  - no self-mutation except by TenantAdmin;
  - a target strictly junior to the assigner;
  - TenantAdmin only for reactivation and for `permissionOverrides`.
- **Pre-check (validation):** a count of the delegations Principals make today, from audit rows or logs, so `enforce` does not block pilot-school operators.
- **Tests:** a unit table covering each hole; a legitimate Principal → Teacher assignment still returns 201.

**CORE-3.B05 · Spike: replace `/internal/*`**
- **Validation:** a decision record, IAM-authorised API-B route vs direct Lambda invoke, covering latency, IAM, local testability and Finance impact. The Finance owner signs.

**CORE-3.B06 · Enrollment webhooks (×3) move to the chosen transport and become durable**
- **Finding:** SEC-15, GP-03 class.
- **Files:** `AC/enrollment/enrollment.service.ts:261-290`, `FIN/webhooks/*`.
- **Change:** publish through the 5.B00 outbox pattern (or SQS, if the outbox is not in yet), so a dropped call is retried, not lost.
- **Tests:** integration — billing fires once; a retry after a failure gives no duplicate.

**CORE-3.B07 · finance → identity academic-years call moves off `/internal/*`** — Tests: finance integration.
**CORE-3.B08 · finance → academics enrollment-types call moves off `/internal/*`** — Tests: finance integration.

**CORE-3.B10 · Internal controllers take the tenant from a signed claim**
- **Finding:** XM-06.
- **Files:** internal controllers in identity, academics and finance.
- **Tests:** a header tenant that differs from the claim → 403.

**CORE-3.B11 · `ID/tenants/tenants.service.ts:50-56` takes the tenant from the auth context**
- **Finding:** XM-06 (remainder).
- **Tests:** a path tenant that differs from the token → 403.

**CORE-3.B12 · Drop the previous internal key**
- **Follow-up of:** 1.B11.
- **Tests:** the old key → 401.

### FE wave
**CORE-3.F-DC · Design consult (before any FE ticket starts)** — §0.6a. The designer gets this sprint's API contract (3.B00 types where present, plus the BE ticket text), the affected screens and personas, the states to handle, and the 0.F04 baseline screenshots.
- **Output:** a signed-off design attached to the FE sprint issue; FE tickets below added, split or rewritten to match.
- **Validation:** designer sign-off recorded on the FE sprint issue.

**CORE-3.F01 · A `SCHOOL_MISMATCH` or 403 on a student edit shows a clear message** — Files: student edit forms. Tests: vitest.

**CORE-3.F02 · Role-assignment errors show `DELEGATION_DENIED` reasons** — Files: `AssignUserModal.tsx`. Tests: vitest.

**CORE-3.F-DR · Design review** — the error states above.

### Release S3
**CORE-3.R**
- **Phase A:** `tenant-template-stack-basic` (3.B01–B08, B10–B12; 3.B99 removes the S2 flags).
  - The callers move to the new transport in this run (3.B06–B08).
  - 3.B12 drops the previous internal key; S1's dual-key release has been live for a full release.
  - `core:smoke`, including the positive billing probe. Flags `studentWriteSchoolBinding` and `delegationGuard` are at `warn`.
- **Phase B:** promote the FE sprint build; flip both flags to `enforce` after the 7-day window.
- **Carry-over:**
  - `enforce` flips not yet due;
  - removing the `/internal/*` routes is 4.B14, in S4's deploy.

**CORE-3.B99 · Remove the S2 flags.**

---

# S4 — Truthful roles and an audit trail

**Goal:** one person can hold several roles at a school without one overwriting another; every access change is recorded durably; the UI offers only what the backend allows.

**Demo:**
- granting parent portal access to a Teacher → `/users/:id/roles` shows `[Teacher, Parent]` with sources;
- ending the Teacher's employment leaves `[Parent]`;
- `GET /audit/people?userId=` lists both changes;
- signed in as a Teacher, "Add Staff Member" and "Add Student" are gone.
- `/internal/*` on API-B → 403 Missing Authentication Token (4.B14).

### BE wave
**CORE-4.B00 · Shared types: `grants[]`, the permissions union, audit rows, role defaults** — publish and pin bumps.

**CORE-4.B01 · `grants[]` on role rows, with a read default**
- **Finding:** LC-05, POL-11.
- **Files:** `ID/common/entities/role-assignment.entity.ts`, mapper.
- **Change:** `grants: [{role, source:'admin'|'staff'|'guardian'|'student'|'legacy', sourceId?, grantedBy, grantedAt}]`. Old rows read as `legacy` grants derived from `role` and `roles[]`.
- **Tests:** old rows read identically.

**CORE-4.B02 · Role-sync writes `source:'staff'` grants (flag `grantsWrite`: off · dual · on)**
- **Finding:** LC-05.
- **Files:** `ID/roles/role-sync.service.ts`.
- **Change:** `dual` keeps writing `roles[]` the old way **and** keeps `grants[]` current. `on` derives `roles[]` from the active grants. Rollback is `on → dual`, never `off`.
- **Tests:** integration in each mode; a test that on → dual → on is consistent.

**CORE-4.B03 · Admin role writes use `source:'admin'`** — Files: `ID/roles/roles.service.ts`. Tests: unit and integration.

**CORE-4.B04 · Parent and student provisioning write `source:'guardian'` and `source:'student'`** — Files: `ID/users/users.service.ts:1164-1307`. Tests: integration — a Teacher granted Parent keeps Teacher; a Parent+Teacher who is terminated keeps Parent.

**CORE-4.B05 · `deactivateRole` never creates a phantom row**
- **Finding:** DATA-03.
- **Files:** `ID/roles/roles.service.ts:526-536`, `dynamodb-client.service.ts:350-373`.
- **Change:** an `attribute_exists(entityKey)` condition; 404 when the row is absent.
- **Tests:** unit.

**CORE-4.B06 · `/users/me/permissions` returns the per-school union**
- **Finding:** DATA-11.
- **Files:** `ID/roles/roles.service.ts:618-676`.
- **Change:** adds `schools:[{schoolId, roles[], permissions[]}]` and keeps `schoolPermissions` for one release.
- **Tests:** unit for the multi-role union.

**CORE-4.B07 · `GET /roles/defaults`** — the read-only role-defaults matrix. Tests: snapshot equals `ROLE_DEFAULT_PERMISSIONS`.

**CORE-4.B08 · API-B CORS allows `X-Role-Context`**
- **Files:** `tenant-api-prod.json` (allow-headers on academics routes), `openapi:generate`.
- **Deploy:** `shared-infra-stack`, before 4.B09 is used by the FE.
- **Validation:** a preflight smoke.

**CORE-4.B09 · Academics scope honours `X-Role-Context`**
- **Finding:** GP-06.
- **Files:** `AC/common/services/data-scope.service.ts:132-155`.
- **Change:** the header value `Parent`, `Student` or `Staff` is validated against the caller's active grants. The default is the highest staff role. A role the caller does not hold → 403.
- **Tests:** a Teacher+Parent gets staff scope by default and parent scope with the header.

**CORE-4.B10 · People audit rows: role writes**
- **Finding:** DATA-01.
- **Files:** `ID/common/entities/audit.entity.ts:30-38`, `AuditedWriteService`, `roles.service.ts`.
- **Change:** `targetEntity` adds `ROLE_ASSIGNMENT`; tenant partition `AUDIT#PEOPLE#<ts>`; each row holds actor, before/after (no secrets), reason and correlation id.
- **Tests:** integration — one row per mutation.

**CORE-4.B11 · People audit rows: role-sync writes** — Files: `role-sync.service.ts`. Same tests.
**CORE-4.B12 · People audit rows: user writes** (`USER` target) — Files: `users.service.ts`. Same tests.

**CORE-4.B13 · `GET /audit/people`**
- **Access:** TenantAdmin; Principal for their own school.
- **Filters:** `userId`, `staffId`, `studentId`, date range, cursor.
- **Tests:** role table; pagination.


**CORE-4.B14 · Remove the `/internal/*` routes from API-B** *(moved from S3: callers moved off in S3's deploy)*
- **Files:** `tenant-api-prod.json`, `route-map.json`, `openapi:generate`.
- **Deploy:** `shared-infra-stack`, in S4's run. The callers moved off in S3 (3.B06–B08), which must have run in production for one full release.
- **Validation:** smoke → 403 Missing Authentication Token.
### FE wave
**CORE-4.F-DC · Design consult (before any FE ticket starts)** — §0.6a. The designer gets this sprint's API contract (4.B00 types where present, plus the BE ticket text), the affected screens and personas, the states to handle, and the 0.F04 baseline screenshots.
- **Output:** a signed-off design attached to the FE sprint issue; FE tickets below added, split or rewritten to match.
- **Validation:** designer sign-off recorded on the FE sprint issue.

**CORE-4.F00 · Pin bump.**

**CORE-4.F01 · Permission provider from `/users/me/permissions`**
- **Finding:** UX-04, UX-08.
- **Files:** `FE/packages/abac/src/` (new `usePermissions`), the shell bootstrap.
- **Change:** `can(resource, action, schoolId)`. If the call fails, fall back to the static matrix and log it.
- **Tests:** vitest — multi-role union; fallback on failure.

**CORE-4.F02 · People module actions gated on `can()`** — Add/Edit/Delete Staff, Quick add, credential, training and leave actions. Tests: 0.F03 snapshot (Teacher shows no Add Staff); vitest.

**CORE-4.F03 · Academics actions gated on `can()`** — Add Student, Grant Portal Access, Edit, Delete, New classroom. Tests: snapshot and vitest.

**CORE-4.F04 · The Roles & Permissions matrix reads `/roles/defaults`**
- **Finding:** UX-08.
- **Files:** `rbac-security.tsx:48,81-86,252`.
- **Change:** show all actions; remove the coverage %.
- **Tests:** vitest snapshot against a fixture.

**CORE-4.F05 · Role chips show multiple roles and their source**
- **Files:** staff profile; Security Policies user list.
- **Tests:** vitest for one role, two roles, and the legacy source.

**CORE-4.F-DR · Design review** — gated actions per persona, the matrix, role chips.

### Release S4
**CORE-4.R**
- **Before Phase A:** the owner publishes `@aibrains/shared-types` (4.B00).
- **Phase A:** `tenant-template-stack-basic`, then `shared-infra-stack` (4.B08 CORS, 4.B14 `/internal/*` route removal). `grantsWrite=dual`.
- **Phase B:**
  1. Promote the FE sprint build.
  2. After 7 days with `identity-roles-consistency.ts` showing no new collapsed rows, set `grantsWrite=on`.
- **Carry-over:** the `grantsWrite=on` flip, if the window has not elapsed.

**CORE-4.B99 · Remove the S3 flags.**

---

# S5 — Guardian link and parent portal (fixes GP-01)

**Goal:** a guardian granted portal access sees exactly their linked children; link state is visible and repairable; provisioning is durable, truthful, and no longer acts with the operator's token.

**Demo:**
- the repair report shows the GG guardian as `missing`;
- the operator clicks "Repair link" and the GG parent's portal shows the child;
- a forced DynamoDB error shows a retryable portal error;
- a Teacher+Parent switches to the parent portal and sees their child;
- a provisioning job still succeeds after the operator's token has expired.

### BE wave
**CORE-5.B00 · Side-effect outbox and worker**
- **Finding:** DATA-02.
- **Files:** `LIB/outbox/` (new), the academics and identity workers.
- **Change:** an `OUTBOX#<id>` item written in the same transaction as the primary write. The worker delivers with retries and backoff, then moves the item to a dead-letter record after N attempts. An EMF metric reports outbox age.
- **Tests:** integration — delivered once, retried on failure, idempotent replay.

**CORE-5.B01 · Jobs act with a signed job context, not the operator's JWT**
- **Finding:** XM-05.
- **Files:** `AC/students/academics-jobs-dispatcher.service.ts`, the token-vending code, the identity and academics clients.
- **Change:**
  - a job carries `{tenantId, actorUserId, scopes, issuedAt}`, HMAC-signed with a Secrets Manager key;
  - the worker runs under its own role and calls identity on an IAM-authorised internal path chosen in 3.B05;
  - the actor's access is re-checked when the job runs.
- **Tests:** an expired operator token → the job still succeeds; a revoked actor → the job is refused; a tampered context → refused.

**CORE-5.B02 · Shared types: `linkStatus` on guardian DTOs, the provisioning job result** — publish and pin bumps.

**CORE-5.B03 · Guardian link rows written with the guardian update**
- **Finding:** GP-04, GP-07.
- **Files:** `AC/students/students.service.ts:676-698,1921-1981`.
- **Change:** a base-table item `GUARDIAN_LINK#{userId}#{studentId}`, written in the same `TransactWriteItems` as the guardian's `userId` and removed on unlink.
- **Tests:** integration — atomic; a failed condition rolls back.

**CORE-5.B04 · Backfill link rows**
- **Files:** `scripts/operations/academics-guardian-link-backfill.ts` + spec.
- **Change:** default to dry-run; idempotent; tenant-tag guarded. Report counts: linked, flag without a user, user without a flag.
- **Validation:** a dry-run, then an owner-approved run; R5 recorded.

**CORE-5.B05 · Parent and student scope read link rows, paginated (flag `guardianLinkIndexRead`)**
- **Finding:** GP-04.
- **Files:** `AC/common/services/data-scope.service.ts:317-385`.
- **Change:** `Query begins_with(GUARDIAN_LINK#{sub}#)`, cross-checked against the student row. With the flag off, the old path paginates too. The scope cache is invalidated on link and unlink.
- **Tests:** a child beyond page 1 is visible; flag off and on behave as specified.

**CORE-5.B06 · Scope errors return 503, never `[]`**
- **Finding:** GP-01 rank 6.
- **Files:** `data-scope.service.ts:351-355`.
- **Tests:** an injected DynamoDB error → 503.

**CORE-5.B07 · `createStudent` and guardian-add enqueue provisioning (flag `portalProvisioningMode`)**
- **Finding:** GP-02, GP-03.
- **Files:** `AC/students/students.service.ts:222-228,308-317`.
- **Change:** store `portalIntent` instead of trusting the client's `hasPortalAccess`. In `queue` mode, write an outbox `PROVISION_GUARDIAN_PORTAL` item with the job context.
- **Tests:** unit — intent stored; item enqueued.

**CORE-5.B08 · Provisioning worker**
- **Finding:** GP-02, GP-03, GP-05.
- **Files:** a new worker handler.
- **Change:** create or reuse the account; add a `guardian` grant (4.B04); write the link (5.B03); set `linkStatus`; write an audit row.
- **Tests:** integration — success, account already exists, identity 403/409 → `failed:<code>`.

**CORE-5.B09 · `linkStatus` on the guardian DTO; `hasPortalAccess` derived**
- **Finding:** GP-07.
- **Files:** `AC/common/mappers/student.mapper.ts:326-358`.
- **Change:** `linkStatus: linked|invited|missing|failed`, plus `linkFailureCode?`. No raw user id is exposed.
- **Tests:** mapper spec; contract snapshot.

**CORE-5.B10 · Identity: school-scoped user lookup by email**
- **Files:** `ID/schools/school-users.controller.ts` (`GET /schools/:schoolId/users/lookup?email=`), route files.
- **Change:** returns `{userId, accountStatus}` or 404. Allowed for TenantAdmin and for Principal/VP at the school. Academics calls it over HTTP, so no new cross-service table grant is needed (CLAUDE.md).
- **Tests:** role table.

**CORE-5.B11 · Repair-link endpoint**
- **Finding:** GP-01 remediation.
- **Files:** academics students controller (`POST /academics/students/:id/guardians/:guardianId/repair-link`), route files.
- **Change:** look up by normalised email (5.B10). Link if the user exists, otherwise enqueue provisioning. Set `linkStatus`; write an audit row. Idempotent. The behaviour follows the 0.B11 rank: rank 2 also replaces a stale `userId`.
- **Tests:** integration — missing → linked; already linked → no-op; no account → invited; stale id → replaced.

**CORE-5.B12 · `createParentAccount` reports what happened**
- **Finding:** GP-11, GP-05.
- **Files:** `ID/users/users.service.ts:1184-1215`, `users.controller.ts:81-101`.
- **Change:** a failed role write is an error, not a 200. The response is `{userId, reused, inviteSent}`.
- **Tests:** unit per branch.

**CORE-5.B13 · Grant permission per POL-08**
- **Finding:** GP-05. **Decision:** POL-08.
- **Change:** if Principals may grant, the academics grant path checks `students:edit` at the school and enqueues the worker. Otherwise it is TenantAdmin only.
- **Tests:** role table.

**CORE-5.B14 · Unlink event and identity consumer infrastructure**
- **Finding:** LC-14 (guardian removal).
- **Files:** academics emits `GuardianUnlinked{tenantId, schoolId, userId, remainingLinkedStudentsAtSchool}`; a new EventBridge rule and identity handler in `tenant-template-stack.ts`.
- **Tests:** CDK assertion for the rule and target; handler unit test.

**CORE-5.B15 · Identity removes the guardian grant when no linked child remains at the school** — Tests: integration — two children, remove one → still Parent; remove both → the grant is gone.

**CORE-5.B16 · Stop logging guardian email in clear; correct the `UserCreated` consumer comment**
- **Finding:** GP-11.
- **Files:** `AC/students/students.service.ts:2038,2043`; `ID/users/users.service.ts:1162,1217`.
- **Tests:** log assertion — the email is masked.

**CORE-5.B17 · Reconciliation R5 detail**
- **Files:** `core-iam-reconcile.ts`.
- **Change:** split R5 into flag without link, link without user, link to an other-tenant user, and user not Parent at the school.
- **Tests:** fixtures.

### FE wave
**CORE-5.F-DC · Design consult (before any FE ticket starts)** — §0.6a. The designer gets this sprint's API contract (5.B00 types where present, plus the BE ticket text), the affected screens and personas, the states to handle, and the 0.F04 baseline screenshots.
- **Output:** a signed-off design attached to the FE sprint issue; FE tickets below added, split or rewritten to match.
- **Validation:** designer sign-off recorded on the FE sprint issue.

**CORE-5.F00 · Pin bump.**

**CORE-5.F01 · Link-status badge with text**
- **Finding:** GP-07.
- **Files:** `FE/apps/academics/src/components/students/profile/FamilyTab.tsx:91-96,184-200`; the student-list guardian popover.
- **Change:** never show a green badge without a link.
- **Tests:** vitest for each status.

**CORE-5.F02 · "Grant" becomes "Repair link" or "Resend invite" by status**
- **Files:** FamilyTab; a new `useRepairGuardianLink` hook.
- **Tests:** vitest; contract test; mocked Playwright flow.

**CORE-5.F03 · Honest parent-portal states**
- **Finding:** GP-01, GP-11.
- **Files:** `ParentPortalLayout.tsx:65-84`, `useParentChildren.ts:14-23`.
- **Change:**
  - distinguish three states — no Parent role; error with retry; nothing linked ("Ask your school to link your account");
  - map `currentGradeLevel` and `status`.
- **Tests:** vitest per state; Playwright parent persona.

**CORE-5.F04 · Role switcher for staff who are parents**
- **Finding:** GP-06.
- **Files:** `useParentChildren.ts:32`, `useStudentIdentity.ts:31-33`, `useSidebarModule.ts:85-90`.
- **Change:** read `schoolRoles[school]`; portal requests send `X-Role-Context: Parent`.
- **Tests:** vitest; Playwright Teacher+Parent persona.

**CORE-5.F05 · Parent-account toast: created, reused or failed**
- **Finding:** GP-11.
- **Files:** `FE/apps/academics/src/hooks/useStudents.ts:522`.
- **Tests:** vitest.

**CORE-5.F-DR · Design review** — badges, the repair flow, portal states, the role switcher.

### Release S5
**CORE-5.R**
- **Before Phase A:** the owner publishes shared types (5.B02).
- **Phase A:** `tenant-template-stack-basic` (the outbox, worker, job context and EventBridge rule), then `shared-infra-stack` (new routes 5.B10, 5.B11). Flags `guardianLinkIndexRead=off` and `portalProvisioningMode=inline`.
- **Phase B:**
  1. Backfill (5.B04): dry-run, then the owner-approved run.
  2. Confirm R5 parity.
  3. Set `guardianLinkIndexRead=on` and `portalProvisioningMode=queue`.
  4. Promote the FE sprint build.
  5. The operator repairs the GG guardian in the UI (an owner-approved write).
  6. `core:smoke` shows the Parent's children = 1.
  7. 30-minute watch on provisioning failures and outbox age.

**CORE-5.B99 · Remove the S4 flags** (`grantsWrite` stays `on` and the dual path is deleted).

---

# S6 — Staff lifecycle command

**Goal:** employment transitions do exactly what POL-02 and POL-07 say, everywhere, once.

**Demo:**
- terminating a synthetic Teacher+Parent from the profile ends their assignments and removes the staff grant, while the Parent grant stays;
- history, audit and outbox rows exist;
- a future-dated termination runs on its date;
- rehire restores access only on a new assignment;
- `PATCH /staff/:id` with `employmentStatus` returns 400.

### BE wave
**CORE-6.B00 · Shared types: lifecycle request, effect plan, history row** — publish and pin bumps.

**CORE-6.B01 · Transition table (pure)**
- **Finding:** LC-04, LC-06. **Decision:** POL-02.
- **Files:** `ID/staff/staff-lifecycle.service.ts` (new).
- **Change:** a table of transitions `active → terminated|resigned|retired|suspended|on_leave` and rehire back to `active`. It returns an effect plan.
- **Tests:** a table-driven unit spec covering every transition and each POL-02 option.

**CORE-6.B02 · `PATCH /staff/:id/employment-status?dryRun=true` returns the effect plan** — Tests: unit and role table.

**CORE-6.B03 · Execute: end assignments and remove staff grants**
- **Finding:** LC-01, LC-02.
- **Files:** `ID/staff/staff.service.ts:428-795`, `staff-assignment.service.ts`, role-sync.
- **Change:** STAFF_ASSIGNMENT rows get `endDate` and `assignmentStatus:ended`; only `source:'staff'` grants are removed.
- **Tests:** integration over the Test Matrix §4 staff rows.

**CORE-6.B04 · Execute: account effects (flag `lifecycleRevoke`)**
- **Finding:** LC-01.
- **Change:** when no other active grant remains, run Cognito `AdminDisableUser` and revoke the session rows. Demote TenantAdmin when POL-02 requires it. Side effects go through the outbox (5.B00).
- **Tests:** fake-Cognito integration; with the flag off, the account is unchanged.

**CORE-6.B05 · Execute: history row, audit row and event** — Tests: integration — exactly one of each.

**CORE-6.B06 · Future-dated transitions**
- **Finding:** LC-06.
- **Change:** when `effectiveDate > today`, store a scheduled item that the worker executes on the date.
- **Tests:** a fake-clock unit; integration.

**CORE-6.B07 · `PATCH /staff/:id` rejects lifecycle and identity fields**
- **Finding:** LC-04.
- **Change:** `employmentStatus`, `role`, `email`, `hireDate` and `userId` → 400 with a pointer to the right endpoint.
- **Tests:** DTO spec.

**CORE-6.B08 · `DELETE /staff/:id` becomes archive**
- **Finding:** LC-02. **Decision:** POL-07.
- **Change:** requires a terminal status (or runs terminate first), then sets `archivedAt`.
- **Tests:** unit; role table.

**CORE-6.B09 · Rehire, and assignment rules for non-active staff**
- **Finding:** LC-06.
- **Files:** lifecycle service; `staff-assignment.service.ts:130-142`.
- **Change:**
  - rehire clears the termination fields;
  - a non-active staff member's assignment → 409;
  - only one active primary assignment (conditional write).
- **Tests:** integration.

**CORE-6.B10 · Repair: terminated staff with access (R3/R6)**
- **Files:** `scripts/operations/core-staff-lifecycle-repair.ts` + spec.
- **Change:** works from an owner-reviewed list and calls the lifecycle command. Defaults to dry-run.
- **Validation:** R3 and R6 = 0 afterwards.

### FE wave
**CORE-6.F-DC · Design consult (before any FE ticket starts)** — §0.6a. The designer gets this sprint's API contract (6.B00 types where present, plus the BE ticket text), the affected screens and personas, the states to handle, and the 0.F04 baseline screenshots.
- **Output:** a signed-off design attached to the FE sprint issue; FE tickets below added, split or rewritten to match.
- **Validation:** designer sign-off recorded on the FE sprint issue.

**CORE-6.F00 · Pin bump.**

**CORE-6.F01 · The lifecycle modal shows the effect plan before confirming**
- **Finding:** LC-03 follow-up, UX-03.
- **Files:** the employment status modal.
- **Tests:** vitest; contract test.

**CORE-6.F02 · "Delete" becomes "Archive", with POL-07 copy** — Files: the staff delete dialog and bulk copy. Tests: vitest.

**CORE-6.F03 · The Employment History tab shows lifecycle rows** — Files: `EmploymentHistory.tsx`. Tests: vitest.

**CORE-6.F-DR · Design review**

### Release S6
**CORE-6.R**
- **Before Phase A:** publish shared types (6.B00).
- **Phase A:** `tenant-template-stack-basic` with `lifecycleRevoke=off`. Smoke the lifecycle on synthetic staff (the dry-run plan, then a terminate on a synthetic persona).
- **Phase B:**
  1. Repair (6.B10): dry-run, then the owner-approved run.
  2. Set `lifecycleRevoke=on`.
  3. Promote the FE sprint build.
  4. Watch the lifecycle failure metric.

**CORE-6.B99 · Remove the S5 flags.**

---

# S7 — Staff logins and a truthful directory

**Goal:** creating staff with a login keeps every field; existing staff can be given a login; directory numbers and chips are true.

**Demo:**
- a wizard-created staff member keeps their employee number and hire date;
- "Give login" on an existing staff member creates an invited account;
- the directory KPIs show 7 active and 4 terminated for the test school;
- "System Access" reads "Disabled" for terminated staff.

### BE wave
**CORE-7.B00 · Shared types: `accessStatus`, staff summary, the account request** — publish and pin bumps.

**CORE-7.B01 · Staff-with-login keeps the full DTO and links both ways**
- **Finding:** LC-07, DATA-07.
- **Files:** `ID/staff/staff.controller.ts:88-149`, `ID/users/users.service.ts:103-291`.
- **Change:** create STAFF, then USER, then set `STAFF.userId` and `USER.staffId` idempotently. Email already in use → 409 `EMAIL_IN_USE` (masked).
- **Tests:** integration — fields persist; a replay is idempotent.

**CORE-7.B02 · `POST /staff/:id/account`**
- **Finding:** LC-08.
- **Change:** link an existing same-tenant user with the same email, or create one. Refuse if a link already exists.
- **Tests:** role table; integration.

**CORE-7.B03 · `createStaff` validates `userId`**
- **Finding:** DATA-07.
- **Change:** an unknown or already-linked user → 400.
- **Tests:** unit.

**CORE-7.B04 · `accessStatus` on the staff DTO**
- **Finding:** UX-02.
- **Change:** `none|invited|active|disabled`. Until S8, it comes from USER `status` + `lastLoginAt` + Cognito `Enabled` (cached).
- **Tests:** unit per state.

**CORE-7.B05 · `GET /staff/summary?schoolId=`**
- **Finding:** UX-01, UX-05, UX-10.
- **Change:** counts by `employmentStatus`, `employmentType` and `accessStatus`.
- **Tests:** unit; contract snapshot.

**CORE-7.B06 · Directory query: any active assignment; employment-status and department filters**
- **Finding:** UX-11.
- **Files:** `ID/staff/staff.service.ts:360-363`.
- **Tests:** integration.

### FE wave
**CORE-7.F-DC · Design consult (before any FE ticket starts)** — §0.6a. The designer gets this sprint's API contract (7.B00 types where present, plus the BE ticket text), the affected screens and personas, the states to handle, and the 0.F04 baseline screenshots.
- **Output:** a signed-off design attached to the FE sprint issue; FE tickets below added, split or rewritten to match.
- **Validation:** designer sign-off recorded on the FE sprint issue.

**CORE-7.F00 · Pin bump.**

**CORE-7.F01 · Directory KPIs from `/staff/summary`**
- **Finding:** UX-01.
- **Files:** `FE/apps/people/src/routes/staff.tsx:240-313`.
- **Tests:** vitest.

**CORE-7.F02 · Overview breakdown from `employmentType`; the synthesised activity list is hidden**
- **Finding:** UX-05.
- **Files:** `overview.tsx:83-86,112-133,172-180`.
- **Tests:** vitest.

**CORE-7.F03 · System Access chip from `accessStatus`**
- **Finding:** UX-02.
- **Files:** `StaffTable.tsx:189-196`, `AccessChip.tsx:10-19`, `detail.tsx:630-655`.
- **Tests:** vitest per state.

**CORE-7.F04 · A real employment-status filter, defaulting to active; a separate role filter**
- **Finding:** UX-11.
- **Files:** `staff.tsx:76-79`.
- **Tests:** vitest; mocked Playwright.

**CORE-7.F05 · "Need attention" counts active people and links to a filtered list; severity has text**
- **Finding:** UX-10.
- **Files:** `AttentionCorner.tsx:141-146,223-237`.
- **Tests:** vitest.

**CORE-7.F06 · The staff wizard submit keeps all fields**
- **Finding:** LC-07.
- **Tests:** mocked Playwright wizard; contract test.

**CORE-7.F07 · "Give login" action on the staff profile**
- **Finding:** LC-08.
- **Tests:** vitest; contract test.

**CORE-7.F-DR · Design review** — directory, KPIs, chips, attention corner, wizard.

### Release S7
**CORE-7.R**
- **Before Phase A:** publish shared types (7.B00).
- **Phase A:** `tenant-template-stack-basic`, then `shared-infra-stack` (new routes `/staff/:id/account`, `/staff/summary`). All changes are additive.
- **Phase B:** promote the FE sprint build; `core:smoke`.

---

# S8 — Accounts, invitations and sessions

**Goal:** account state is real; invitations are visible and recoverable; one page manages users and school roles; the session list stays meaningful.

**Demo:**
- an invited user shows "Invited (sent 3 days ago)";
- Resend works (SES simulator address);
- after first sign-in the user is "Active";
- Users & Access shows per-school roles and allows changing or deactivating them;
- ten reloads leave one session.

### BE wave
**CORE-8.B00 · Shared types: `accountStatus`, the users list with school roles, invitation rows** — publish and pin bumps.

**CORE-8.B01 · `accountStatus` projection; first sign-in activates; JIT respects `Enabled`**
- **Finding:** LC-10, DATA-10.
- **Files:** `ID/common/entities/user.entity.ts`, `ID/users/users.service.ts`, `ID/security/security.service.ts:513-539`, `ID/auth/auth.service.ts:635-683`.
- **Tests:** unit per Cognito state; integration of the first sign-in.

**CORE-8.B02 · Backfill: `pending` users who have signed in**
- **Files:** `scripts/operations/identity-account-status-backfill.ts` + spec.
- **Validation:** R2 = 0 afterwards.

**CORE-8.B03 · Invitation history rows and `GET /users/:id/invitations`**
- **Finding:** LC-09.
- **Tests:** integration.

**CORE-8.B04 · `POST /users/:id/invitations`: resend or re-issue**
- **Finding:** LC-09. **Decision:** POL-10.
- **Change:** `MessageAction:'RESEND'`, or a new Cognito-generated temporary password when the invite has expired. Writes an audit row.
- **Tests:** role table; fake-Cognito integration.

**CORE-8.B05 · Last-admin protection, with a paginated count**
- **Finding:** LC-12.
- **Files:** `ID/users/users.service.ts:384-400,565-660,1073-1083`.
- **Tests:** unit.

**CORE-8.B06 · `POST /users` honours `Idempotency-Key` and adopts an existing same-tenant Cognito user**
- **Finding:** DATA-04.
- **Files:** `users.service.ts:103-291`.
- **Change:**
  - the invite is sent only after the rows exist (`SUPPRESS`, then send);
  - add CORS `Idempotency-Key` on `POST /users`.
- **Tests:** integration — replay, adopt, compensation.

**CORE-8.B07 · `touchUserLastActive` requires `attribute_exists(entityType)`**
- **Finding:** DATA-04.
- **Tests:** unit.

**CORE-8.B08 · Session rows keyed by `origin_jti` (upsert)**
- **Finding:** LC-15.
- **Files:** `ID/security/security.service.ts` (registration, already uses `origin_jti` for login history at `:484-492`), `session-revoked.guard.ts`.
- **Change:**
  - registration upserts on `origin_jti`, so a reload or token refresh updates `lastActivityAt` instead of creating a row;
  - the revoked-session check covers refreshed tokens (helps SEC-10);
  - no FE change.
- **Tests:** unit — the same `origin_jti` reuses the row; a new sign-in creates one.

**CORE-8.B09 · Users list: `schoolRoles`, `mfaEnabled`, `accountStatus`; server filters; cursor**
- **Finding:** UX-07, UX-09.
- **Tests:** unit; contract snapshot.

**CORE-8.B10 · Global role change accepts `{globalRole}` and revokes sessions**
- **Finding:** LC-11.
- **Tests:** contract; unit.

**CORE-8.B11 · One account per person per tenant: mask the cross-tenant 409**
- **Finding:** POL-01.
- **Files:** user, staff and parent creation error paths.
- **Change:** the generic message `EMAIL_IN_USE`, with no tenant disclosure. Document the exclusivity.
- **Tests:** unit.

**CORE-8.B12 · TenantAdmin census by creation path**
- **Finding:** walkthrough Q5.
- **Validation:** an R12 breakdown. A creation path that defaults to admin gets a fix ticket.

### FE wave
**CORE-8.F-DC · Design consult (before any FE ticket starts)** — §0.6a. The designer gets this sprint's API contract (8.B00 types where present, plus the BE ticket text), the affected screens and personas, the states to handle, and the 0.F04 baseline screenshots.
- **Output:** a signed-off design attached to the FE sprint issue; FE tickets below added, split or rewritten to match.
- **Validation:** designer sign-off recorded on the FE sprint issue.

**CORE-8.F00 · Pin bump.**

**CORE-8.F01 · `/settings/access` linked in the settings navigation**
- **Finding:** UX-07.
- **Files:** settings nav, `router.tsx:555-559`.
- **Tests:** Playwright — the nav reaches the page.

**CORE-8.F02 · Users & Access uses server pagination and filters** — Files: `people.tsx`. Tests: vitest; mocked Playwright.

**CORE-8.F03 · Per-school roles column; User Assignments merged in**
- **Finding:** UX-07.
- **Files:** `people.tsx`, `rbac-security.tsx`.
- **Tests:** vitest.

**CORE-8.F04 · Assign, change and deactivate school roles — all 9 roles, with feedback**
- **Finding:** UX-12.
- **Files:** `AssignUserModal.tsx:17-24,52-68`.
- **Tests:** vitest; contract test.

**CORE-8.F05 · Account status chip; Resend invite; invitation history drawer**
- **Finding:** LC-09, LC-10.
- **Tests:** vitest.

**CORE-8.F06 · Global role change contract**
- **Finding:** LC-11.
- **Files:** `FE/packages/types/src/auth.ts:10`, `FE/packages/auth/src/user-mapper.ts:19`, `users.service.ts:455-460`, `people.tsx:50-53,413`, `BulkChangeUserRoleModal.tsx`, `InviteTeamStep.tsx:67-73`.
- **Tests:** the 0.F01 contract test passes.

**CORE-8.F07 · One role and status vocabulary; `StandardUser` removed**
- **Finding:** UX-13.
- **Files:** `Header.tsx:264`, `useUsers.ts:62,78`, the auth cookie mapper.
- **Tests:** vitest label snapshot.

**CORE-8.F-DR · Design review** — Users & Access, role modal, chips, invitation drawer.

### Release S8
**CORE-8.R**
- **Before Phase A:** publish shared types (8.B00).
- **Phase A:** `tenant-template-stack-basic`, then `shared-infra-stack` (CORS `Idempotency-Key`, new invitation routes).
  - 8.B08 session upsert is live at deploy; it has no visible change beyond fewer duplicate sessions.
- **Phase B:**
  1. R2 backfill (8.B02), owner-approved.
  2. Promote the FE sprint build.
  3. Smoke: invite and resend to `success+<n>@simulator.amazonses.com`; `activeSessions` stays stable across reloads.

---

# S9 — Revocation and sign-in hardening

**Goal:** removing access takes effect within the POL-09 SLA in every service; MFA and change-password work; debug and token exposure are removed.

**Demo:**
- a signed-in synthetic user who is suspended gets 401 from identity within 30 s and from academics and finance within the SLA;
- a TenantAdmin enrols TOTP and changes their password in the app;
- `/settings/auth-debug` is absent in the production build;
- tokens are no longer in `localStorage`.

### BE wave
**CORE-9.B01 · `revokeAccess(userId, reason)` (flag `sessionRevoke`)**
- **Finding:** SEC-10.
- **Files:** `ID/auth/auth.service.ts:776-830`, `ID/users/users.service.ts:384-400,565-660`, `ID/security/security.service.ts:819-845`.
- **Change:** Cognito disable (per policy), `AdminUserGlobalSignOut`, session rows revoked, an audit row. Used by suspend, deactivate, delete, terminate and role change.
- **Tests:** fake-Cognito integration; unit per caller.

**CORE-9.B02 · Academics and finance check revoked sessions**
- **Finding:** SEC-10.
- **Files:** `ID/common/guards/session-revoked.guard.ts` (currently identity-only) moves to `LIB/auth` with a pluggable store.
- **IAM:** an explicit `dynamodb:GetItem` grant on the identity table for the academics and finance task roles, in `tenant-template-stack.ts`. **An empty tenant-stack diff here is a false clear (CLAUDE.md).** Alternatively, use an identity HTTP check with a short cache — decided in the PR.
- **Tests:** a guard unit spec in each service; an integration test under the real role policy (an IAM policy-simulator check recorded on the PR); Finance owner review.

**CORE-9.B03 · Token lifetimes per POL-09**
- **Finding:** SEC-10, SEC-11.
- **Files:** `server/lib/tenant-template/identity-provider.ts`.
- **Depends on:** 5.B01 (jobs no longer hold the operator's token).
- **Tests:** a CDK assertion in `identity-provider.spec.ts` for token validity.
- **Validation:** `cdk diff` shows **no user-pool replacement**; a sign-in smoke.

**CORE-9.B04 · Pool hardening: optional TOTP, no implicit grant**
- **Finding:** SEC-11.
- **Files:** `identity-provider.ts:60-253`.
- **Change:** before disabling any auth flow, inventory the smoke scripts that use `USER_PASSWORD_AUTH` and keep the flows they need.
- **Tests:** CDK assertions for MFA and OAuth flows.
- **Validation:** `cdk diff` shows no replacement.

**CORE-9.B05 · TenantAdmin must have MFA at sign-in after a grace date**
- **Decision:** POL-09.
- **Files:** the post-auth trigger.
- **Tests:** unit; smoke.

**CORE-9.B08 · Provisioner stops writing a placeholder phone number**
- **Finding:** SEC-11.
- **Files:** `LC/provisioner.ts:101`.
- **Tests:** handler spec.

### FE wave
**CORE-9.F-DC · Design consult (before any FE ticket starts)** — §0.6a. The designer gets this sprint's API contract (9.B00 types where present, plus the BE ticket text), the affected screens and personas, the states to handle, and the 0.F04 baseline screenshots.
- **Output:** a signed-off design attached to the FE sprint issue; FE tickets below added, split or rewritten to match.
- **Validation:** designer sign-off recorded on the FE sprint issue.

**CORE-9.F01 · Change password and TOTP through Amplify**
- **Finding:** SEC-11.
- **Change:** `updatePassword`, `setUpTOTP`, `verifyTOTPSetup`, `updateMFAPreference`. The calls to the removed endpoints are deleted.
- **Tests:** vitest with Amplify mocks; mocked Playwright.

**CORE-9.F02 · Auth debug route only in development**
- **Finding:** SEC-14.
- **Files:** `router.tsx:567-571`, settings nav.
- **Tests:** a test that the route is absent when `NODE_ENV=production`.

**CORE-9.F03 · `edforge-auth` cookie: ids and roles only; `Secure; SameSite=Lax`; third-party `localStorage.debug` removed**
- **Finding:** SEC-14.
- **Files:** `FE/apps/shell/src/stores/auth.store.ts`, `lib/api.ts`.
- **Tests:** vitest on the persisted shape.

**CORE-9.F04 · Amplify tokens move from `localStorage` to memory or session storage**
- **Finding:** SEC-14 (walkthrough).
- **Files:** the Amplify configuration in the shell.
- **Tests:** vitest — no token keys in `localStorage`; Playwright — a session survives in-app navigation and re-auth works after reload, per the chosen storage.

**CORE-9.F05 · Session-revoked 401 → a sign-out screen that explains the change** — Tests: vitest.

**CORE-9.F-DR · Design review** — security settings, MFA enrolment, the revoked screen.

### Release S9
**CORE-9.R**
- **Phase A:** `tenant-template-stack-basic` (9.B01–B05, B08) with `sessionRevoke=off`.
  - The token-lifetime and pool changes (9.B03, 9.B04) take effect at deploy. `cdk diff` must show **no user-pool replacement**; run a sign-in smoke for every persona.
- **Phase B:**
  1. Promote the FE sprint build (9.F01–F05).
  2. Set `sessionRevoke=on`.
  3. Smoke: suspend a synthetic user, then confirm the 401s within the SLA.
  4. Watch 401 rates.
- **Carry-over:** removing the dead auth endpoints (10.B06) and enforcing the authorizer (10.B07) ride S10's deploy.

**CORE-9.B99 · Remove the S6 flags.**

---

# S10 — Access timeline and observability

**Goal:** operators can answer "who changed this person's access, when, and what happened since"; failures raise alarms; drift is caught every night.

**Demo:**
- a staff member's Access timeline shows create → invite → first sign-in → role change → termination;
- the school audit log shows actor names;
- an induced provisioning failure triggers an alarm;
- the nightly reconciliation publishes counts.

### BE wave
**CORE-10.B00 · Shared types: timeline entries** — publish and pin bumps.

**CORE-10.B01 · `GET /users/:id/timeline`**
- **Change:** merges people audit rows, invitations, login history and session revocations, with a cursor.
- **Tests:** an integration test on ordering and merge; role table.

**CORE-10.B02 · `changedByName` populated by every `AuditedWriteService` writer**
- **Finding:** UX-22 (backend half).
- **Tests:** unit for each writer.

**CORE-10.B03 · EMF metrics for IAM failures**
- **Metrics:** provisioning and link failures, lifecycle side-effect failures, outbox age, `SchoolBindingViolation`, `DelegationDenied`, `RoleReadOutOfScope`, `LifecycleForeignUserSkipped`.
- **Tests:** a unit test asserting each metric is emitted.

**CORE-10.B04 · Alarms on those metrics → the existing alert topic**
- **Tests:** CDK assertions.
- **Validation:** `cdk diff`; an induced failure on internal-dev.

**CORE-10.B05 · Nightly read-only reconciliation (R1–R12) publishing count metrics; alarm on increase**
- **Tests:** CDK assertion.
- **Validation:** the first scheduled run's counts.


**CORE-10.B06 · Remove the dead `/auth/login` and the broken change-password and MFA endpoints** *(moved from S9: the frontend stops calling them in S9)*
- **Finding:** SEC-11.
- **Files:** `ID/auth/auth.controller.ts:42-53`, `ID/security/security.service.ts:211-317,1217-1224`, route files.
- **Deploy:** S10's run. 9.F01 stopped calling these endpoints when S9 was released.
- **Tests:** `lint:routes`; `openapi:check`.

**CORE-10.B07 · Authorizer: issuer check `enforce`; tenant-group claim check `on`** *(moved from S9: a CDK parameter change, so it rides the next deploy after S9's sign-in changes have settled)*
- **Finding:** SEC-12.
- **Files:** the `server/lib/shared-infra` authorizer.
- **Prerequisites:** the FIN-1.7 group backfill and a clean claims-forensics run; the Finance owner named on the PR.
- **Tests:** `test:authorizer-py`.
- **Validation:** `cdk diff shared-infra-stack`; a sign-in smoke for every persona.
### FE wave
**CORE-10.F-DC · Design consult (before any FE ticket starts)** — §0.6a. The designer gets this sprint's API contract (10.B00 types where present, plus the BE ticket text), the affected screens and personas, the states to handle, and the 0.F04 baseline screenshots.
- **Output:** a signed-off design attached to the FE sprint issue; FE tickets below added, split or rewritten to match.
- **Validation:** designer sign-off recorded on the FE sprint issue.

**CORE-10.F00 · Pin bump.**

**CORE-10.F01 · Access timeline panel on the staff profile and on Users & Access** — Tests: vitest (empty, paged, error); mocked Playwright.

**CORE-10.F02 · Audit log shows actor names and readable changes, not raw JSON**
- **Finding:** UX-22.
- **Tests:** vitest per action type.

**CORE-10.F03 · People overview recent activity from `/audit/people`**
- **Finding:** UX-05.
- **Tests:** vitest.

**CORE-10.F-DR · Design review** — timeline, audit log, overview activity.

### Release S10
**CORE-10.R**
- **Before Phase A:** publish shared types (10.B00).
- **Phase A:** `tenant-template-stack-basic` (timeline, metrics, alarms, nightly schedule, 10.B06 handler removal), then `shared-infra-stack` (10.B06 route removal, 10.B07 authorizer enforcement).
  - 10.B07 prerequisites: the FIN-1.7 backfill and a clean claims-forensics run; the Finance owner signs the deploy PR.
  - Run an induced-failure check on internal-dev, then a sign-in smoke for every persona.
- **Phase B:** promote the FE sprint build.

**CORE-10.B99 · Remove the S9 flags.**

---

# S11 — Relationship lifecycle and guardian directory

**Goal:** transfer, withdrawal and graduation move or end portal access per POL-05; historical access is defined (XM-04); guardians can be found; student logins exist only when requested; guardians see their own family per POL-04.

**Demo:**
- a synthetic child transferred from school S to school T appears at T in the parent portal;
- after withdrawal, access ends once the POL-05 window closes;
- People → Guardians lists guardians with their link status;
- registering a student with an email creates no login until "Create student login".

### BE wave
**CORE-11.B00 · Shared types: guardian directory item, historical student projection** — publish and pin bumps.

**CORE-11.B01 · Transfer, withdraw and graduate events update guardian and student grants**
- **Finding:** LC-13, LC-14. **Decision:** POL-05.
- **Files:** `AC/enrollment/enrollment.service.ts:902-1047`; the 5.B14 consumer.
- **Tests:** integration.

**CORE-11.B02 · Transfer destination write is conditional; fix the `deleteStudent` `Limit:1` guard**
- **Finding:** LC-13.
- **Tests:** unit.

**CORE-11.B03 · Historical access after a transfer**
- **Finding:** XM-04. **Decision:** POL-05.
- **Change:** an old-school `GET /students/:id` returns only the historical projection. Finance keeps ownership of old-school invoices.
- **Tests:** role table.

**CORE-11.B04 · Own-family view for linked guardians and for the student**
- **Decision:** POL-04.
- **Files:** `GET /students/:id/family`.
- **Tests:** role table.

**CORE-11.B05 · Guardian list and search**
- **Finding:** GP-08.
- **Change:** `GET /academics/schools/:schoolId/guardians?search=&linkStatus=`, aggregated by normalised email and phone, with contact details masked per role.
- **Tests:** integration; role table.

**CORE-11.B06 · Student login only by explicit action**
- **Finding:** GP-10. **Decision:** POL-06.
- **Change:** registration no longer provisions a login when an email is entered. New endpoint `POST /academics/students/:id/account`.
- **Tests:** unit; role table.

**CORE-11.B07 · Co-guardian contact restriction**
- **Decision:** POL-12.
- **Change:** a `contactRestricted` flag hides the co-guardian's contact details.
- **Tests:** mapper spec.

### FE wave
**CORE-11.F-DC · Design consult (before any FE ticket starts)** — §0.6a. The designer gets this sprint's API contract (11.B00 types where present, plus the BE ticket text), the affected screens and personas, the states to handle, and the 0.F04 baseline screenshots.
- **Output:** a signed-off design attached to the FE sprint issue; FE tickets below added, split or rewritten to match.
- **Validation:** designer sign-off recorded on the FE sprint issue.

**CORE-11.F00 · Pin bump.**

**CORE-11.F01 · Guardians page** — Tests: mocked Playwright (search, filter by link status).
**CORE-11.F02 · Guardian detail with linked students and repair/resend actions** — Tests: vitest.
**CORE-11.F03 · Navigation both ways: Family tab ↔ guardian detail** — Tests: vitest.
**CORE-11.F04 · "Create student login" action; registration copy updated** — Tests: vitest.
**CORE-11.F05 · Parent portal shows siblings per POL-04** — Tests: vitest.

**CORE-11.F-DR · Design review** — guardians page, guardian detail, student-login action, portal siblings.

### Release S11
**CORE-11.R**
- **Before Phase A:** publish shared types (11.B00).
- **Phase A:** `tenant-template-stack-basic`, then `shared-infra-stack` (new guardian, account and family routes).
- **Phase B:** promote the FE sprint build; smoke transfer and withdrawal on the synthetic family.

---

# S12 — UI truth, accessibility, i18n

**Goal:** the same number is the same everywhere; no dead ends; IAM screens are accessible and translated.

**Demo:**
- the home dashboard, classrooms and students agree;
- the student sidebar has no 404;
- axe passes on every IAM route;
- the `ne` locale renders the IAM screens translated.

### BE wave
**CORE-12.B01 · One count definition**
- **Finding:** UX-20.
- **Change:** the sections count respects the current academic year everywhere; the students "enrolled" count matches the enrollment records.
- **Tests:** unit.
- **Validation:** a note reconciling the finance account count against the student count.

### FE wave
**CORE-12.F-DC · Design consult (before any FE ticket starts)** — §0.6a. The designer gets this sprint's API contract (12.B00 types where present, plus the BE ticket text), the affected screens and personas, the states to handle, and the 0.F04 baseline screenshots.
- **Output:** a signed-off design attached to the FE sprint issue; FE tickets below added, split or rewritten to match.
- **Validation:** designer sign-off recorded on the FE sprint issue.

**CORE-12.F01 · Dashboard uses the AY-scoped sections count**
- **Finding:** UX-20.
- **Tests:** vitest.

**CORE-12.F02 · Hide the student "Assignments" link until the route exists**
- **Finding:** UX-19.
- **Files:** `StudentDashboard.tsx:62`, `QuickActionsWidget.tsx:168`, the sidebar.
- **Tests:** Playwright, student persona.

**CORE-12.F03 · The student schedule opens on the current week**
- **Finding:** UX-19.
- **Tests:** a fake-clock vitest.

**CORE-12.F04 · `/academics/sections` redirects to classrooms; `/academics/teachers` is linked or removed**
- **Finding:** UX-21.
- **Tests:** Playwright.

**CORE-12.F05 · Remove the `/people/new` mock wizard and its PII console log**
- **Finding:** UX-18.
- **Validation:** grep shows no imports; specs updated.

**CORE-12.F06 · Remove the orphan `EditUserModal` and the dead `assignToSchool`**
- **Finding:** UX-18.
- **Validation:** grep; typecheck.

**CORE-12.F07 · Unify the two "Add Staff Member" paths**
- **Finding:** UX-06.
- **Tests:** vitest.

**CORE-12.F08a–e · Accessibility, one ticket per screen**
- **Finding:** UX-14.
- **Screens:** (a) Security Policies, (b) Users & Access, (c) Staff directory, (d) Staff profile, (e) Family tab and guardian pages.
- **Change:** tab roles, `aria-pressed`, labelled icons, dialog semantics, keyboard menus, status not shown by colour alone.
- **Tests:** Playwright + axe on that route.

**CORE-12.F09a–e · IAM strings to i18n (`en`, `ne`), per screen as F08**
- **Finding:** UX-15.
- **Tests:** a lint rule for untranslated literals in the touched files; an `ne` snapshot.

**CORE-12.F10 · Security and Users pages stack below `md`**
- **Finding:** UX-16.
- **Tests:** Playwright at mobile viewport.

**CORE-12.F11 · Fix the malformed Suspend class and the employment-history colour typo**
- **Finding:** UX-17.
- **Tests:** the `test:e2e:visual` baseline is updated for the two components.

**CORE-12.F-DR · Design review** — every IAM screen in `en` and `ne`, light and dark, mobile.

### Release S12
**CORE-12.R**
- **Phase A:** `tenant-template-stack-basic` (12.B01).
- **Phase B:** promote the FE sprint build; update the visual-regression baseline.

---

# S13 — Data hygiene and production gate

**Goal:** the remaining drift is repaired, data races are closed, and Core is signed off.

**Demo:** reconciliation at zero for 14 days; a runbook walkthrough; the security verification report reviewed.

### BE wave
**CORE-13.B01 · Single-page reads paginate**
- **Finding:** DATA-05.
- **Covers:** the last-admin count, `cleanupExpiredRoles`, `backfillFromStaff`, and the legacy staff search.
- **Tests:** integration with more than one page.

**CORE-13.B02 · Optimistic concurrency on USER, ROLE, STAFF and STUDENT updates**
- **Finding:** DATA-08.
- **Change:** a `version` condition; 409 on conflict.
- **Tests:** unit; an integration race.

**CORE-13.B03 · STAFF_ASSIGNMENT rows become the only source; the embedded list is derived**
- **Finding:** DATA-06.
- **Tests:** integration.

**CORE-13.B04 · Repair staff assignments**
- **Finding:** DATA-06.
- **Validation:** R7 = 0.

**CORE-13.B05 · Repair collapsed role rows (LC-05 victims)**
- **Change:** from `identity-roles-consistency.ts`, operator-reviewed.
- **Validation:** count = 0.

**CORE-13.B06 · Deprovision residue**
- **Finding:** DATA-09.
- **Change:** also remove Cognito users with the tenant claim outside the group, analytics rows, and `tenants/<tid>/` objects.
- **Tests:** handler spec; smoke R11.

**CORE-13.B07 · Retry for the seeder's SETTINGS write**
- **Finding:** DATA-12.
- **Tests:** unit.

**CORE-13.B08 · Email normalisation, and Cognito email changes propagate to USER, STAFF and guardian copies**
- **Finding:** DATA-13.
- **Tests:** unit; integration.

**CORE-13.B09 · Opaque pagination cursors**
- **Finding:** SEC-18.
- **Change:** an HMAC-signed, tenant-free cursor; a tampered cursor → 400. Raw cursors are accepted for one release, then removed (13.B10).
- **Tests:** round-trip; tamper.

**CORE-13.B10 · Remove raw-cursor compatibility**
- **Tests:** a raw cursor → 400.

**CORE-13.B11 · Docs: ARCHITECTURE.md IAM section; identifiers removed from `scripts/cleanup-orphans/README.md`**
- **Validation:** `lint:deploy-evidence` is clean.

### Release S13
**CORE-13.R** *(no FE wave)*
- **Phase A:** `tenant-template-stack-basic`, plus `controlplane-stack` for 13.B06.
- **Operations:** the repairs (13.B04, 13.B05) run as owner-approved scripts after the deploy.
- **After release:** the gate tickets below.

### Gate
**CORE-13.G01 · Test Matrix fully green** — unit, integration, contract, role-table smoke and mocked UI. Validation: the run log.
**CORE-13.G02 · Reconciliation R1–R12 at zero, or each finding dispositioned, for 14 days** — Validation: metric history.
**CORE-13.G03 · Core security verification report** — the FIN-10.3 template extended to the identity and academics routes.
**CORE-13.G04 · Runbook** — flags and how to flip them, revocation SLA, invite recovery, portal triage (the GP-01 procedure), the offboarding checklist.
**CORE-13.G05 · Restore CI and make the Core gates required checks** — XM-07; the owner restores Actions billing.
**CORE-13.G06 · Owner sign-off.**

---

## Baseline (filled by 0.B07, 0.B09, 0.B11)
| Measure | Value |
|---|---|
| `core:smoke` KNOWN failures | _to record_ |
| R1–R6, R12 | _to record_ |
| GP-01 rank | _to record_ |

## Appendix A — Finding → ticket map

**SEC**
| Finding | Tickets |
|---|---|
| SEC-01 | 1.B01 |
| SEC-02 | 0.B08 |
| SEC-03 | 3.B04 |
| SEC-04 | 1.B09, 1.B10 |
| SEC-05 | 1.B03, 11.B04 |
| SEC-06 | 1.B05, 1.B06, 2.B02a–c |
| SEC-07 | 1.B08 |
| SEC-08 | 1.B02 |
| SEC-09 | 2.B08 |
| SEC-10 | 8.B08, 9.B01–B03 |
| SEC-11 | 9.B03–B05, 9.B08, 9.F01, 10.B06 |
| SEC-12 | 10.B07 |
| SEC-13 | 2.B04–B07, 2.F03 |
| SEC-14 | 9.F02–F04 |
| SEC-15 | 1.B11, 1.B12, 3.B05–B08, 3.B12, 4.B14 |
| SEC-16 | 1.B05 |
| SEC-17 | 2.B09 |
| SEC-18 | 13.B09, 13.B10 |

**XM**
| Finding | Tickets |
|---|---|
| XM-01 | 3.B01, 3.B02 |
| XM-02 | 2.B01, 2.B02a–c |
| XM-03 | 1.B04, 1.B07, 3.B03 |
| XM-04 | 11.B03 |
| XM-05 | 5.B01 |
| XM-06 | 3.B10, 3.B11 |
| XM-07 | 13.G05 |

**LC**
| Finding | Tickets |
|---|---|
| LC-01 | 6.B03, 6.B04, 6.B10 |
| LC-02 | 6.B03, 6.B08 |
| LC-03 | 1.F01, 6.F01 |
| LC-04 | 6.B01, 6.B07 |
| LC-05 | 4.B01–B04, 13.B05 |
| LC-06 | 6.B06, 6.B09 |
| LC-07 | 7.B01, 7.F06 |
| LC-08 | 7.B02, 7.F07 |
| LC-09 | 8.B03, 8.B04, 8.F05 |
| LC-10 | 8.B01, 8.B02 |
| LC-11 | 8.B10, 8.F06 |
| LC-12 | 8.B05 |
| LC-13 | 11.B01, 11.B02 |
| LC-14 | 5.B14, 5.B15, 11.B01 |
| LC-15 | 8.B08 |

**GP**
| Finding | Tickets |
|---|---|
| GP-01 | 0.B11, 5.B03–B11, 5.F03 |
| GP-02 | 5.B07, 5.B08 |
| GP-03 | 5.B07, 5.B08, 3.B06 |
| GP-04 | 5.B03, 5.B05 |
| GP-05 | 5.B12, 5.B13 |
| GP-06 | 4.B09, 5.F04 |
| GP-07 | 5.B09, 5.F01, 5.F02 |
| GP-08 | 11.B05, 11.F01–F03 |
| GP-09 | 11.F05 |
| GP-10 | 11.B06, 11.F04 |
| GP-11 | 3.B02, 5.B12, 5.B16, 5.F03, 5.F05 |

**UX**
| Finding | Tickets |
|---|---|
| UX-01 | 7.F01 |
| UX-02 | 7.B04, 7.F03 |
| UX-03 | 6.F01, 6.F02 |
| UX-04 | 2.F01, 4.F02, 4.F03 |
| UX-05 | 7.F02, 10.F03 |
| UX-06 | 12.F07 |
| UX-07 | 8.F01, 8.F03 |
| UX-08 | 4.B07, 4.F04 |
| UX-09 | 2.F02, 8.B09 |
| UX-10 | 7.F05 |
| UX-11 | 7.B06, 7.F04 |
| UX-12 | 8.F04 |
| UX-13 | 8.F07 |
| UX-14 | 12.F08a–e |
| UX-15 | 12.F09a–e |
| UX-16 | 12.F10 |
| UX-17 | 12.F11 |
| UX-18 | 12.F05, 12.F06 |
| UX-19 | 12.F02, 12.F03 |
| UX-20 | 12.B01, 12.F01 |
| UX-21 | 12.F04 |
| UX-22 | 10.B02, 10.F02 |

**DATA**
| Finding | Tickets |
|---|---|
| DATA-01 | 4.B10–B13, 10.B01 |
| DATA-02 | 5.B00 |
| DATA-03 | 4.B05 |
| DATA-04 | 8.B06, 8.B07 |
| DATA-05 | 13.B01 |
| DATA-06 | 13.B03, 13.B04 |
| DATA-07 | 7.B01, 7.B03 |
| DATA-08 | 13.B02 |
| DATA-09 | 13.B06 |
| DATA-10 | 8.B01 |
| DATA-11 | 4.B06 |
| DATA-12 | 13.B07 |
| DATA-13 | 13.B08 |

**POL**
| Decision | Tickets |
|---|---|
| POL-01 | 8.B11 |
| POL-02 | 6.B01, 6.B04 |
| POL-03 | 2.B05 |
| POL-04 | 1.B03, 11.B04, 11.F05 |
| POL-05 | 2.B01, 11.B01, 11.B03 |
| POL-06 | 11.B06 |
| POL-07 | 6.B08, 6.F02 |
| POL-08 | 5.B13 |
| POL-09 | 9.B03, 9.B05 |
| POL-10 | 8.B04 |
| POL-11 | 3.B04, 4.B01 |
| POL-12 | 11.B07 |
| POL-13 | 2.B03 |

**Walkthrough open questions**
| Question | Tickets |
|---|---|
| Q1, Q3 | 0.B12 |
| Q2 | 0.B11 |
| Q4 | 6.B10 |
| Q5 | 8.B12 |
| Q6 | 5.B13, 4.F02, 4.F03 |
| Q7 | 11.B04 |
