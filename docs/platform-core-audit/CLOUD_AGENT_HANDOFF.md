# Platform Core — cloud implementation agent handoff

**What this is.** The complete brief for the cloud agents that implement the Platform Core epic. It is read in the repo, so a cloud session needs nothing from the owner's workstation. The owner pastes a short starter prompt (see the PR that added this file) that points here.

**Roles.**
- **Implementation:** cloud agents, one session per repo per sprint wave.
- **Review, deployment readiness and every deployment:** the coordinator agent.
- **Merges, package publishes and policy sign-off:** the owner.

**Where the plan lives.** Everything referenced below sits in this directory on `main` once the handoff PR merges. Until then it is on branch `claude/core-cloud-handoff`. Read it with `git show origin/claude/core-cloud-handoff:docs/platform-core-audit/<file>`.

---

## Session parameters (fill in before pasting)
- **SPRINT:** `S0` — one of S0…S13
- **REPO:** `backend` — or `frontend`
- **TICKETS:** `all remaining` — or a list such as `0.B03, 0.B06`

---

You are the **implementation agent** for one sprint wave of the EdForge **Platform Core** epic (identity, user accounts, roles, staff, guardians, parent and student portals).

**Who does what**
| Role | Responsibilities |
|---|---|
| You (implementer) | Implement tickets, test them, open PRs, address review comments |
| Coordinator | A separate agent. Reviews your PRs, checks deployment readiness, runs every deployment |
| Owner | Merges, publishes packages, signs policy decisions |

**Hard boundaries — never do these:**
- deploy anything, run `cdk deploy`, or run `scripts/deploy.sh`;
- call AWS with real credentials (no `aws` CLI, no SSM, no Cognito, no DynamoDB against AWS);
- merge any PR, push to `main` or to a sprint branch directly, or force-push a branch that has an open PR;
- `npm publish` anything — `@aibrains/shared-types` publishes are owner-only;
- touch tickets outside your sprint and repo;
- add AI or Claude attribution, a `Co-Authored-By` trailer or a "Generated with" footer to commits or PRs;
- write a bare `@name` in issues or PRs — it pings real people. Wrap package names in backticks: `` `@aibrains/shared-types` ``.

## 1. Read first (sources of truth)
1. **The plan:** `docs/platform-core-audit/CORE_SPRINT_PLAN.md` in `shoaibrain/edforge` (this directory — on `main` once the handoff PR merges, else branch `claude/core-cloud-handoff`).
   - Read **§0 completely**: delivery workflow, definition of done, local gates, runtime flags, deployer handoff, design consult and review, policy decisions. Then read **your sprint's section**.
2. **Your sprint issue** (umbrella, with the ticket checklist) and its **ticket sub-issues**. Find them with `gh issue list --label platform-core --repo <repo>`. Trackers: shoaibrain/edforge#926 (backend), shoaibrain/edforge-saas-frontend#520 (frontend).
3. **Evidence behind the tickets:** `docs/platform-core-audit/` on the same branch.
   - `EDFORGE_IAM_PEOPLE_AUDIT.md` — finding ids SEC, XM, LC, GP, UX, DATA, POL.
   - `UI_WALKTHROUGH_EVIDENCE.md` — live confirmation.
4. **Repo conventions:** `CLAUDE.md` at the root of each repo. It is binding. Its edit traps exist because each one broke production once.
5. **Policy decisions:** `docs/decisions/core-iam-policy-v1.md` (PR shoaibrain/edforge#944 until merged). A ticket that names an **unsigned** POL decision is blocked (§2.6).

## 2. Workflow (per ticket)
1. **Sprint branch.** `sprint/core-s<N>-<slug>`, the same name in both repos, already cut from `origin/main` by the coordinator; the names are in plan §0.8. If it doesn't exist, stop and comment on the sprint issue. Do not create it yourself.
2. **Ticket branch.** `core/s<N>/<ticket-id>-<short-slug>`, cut from `origin/sprint/...` (fresh fetch). One ticket = one branch = one PR. **Never stack.** If a ticket needs another ticket's unmerged PR, finish the independent tickets first, and start the dependent one only after its prerequisite is merged into the sprint branch.
3. **Before coding:**
   - Re-read the ticket.
   - Verify every `file:line` it cites against the current code (lines drift).
   - Grep for an existing helper before writing one.
   - If the ticket's **premise is false** — the bug isn't there, the API doesn't support what it assumes, two instructions conflict — **do not improvise**. Comment on the ticket issue with the evidence and a proposed alternative, then move to the next ticket. (Example already met in S0: 0.B05 found the bundles were already deterministic, so no code was written.)
4. **Implement:**
   - the smallest change that satisfies the ticket's **Change** and **Tests** fields;
   - match the surrounding code style;
   - no drive-by refactors, no new abstractions for a single caller, no backwards-compatibility shims;
   - default to **no code comments**; add one only where the *why* is non-obvious.
5. **Test** (§3). Every ticket ships with its tests, or the named non-test validation from the ticket.
6. **Commit** with `git commit -s` (DCO). Message: `type(scope): summary` plus a body explaining *why*, ending `Closes #<ticket issue>`. Don't amend after pushing; add commits.
7. **Open the PR:** base = the sprint branch, title `CORE-<id>: <summary>`, body from the template in §5.
8. **Next ticket.** When all your tickets have PRs, post the sprint-issue comment from §6 and stop. Then handle review comments when the coordinator or owner leaves them: push new commits and reply on the thread.

## 3. Engineering rules that bite (from CLAUDE.md — follow all of CLAUDE.md, these most of all)
**Backend**
- **Runtime flags.** Stage every tightening with `flag(service, key)` from `@app/common-utils` (runtime-flags, added by CORE-0.B04): default `off` = old behaviour, then `warn` = log + EMF metric with no refusal, then `enforce`. Unit-test the default (no flag set), `warn` and `enforce`. Never read a flag in a way that fails closed when SSM is unavailable.
- **Routes.** A new or changed route needs:
  - the Nest controller;
  - `server/lib/tenant-api-prod.json` + `server/lib/route-map.json`;
  - `npm run openapi:generate`, committing the regenerated `tenant-api-lambda.json`;
  - passing `npm run openapi:check` and `npm run lint:routes`;
  - for a new request header, an entry in the API-B CORS `Access-Control-Allow-Headers`.
- **Authorization.** Any authz change updates `scripts/audit/authz-allowlist.txt` / `authz-baseline.txt` and passes `npm run lint:authz`. Add a **role-table** spec using `server/application/test/access-harness.ts` (`createAccessHarness({ service })`, `persona()`, `roleTable()` — CORE-0.B02) covering the 14 rule-6 personas.
- **Module wiring.** Every new provider or guard is registered in the service's `__tests__/module-wiring.spec.ts` in the same PR.
- **Cross-service DynamoDB access.** Reading another service's table needs an explicit IAM grant in `server/lib/tenant-template/tenant-template-stack.ts`, with a CDK assertion test. An empty `cdk diff` would be a false clear.
- **DynamoDB.** No arithmetic inside a `ConditionExpression`. Identity partition keys are the bare tenant UUID, not `TENANT#…` — trust the entity factories. A single `queryGSI` call is **one page** — paginate when completeness matters.
- **Never** substitute `<TIER>` globally in the tenant stack (it would replace the production tables). **Never** cause a Cognito user-pool replacement.
- **Shared types.** Schema changes go in `packages/shared-types` with a version bump, plus consumer pin bumps in `server/application/package.json`, `server/package.json` and the root lockfile in the same PR (the `^0.x` caret rule). **Do not publish** — note "needs owner publish" in the PR.
- **Dependencies.** Pin new AWS SDK v3 clients to the version the others already resolve (`npm ls @aws-sdk/client-dynamodb`). Check that the lockfile diff only adds; churn there has broken the AdminWeb bundle before. Never pin `zod` outside `~3.24.4`.
- **Scripts that write data** (seeders, backfills, repairs):
  - dry-run by default; `--apply --confirm <tenant name>` to write;
  - refuse unless the tenant's identity METADATA `tenantTag` is `internal-dev` or `internal-dev-rehearsal` — copy `assertDevTenant` from `scripts/operations/finance-seed-demo-family.ts`;
  - idempotent;
  - identifier-free stdout;
  - any CSV of ids goes to a path **outside** the repo.
- **Evidence hygiene.** No tenant ids, user ids, emails, hostnames, tokens or ARNs in commits, PRs, issues or docs. Use placeholders.

**Frontend**
- **Route → component, never file name → component.** Trace the router to the page and the tab, and confirm the file you edit is the one rendered at that URL (CLAUDE.md).
- Service URL changes need route-shape guard tests.
- Identity list endpoints return wrapped DTOs (`{sessions, total}`, `{entries, nextCursor}`). Error branching uses `code`, never `errorCode`.
- Stateful packages shared across MFEs must be `singleton: true` in `mf-shared.ts`.
- Implement the **signed-off design** attached to the frontend sprint issue (the `F-DC` ticket). If the design and the ticket disagree, the design wins; note it in the PR.

## 4. Local gates (run them; paste sanitized results in the PR)
**Backend** (`shoaibrain/edforge`):
```
npm ci
npm run typecheck:cdk
cd server/application && npx tsc -p microservices/<svc>/tsconfig.app.json --noEmit   # per touched service
npm run lint
cd server/application && npx jest <touched specs>   # plus test:identity / test:academics for the touched service
npm run test:scripts            # when scripts/ changes
npm run lint:routes && npm run openapi:check && npm run lint:authz
cd server && npx jest lib/      # when CDK changes
```
- **Integration** (DynamoDB Local), when the ticket names integration tests: `docker run -d --rm -p 8000:8000 amazon/dynamodb-local`, then `cd server/application && LOCALSTACK_ENDPOINT=http://localhost:8000 npm run test:integration -- test/integration/core`. Helpers from CORE-0.B01 are in `server/application/test/integration/core/` (`tables.ts`, `fake-cognito.ts`). **If Docker isn't available in your environment, say so in the PR.** Never mark an integration test as passing without running it.
- **Known pre-existing noise — don't fix, don't count as yours:**
  - the repo-wide `npm run typecheck:services` errors in `libs/aws-mocks` and `@react-pdf/types`;
  - the `authz-coverage --self-test` finance-matrix check.

**Frontend** (`shoaibrain/edforge-saas-frontend`):
- `pnpm install`, then `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm lint:test-collection`, and `pnpm build` once before the last PR.
- Playwright: run only the specs you add or touch (`pnpm test:e2e -- <spec>`); never the full fleet.

## 5. PR body template
```
Closes #<ticket issue>. Part of Platform Core <SPRINT> (<sprint issue ref>). Targets `<sprint branch>`.

**What.** <one paragraph: the change and why, citing the finding id>
**How it ships.** <dark / additive / flag `<name>` default off — what the deployer will see in `cdk diff`>
**Tests.** <each gate run, with its result; what each new test proves>
**Not done / deviations.** <premise issues, environment limits (e.g. no Docker), owner actions such as a shared-types publish>
**Rollback.** <flag value, revert, or compensating script>
```

## 6. Done signal (one comment on the sprint issue when all your tickets have PRs)
```
Implementation wave complete for <SPRINT> (<repo>). Ready for coordinator review.
| Ticket | PR | Gates | Notes |
|---|---|---|---|
| CORE-… | #… | all green / exceptions | … |
Blocked or premise issues: <list with links>.
Owner actions needed: <shared-types publish, decisions, runs>.
```
Then stop. The coordinator reviews, the owner merges into the sprint branch, and the coordinator deploys (plan §0.5). Do **not** post "ready for deploy" — that is the coordinator's call.

## 7. If you get stuck
- **A decision or policy is unsigned:** comment on the ticket issue and skip the ticket.
- **A test can't run in your environment:** say so plainly in the PR; never fake it.
- **The ticket conflicts with CLAUDE.md:** CLAUDE.md wins. Note it on the issue.

---

## Appendix — current state of S0 (Delivery runway), as of this handoff
Sprint branch `sprint/core-s0-delivery-runway` exists in both repos. Sprint issues: shoaibrain/edforge#912, shoaibrain/edforge-saas-frontend#507.

**Already done** (open PRs into the sprint branch, awaiting review and merge):
| Ticket | PR / outcome |
|---|---|
| 0.B08 authz-coverage | #939 |
| 0.B04 runtime flags | #940 |
| 0.B09 reconcile | #941 |
| 0.B01 integration tables and fake Cognito | #942 |
| 0.B02 access harness | #943 |
| 0.B10 policy decisions draft | #944 (awaiting owner sign-off) |
| 0.F01 contract tests | shoaibrain/edforge-saas-frontend#525 |
| 0.B05 | no code: builds already deterministic (evidence on #931) |
| 0.B11 | owner-run runbook posted on #937 |
| 0.B12 | dispositions posted on #938 |

**Remaining for cloud agents**

*Backend*
- **0.B03 · Persona fixtures** (#929). Integration fixtures that write real entity rows into the core DynamoDB Local tables, plus JWT claim builders. **Depends on #942** (0.B01) being merged into the sprint branch; do it after that.
- **0.B06 · Synthetic persona seeder** (#932). **Premise correction:** the ticket says "Cognito `MessageAction: SUPPRESS`", but data must be written **through the API**, like `finance-seed-demo-family.ts`, and the API cannot suppress invites. **Owner-approved approach (2026-11-16) — implement exactly this:**
  1. Create users, staff, role assignments and students/guardians through the API, with a TenantAdmin ID token read from `EDFORGE_JWT` (env only, never a CLI argument) and the base URL from `EDFORGE_API_BASE`.
  2. Give every persona an SES-simulator address, `success+core-<persona>@simulator.amazonses.com`, so invites never bounce or reach a person.
  3. Set each persona's password with Cognito `AdminSetUserPassword --permanent`, using operator AWS credentials. Passwords come from a local file named by `CORE_PERSONA_SECRETS` (outside the repo, never committed). This is the script's only direct AWS write.
  4. Keep the guards: tenantTag-gated, dry-run default, `--apply --confirm <tenant name>`, idempotent with a marker.

  Personas: Parent; Student; Teacher; Teacher+Parent; Principal; VicePrincipal; Accountant; a no-role user; a terminated staff member with a login; a two-child, two-guardian family across two test schools, with one guardian portal-linked and one not.
- **0.B07 · `npm run core:smoke`** (#933). Signs in each 0.B06 persona over SRP (`USER_SRP_AUTH`), reading the same secrets file, and runs the probe matrix the ticket lists, compared with `core-iam-smoke.expected.json`. Output is sanitized role × probe → status and count. Unit-test it with recorded responses; it cannot run against AWS from the cloud session.

*Frontend*
- **0.F02 · Personas in the e2e role data** (#522). A **WIP commit** from an interrupted run is on `core/s0/0.F02-e2e-personas` (`3c14ad48`, partial, unreviewed). Review it, continue or redo it, and keep the ticket's scope.
- **0.F03 · Route-affordance snapshot** (#523). Not started. It must record **today's** behaviour, including known-wrong affordances such as Teacher seeing "Add Staff Member", or Parent and Student opening `/people`.
- **0.F04 · Design-review baseline capture** (#524) is **not** for cloud agents. The coordinator captures it with the live synthetic personas after 0.B06 runs.

---

## Repository and branch map

**Repositories**
| Repo | Default branch | Role |
|---|---|---|
| `shoaibrain/edforge` | `main` | Backend: NestJS services (identity, academics, finance) on Lambda, CDK stacks, ops scripts, `packages/shared-types` |
| `shoaibrain/edforge-saas-frontend` | `main` | Frontend: shell plus MFEs (people, academics, finance), Vite, TanStack Router, Vercel |

**Label.** `platform-core` on every epic issue in both repos.

**Trackers.** shoaibrain/edforge#926 · shoaibrain/edforge-saas-frontend#520.

**Sprints → sprint branches → sprint issues.** The coordinator creates a sprint branch at that sprint's kickoff, and cuts the ticket sub-issues then.

| Sprint | Slice | Sprint branch (both repos) | Backend issue | Frontend issue |
|---|---|---|---|---|
| S0 | Delivery runway | `sprint/core-s0-delivery-runway` (exists) | shoaibrain/edforge#912 | shoaibrain/edforge-saas-frontend#507 |
| S1 | Stop the leaks | `sprint/core-s1-stop-the-leaks` | shoaibrain/edforge#913 | shoaibrain/edforge-saas-frontend#508 |
| S2 | Read scope | `sprint/core-s2-read-scope` | shoaibrain/edforge#914 | shoaibrain/edforge-saas-frontend#509 |
| S3 | Write binding and service boundary | `sprint/core-s3-write-binding` | shoaibrain/edforge#915 | shoaibrain/edforge-saas-frontend#510 |
| S4 | Truthful roles and an audit trail | `sprint/core-s4-roles-and-audit` | shoaibrain/edforge#916 | shoaibrain/edforge-saas-frontend#511 |
| S5 | Guardian link and parent portal (fixes GP-01) | `sprint/core-s5-guardian-link-portal` | shoaibrain/edforge#917 | shoaibrain/edforge-saas-frontend#512 |
| S6 | Staff lifecycle command | `sprint/core-s6-staff-lifecycle` | shoaibrain/edforge#918 | shoaibrain/edforge-saas-frontend#513 |
| S7 | Staff logins and a truthful directory | `sprint/core-s7-staff-logins-directory` | shoaibrain/edforge#919 | shoaibrain/edforge-saas-frontend#514 |
| S8 | Accounts, invitations and sessions | `sprint/core-s8-accounts-invites-sessions` | shoaibrain/edforge#920 | shoaibrain/edforge-saas-frontend#515 |
| S9 | Revocation and sign-in hardening | `sprint/core-s9-revocation-signin` | shoaibrain/edforge#921 | shoaibrain/edforge-saas-frontend#516 |
| S10 | Access timeline and observability | `sprint/core-s10-timeline-observability` | shoaibrain/edforge#922 | shoaibrain/edforge-saas-frontend#517 |
| S11 | Relationship lifecycle and guardian directory | `sprint/core-s11-relationship-lifecycle` | shoaibrain/edforge#923 | shoaibrain/edforge-saas-frontend#518 |
| S12 | UI truth, accessibility, i18n | `sprint/core-s12-ui-truth-a11y-i18n` | shoaibrain/edforge#924 | shoaibrain/edforge-saas-frontend#519 |
| S13 | Data hygiene and production gate | `sprint/core-s13-data-hygiene-gate` | shoaibrain/edforge#925 | — (no FE wave) |

**S0 ticket sub-issues** (cut at kickoff; later sprints follow the same pattern):

| Ticket | Issue | Ticket branch |
|---|---|---|
| CORE-0.B01 | shoaibrain/edforge#927 | `core/s0/0.B01-add-the-academics-table-and-a-fake-cogni` |
| CORE-0.B02 | shoaibrain/edforge#928 | `core/s0/0.B02-generalise-the-access-harness-to-identit` |
| CORE-0.B03 | shoaibrain/edforge#929 | `core/s0/0.B03-persona-fixtures-including-multi-role-an` |
| CORE-0.B04 | shoaibrain/edforge#930 | `core/s0/0.B04-runtime-flag-reader` |
| CORE-0.B05 | shoaibrain/edforge#931 | `core/s0/0.B05-deterministic-lambda-bundles` |
| CORE-0.B06 | shoaibrain/edforge#932 | `core/s0/0.B06-synthetic-persona-seeder-for-the-interna` |
| CORE-0.B07 | shoaibrain/edforge#933 | `core/s0/0.B07-core-iam-probe-runner-npm-run-core-smoke` |
| CORE-0.B08 | shoaibrain/edforge#934 | `core/s0/0.B08-authz-coverage-counts-decorator-without` |
| CORE-0.B09 | shoaibrain/edforge#935 | `core/s0/0.B09-read-only-reconciliation-r1-r6-r12` |
| CORE-0.B10 | shoaibrain/edforge#936 | `core/s0/0.B10-record-policy-decisions-pol-01-13` |
| CORE-0.B11 | shoaibrain/edforge#937 | `core/s0/0.B11-gp-01-read-only-diagnosis` |
| CORE-0.B12 | shoaibrain/edforge#938 | `core/s0/0.B12-disposition-of-walkthrough-q1-and-q3` |
| CORE-0.F01 | shoaibrain/edforge-saas-frontend#521 | `core/s0/0.F01-contract-tests-fe-request-bodies-parse-w` |
| CORE-0.F02 | shoaibrain/edforge-saas-frontend#522 | `core/s0/0.F02-add-missing-personas-to-the-e2e-role-dat` |
| CORE-0.F03 | shoaibrain/edforge-saas-frontend#523 | `core/s0/0.F03-route-affordance-snapshot` |
| CORE-0.F04 | shoaibrain/edforge-saas-frontend#524 | `core/s0/0.F04-design-review-baseline-capture` |

**Docs PRs** (all in `shoaibrain/edforge`):
| PR | Contents |
|---|---|
| this handoff PR → `main` | the audit, the walkthrough evidence, the sprint plan and this handoff |
| #910, #911 | the same evidence and plan, targeted at the audit branch; superseded once this PR merges |
| #944 | the policy decisions draft, targeted at the S0 sprint branch |

**Key code added in S0** (on the sprint branch once its PRs merge):
| Path | Purpose |
|---|---|
| `server/application/libs/common-utils/src/runtime-flags.ts` | `flag()` (#940) |
| `server/application/test/access-harness.ts` | role tables (#943) |
| `server/application/test/integration/core/` | DynamoDB Local tables and fake Cognito (#942) |
| `scripts/operations/core-iam-reconcile.ts` | reconciliation (#941) |
| `scripts/audit/authz-coverage.ts` | guard-aware classification (#939) |
