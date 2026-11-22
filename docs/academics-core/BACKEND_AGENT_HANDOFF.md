# Academics Core: backend agent handoff

**What this is.** The full brief for the backend agent that takes the EdForge **Academics Core** epic. Read it top to bottom before touching code. It assumes no access to the owner's workstation, chat history or claude.ai links: everything it cites is in GitHub (`shoaibrain/edforge`, `shoaibrain/edforge-saas-frontend`).

**What EdForge is.** A multi-tenant education management information system (EMIS) for schools, Ed-Fi aligned, first deployed for private schools in Nepal under the PABSON governance body (archetype `PABSON`, with a `GENERIC` fallback). AWS serverless: NestJS services (identity, academics, finance) run as Lambda functions behind API Gateway, with single-table DynamoDB per service, Cognito, and EventBridge. The tenant UI is a separate repo (`edforge-saas-frontend`, React micro-frontends).

**What this epic is, in one sentence.** Make the academic half of EdForge (classrooms, attendance, gradebook and grading policy, classwork, courses and curriculum, student records, guardians, import, official reporting) **complete, correct, secure and auditable** on the infrastructure that already exists. It is a **correction epic, not a feature epic.**

---

## 0. Ground rules

### Roles

| Role | Does | Never does |
|---|---|---|
| **You (backend implementer)** | Triage, design notes (ADRs), implement tickets, write tests, open PRs, answer review | Deploy, merge, publish packages, decide policy |
| **Coordinator / deployer** | Reviews PRs, checks deploy readiness, runs every deploy through `scripts/deploy.sh`, owns the deploy ledger | Writes product code |
| **Owner** | Merges, publishes `@aibrains/shared-types`, signs policy decisions (POL-A1…A6), says go for phase 2 | — |

### Hard boundaries

- No deploys: no `cdk deploy`, no `scripts/deploy.sh`, no AWS calls with real credentials (no `aws` CLI, SSM, Cognito or DynamoDB against AWS).
- No merges, no pushes to `main` or to a sprint branch, no force-push of a branch with an open PR.
- No `npm publish`. Write "needs owner publish" in the PR.
- No edits to the **body** of an issue you didn't open. Add comments instead.
- No tenant ids, user ids, emails, hostnames, tokens or ARNs in commits, PRs, issues or docs. Use placeholders.
- No AI attribution of any kind in commits or PRs: no `Co-Authored-By`, no "Generated with" footer.
- No bare `@name` in GitHub text; wrap package names in backticks (`` `@aibrains/shared-types` ``).
- Don't touch Platform Core's tickets, branches or flags (section 3), and don't touch AdminWeb (`client/AdminWeb`).
- `CLAUDE.md` at the repo root is binding. Every edit trap in it broke production once. If a ticket conflicts with it, `CLAUDE.md` wins; say so on the ticket.

### Correction, capability, feature

Every item carries one of three kinds. The kind decides the order.

| Kind | Means | Example | Order |
|---|---|---|---|
| `kind:integrity` | Data is lost, wrong, partial or unenforced today | Section gradebook read drops grades after 500 rows; a policy PATCH returns 200 and drops `gpaScale` | First, in every sprint |
| `kind:capability` | The product already shows it; the backend half is missing or partial | Close a classroom; re-enroll a returning student on the same record | Second |
| `kind:feature` | Genuinely new | Roster PDF, saved import mappings, messaging, standards entities | Last; S8 and S9 are **phase 2** and start only on the owner's go |

If you find yourself designing a new entity, a new service or a new AWS resource, stop and check: the item is probably a feature, or there is an existing place to extend. Prefer extending what exists (an entity, a module, a helper Core already built) over adding anything.

---

## 1. Read first (sources of truth, in order)

1. **`CLAUDE.md`** (backend root). Then the frontend repo's `CLAUDE.md` for the route and wire-shape rules your API must satisfy.
2. **The epic.** Tracker **shoaibrain/edforge#1279**: scope, workflow, base ref, themes, owner decisions, label legend. Sprint issues **#1268 (S0) … #1278 (S10)**: goal, done-when, ticket table, dependencies, the frontend stubs each one unblocks. Find everything with `gh issue list --repo shoaibrain/edforge --label academics-core --state all`.
3. **The requests.** **#1246–#1263** (filed during the UI redesign, one per page or module) and **#1264–#1267** (gaps found while building the epic). The request body is the source of truth for the ask; the **"Epic placement" comment** on each one says which sprint each item lands in and what it overlaps.
4. **Platform Core** (identity and access, in flight): tracker **#926**. On it, read two comments in full: the **Implementation ledger (backend)** (every helper Core added, every flag, every route) and the **Deploy ledger (Platform Core)** (what is deployed, from which ref, and the deployer's corrections). The plan and the process this epic copies: `docs/platform-core-audit/CORE_SPRINT_PLAN.md` and `CLOUD_AGENT_HANDOFF.md` on branch `claude/core-cloud-handoff` (PR #945).
5. **The design record (why the UI asks for what it asks).** `docs/design/wave-1/` in `edforge-saas-frontend`, on branch `docs/wave-1-design-handoff` (PR #573 until merged). Read the specs that match your sprint:

   | Spec (`docs/design/wave-1/specs/`) | Relevant to |
   |---|---|
   | `classroom-create-edit-rules-and-referential-integrity.md` | #1264 (classroom form backend), #1265 (write locks), S3 |
   | `classroom-create-edit-implementation-plan.md` | S3 |
   | `classroom-people-implementation-plan.md` | #1246, S3 |
   | `classroom-progress-classwork-overview-implementation-plan.md` | #1252, S1, S4 |
   | `classrooms-module-implementation-plan.md` | #1247–#1251, S1, S7 |
   | `course-create-edit-rules-and-referential-integrity.md` | PR #1164, PR #1180, #1253, #1254, S2 |
   | `course-create-edit-implementation-plan.md`, `curriculum-module-implementation-plan.md` | #1253–#1256, S2, S8 |
   | `students-module-implementation-plan.md` | #1257–#1263, S5, S6 |

   Boards are frozen at approval; **production behaviour is the source of truth**.
6. **The frontend's stubs and stopgaps.** `apps/academics/src/lib/backend-pending.ts` on frontend `main` lists the 31 endpoints the live UI is waiting for; `grep -rn "backendPending(" apps/` shows where each is called. The UI also computes several rules **client-side as a stopgap** until the server owns them. These modules are the **reference behaviour** to port and then pin with shared fixtures:
   - `lib/school/policy.ts`, `marks.ts`, `gradebook.ts`: pass mark, letter lookup, blank / missing / excused, pre-primary (K/KG, ECD, PPC) not judged
   - `lib/school/attendance.ts`, `attendance-day.ts`, `calendar.ts`, `monthly-report.ts`: attending categories, rates, school days, BS months
   - `lib/school/curriculum.ts`: compulsory subjects per band (`CORE_BY_ARCHETYPE`)
   - `lib/classroom-rules.ts`, `classroom-checks.ts`, `course-rules.ts`, `course-checks.ts`: classroom and course integrity rules
   - `lib/school/admission.ts`, `enrollments.ts`, `families.ts`, `import.ts`: admission, movements, families, import matching

---

## 2. The state of the code today (verify it yourself before you branch)

### `main` is not production

**Platform Core is deployed to production from its chained sprint branches and is not merged to `main`.** On 2026-11-19, `origin/main` (`3a714926`) was 310 commits behind the top of the Core stack (`origin/core/s13/13.B11-iam-docs`). Core's academics changes (guards, read scope, guardian links, the outbox, enrollment counts, pagination, version checks) exist only on those branches.

Consequences:

- **A branch cut from `origin/main` lacks Core's code, and deploying it would roll Core back in production.** Never do it.
- **Base ref** for every ACAD branch:
  - while the Core stack is unmerged: the top of the Core stack that the deployer has deployed or is about to deploy (read the deploy ledger on #926);
  - once Core merges: `origin/main`.
  Note the base ref and its SHA on the sprint issue at kickoff.
- Rebase each ACAD sprint branch onto the newer base before it goes to the deployer.
- **No chained ACAD sprint branches.** Each ACAD sprint branch stands on the base ref alone. Core's chained tips carried each sprint's B99 flag removal into the next deploy, and the deployer enforced two sprints' flags without their warn window (the "Correction" on the #926 deploy ledger). Remove a flag only after it has run at `enforce` in production.

Check it like this:
```bash
git fetch origin --prune
git rev-list --count origin/main..origin/core/s13/13.B11-iam-docs   # >0 means Core is still unmerged
gh api repos/shoaibrain/edforge/issues/926/comments --jq '.[] | select(.body|test("Deploy ledger")) | .body' | head -80
```

### Branches and PRs that already exist

- `sprint/acad-s1-course-pages` (at old `main`) with **PR #1164** (`acad/s1/T1-course-rule-types`: course rule codes and grade helpers in shared-types) and **PR #1180** (`acad/s1/T2-course-rules-service`: `CourseRulesService`, `/courses/validate`, `/code-availability`, `/:id/impact`, the enrollment grade check). These were built before the epic existed and belong to **ACAD-S2** (tickets 2.B01, 2.B02). Platform Core reviewed both as "change":
  - renumber shared-types into this epic's range (0.106+);
  - on #1180, fix the API Gateway route-count pins and regenerate `tenant-api-lambda.json` and the authz coverage doc.

  At S2 kickoff: rebase them onto the S2 sprint branch (which sits on the base ref), retarget them, and apply those fixes. Deleting the old sprint branch is the owner's call.
- Nothing else under `sprint/acad-*` or `acad/*` should exist. If something does, find out who made it before using it.

### The academics service map (at the Core tip)

`server/application/microservices/academics/src/`: `sections`, `section-attendance`, `attendance`, `grades`, `classwork`, `courses`, `enrollment`, `students`, `families`, `exams`, `results`, `promotion`, `promotion-rules`, `board-exams`, `external-exams`, `dashboard`, `common`, plus `worker.ts` (jobs and outbox) and `lambda.ts`. Shared Zod schemas: `packages/shared-types/src/` (version 0.105.0 at the Core tip; this epic starts at **0.106.0**).

### Verified status of every request

See **Appendix A**. It was checked against the Core tip on 2026-11-19. Line numbers drift: re-verify each `file:line` before you change it.

---

## 3. How this epic fits with Platform Core (in flight)

**Platform Core owns** identity, accounts, roles and role grants, staff and staff lifecycle, guardian links and the guardian directory, the parent and student portals, sessions and revocation, the people audit, and the identity reconciliation. **Academics Core owns** everything academic built on top of those. Finance is separate (E0–E11).

**State (2026-11-19):** Core's backend wave is complete (S0–S13 all have PRs). The deployer has deployed through S10; S11–S13 are next. Several POL decisions are still unsigned and run on recommended defaults behind flags. The frontend waves for Core have not started.

### Coordination rules

1. **One deploy at a time across both epics.** An ACAD sprint deploy waits for any Core deploy in progress. Until Core's S13 is deployed, only ACAD backend waves run; the first ACAD deploy follows Core S13.
2. **shared-types:** Core reserves 0.98–0.105 (none published yet). ACAD starts at **0.106.0**. Each bump updates the consumer pins in the same PR (`server/application/package.json`, `server/package.json`, root lockfile): `^0.x` caret rule, see `CLAUDE.md`.
3. **Files Core changed are hot.** Core rewrote large parts of `academics/src/students/`, `enrollment/`, `families/`, `common/guards/` and `common/services/`. Before editing any of these, `git log <base ref> -- <file>` to see which Core ticket last touched it, and keep its invariants (the transfer transaction, guardian link rows, the contact-restricted mask, the version check in `updateStudent`).
4. **Don't fork Core's work.** If an ACAD item needs a change inside Core's scope (a new role grant, a new guardian field, a staff permission), comment on the Core ticket that owns it or on #926. Don't patch identity yourself.
5. **Flags:** use `flag(service, key)` from `@app/common-utils` (CORE-0.B04): default `off` keeps today's behaviour, then `warn` logs and emits a metric without refusing, then `enforce`. ACAD flag names start with `acad` (for example `acadStrictDtos`). Each tightening ships dark and is flipped by the deployer.

### What to reuse (from the Core implementation ledger on #926)

| Need | Reuse | Where |
|---|---|---|
| Read every page, not one | `queryEveryPage`, `forEachQueryPage` (CORE-13.B01) | identity `common/services/query-pages.ts` only; academics has the single-page `queryGSIFilled`. S1.B01 lifts it into `libs/common-utils` |
| Paged API responses | Opaque cursors: `OpaqueCursorInterceptor`, `sealCursor`, `openCursor` (CORE-13.B09) | `@app/common-utils` `opaque-cursor.ts` |
| "Enrolled" counts | `summariseEnrollments`, `readYearEnrollments`, `isEnrolled`: **the** one enrolled-count definition (CORE-12.B01) | academics `enrollment/enrollment-counts.ts` |
| Lost-update protection | `versionGuardIfOn`, `withGuard`, `versionConflictOr` (CORE-13.B02, flag `versionCheck`) | `@app/common-utils` `optimistic-version.ts` |
| Who can read what | `DataScopeService` (CORE-S2), `checkStudentInScope` | academics `common/` |
| Who can write a student | `student-school-binding.ts`, `student-write-school.guard.ts` (CORE-S3) | academics `students/` |
| Role grants, school and section scope | CORE-S4 grants (`effectiveGrants`), `common/role-context.ts` | identity `roles/`, academics `common/` |
| Audit rows | `AuditedWriteService` / `peopleAuditRow` pattern: same row shape, written inside the caller's transaction (CORE-S4, S10) | identity `common/services/audited-write.service.ts`, bound to identity's client. S1.B13 lifts the pattern into `libs/common-utils` |
| Async work | academics outbox, `job-runner.ts`, the worker's `productionOutboxHandlers` (CORE-S5) | academics `common/services/`, `worker.ts` |
| Guardian list and search | `GuardianDirectoryService`, `GET /academics/schools/{schoolId}/guardians` (CORE-11.B05) | academics `students/guardian-directory.ts` |
| Role-table tests | `createAccessHarness({ service })`, `persona()`, `roleTable()`: the 14 personas (CORE-0.B02) | `server/application/test/access-harness.ts` |
| Nightly checks | `CoreReconcile` (R1–R12) as the model for the academic reconciliation | `server/lib/core-reconcile/` |
| BS ↔ AD dates | `gregorianToBs`, `bsToGregorian`. Never write a second converter | `@aibrains/shared-types` `utils/bikram-sambat.ts` |

---

## 4. Your first job: ACAD-S0 (triage, decisions, design). No product code.

S0 turns a pile of requests into a plan you have checked yourself. Deliverables, in order:

### 4.1 Triage every request item (S0.B03 extended)

For each item of #1246–#1267, confirm the classification in Appendix A against the base ref, then post **one comment per request**:

```
**Triage (Academics Core S0)** — base ref <ref> @ <sha>
| Item | Status | Evidence | Kind | Ticket |
|---|---|---|---|---|
| 1 | CONFIRMED / PARTLY / ALREADY DONE / NEW | file:line | integrity / capability / feature | ACAD-<n>.Bnn |
Premise issues: <none, or what is wrong and the proposed alternative>
```

- **ALREADY DONE** (by `main` or by a Core ticket): name the commit or ticket, and propose closing the item.
- **Premise false** (the bug isn't there, or the ask conflicts with Ed-Fi, `CLAUDE.md` or a Core invariant): don't improvise. Say so with evidence and a proposed alternative.
- **Overlap with Core:** name the Core ticket and whether it fully covers the item.

Post a summary on the tracker when done: counts per status, items you propose to drop or move, any sprint that changed shape.

### 4.2 Discovery audit (S0.B03)

Read-only audit of the academic areas the UI hasn't reached yet: exams and result cards, promotion and promotion rules, timetable and bell schedule, academic years and calendar, report cards, board and external exams, IEMIS Flash I/II. Look for the same defect classes Appendix A shows (single-page reads, silent field drops, client-side policy maths, missing audit, missing write locks, country branches instead of archetype). File one request per real gap, using the request format of #1246–#1263 (what the UI or operator sees, the evidence with `file:line`, the ask, the Ed-Fi entity). Label each `academics-core` plus area and kind, and place it in S7 or later with a placement comment.

### 4.3 ADRs (S0.B01)

One short ADR per cross-cutting theme in `docs/academics-core/adr/` (add a `!/docs/academics-core/` negation to `.gitignore`: `/docs/*` is allow-listed per directory by repo convention). Each: context (cite requests), decision, consequences, which tickets it governs. Section 5 below seeds them.

### 4.4 Owner decisions (S0.B02)

Write the decision record `docs/academics-core/decisions.md` with one entry per POL-A1…A6 (tracker #1279). For each: the question, the options, the recommended default with its Ed-Fi and PABSON reasoning, what is blocked until it's signed. **Don't decide.** As Core did, a ticket blocked on an unsigned decision may be built against the recommended default behind a flag that defaults off, with the PR marked "assumes POL-Ax recommended default: needs sign-off before merge".

### 4.5 Runway (S0.B04)

Record the base ref and SHA on #1268. Cut `sprint/acad-s1-stop-silent-loss` from it, only after the owner confirms the triage. Confirm the deploy queue with the deployer on #926.

**S0 is done** when the triage comments, the discovery issues, the ADR PR and the decision record exist, and you have posted the "S0 complete" comment (section 7) on #1268.

---

## 5. Cross-cutting design (seeds for the ADRs)

1. **Validated, strict input, staged.** Today grading policy, `grades/record(/bulk)`, section attendance and classwork take **unvalidated** bodies, and the schemas that are validated strip unknown fields and return 200 (#1246.7, #1249.1, #1254.1). First give every academic write body a Zod DTO. Target: unknown or non-writable fields return `400` with a stable `code` and the field list. Because a client might be sending extra fields today, stage it behind `acadStrictDtos`: `warn` logs and counts every field that would be refused, and `enforce` refuses. Check the frontend's payloads (its `services/academics.service.ts`) before enforcing.
2. **Full reads.** No DynamoDB `Limit` applied before a filter, no top-N lists presented as "all", counts of unique students. Use the Core query-page helpers; page responses with opaque cursors and return a `total` where the UI shows one.
3. **One server-side policy module.** Pass mark, letter lookup with rounding, blank vs missing vs excused, NEB terminal-fail letters (NG), pre-primary not judged, attendance attending categories, excused and half days, the chronic threshold, minimum days. One pure module with unit tests, used by every summary, overview, finalize and re-derive path. Port the frontend's semantics (section 1, item 6) and pin both sides with the same fixtures. Branch on `archetype`, never on country (CI enforces it).
4. **School calendar service.** Instructional days and the school's months (BS for PABSON) for any date range, from the academic year, the calendar and the holidays already stored. Attendance rates, monthly reports and "school days" use it. No second calendar.
5. **Section scope and write authority.** First close the gap (S1.B14): classwork writes check no scope, and section-attendance writes don't check the section. Then (S4.B01) a classroom's own staff (teacher of record, co-teacher: Ed-Fi `StaffSectionAssociation` with a classroom position) can write that classroom's classwork, marks and section attendance without school-wide scheduling permissions. Today staff live on the section as `primaryTeacherId` / `coTeacherIds` (no association entity), and the default Teacher role has no `grades:create`. Role defaults are Platform Core's; agree that change on #926. Build on the CORE-S4 grants and role context, prove it with role-table specs, and keep school-wide permissions working as before.
6. **One write-lock rule** (#1265). Closed classroom, finalized term, archived course: one small pure state module plus one guard called by every academic write, returning `SECTION_CLOSED`, `TERM_FINALIZED` or `COURSE_ARCHIVED` in the standard error envelope `{ code, message, meta }`. Unfinalize and reopen lift it, audited.
7. **Academic audit** (#1266). One audited-write helper in academics with the people-audit row shape (`changedBy`, `changedByName`, `before`, `after`, `reason`), written in the same transaction as the change. It lands **in S1** because S1's writes need it. The read endpoint and a coverage spec that fails when a write skips it come in S10.
8. **Returning students** (#1258, #1259, #1263). One matching rule (name, date of birth, guardian phone, students who left included) used by admission, re-enroll and both imports. A returning student is re-enrolled on the **same** record (a new `StudentSchoolAssociation`), never duplicated. Admission is one transaction.
9. **Archetype curriculum config** (#1254, #1256, #1250.4, PR #1164). Bands, compulsory subjects, optional groups, streams, credit-hour defaults and reporting templates live in archetype config next to `tenant-locale-defaults`, not in code branches. `GENERIC` gets sensible empty defaults.
10. **Exit and drop reasons.** Withdraw, transfer, no-show and section drop store a reason (Ed-Fi `ExitWithdrawTypeDescriptor` for school exits) and an end date. Movements are readable by date range. Graduated is not counted as withdrawn.

**Ed-Fi naming.** Use Ed-Fi entity and descriptor names in new fields and schemas: `Section`, `StudentSectionAssociation`, `StaffSectionAssociation` (`ClassroomPositionDescriptor`), `GradebookEntry`, `StudentGradebookEntry`, `Grade`, `GradingPeriod`, `StudentSectionAttendanceEvent`, `StudentSchoolAttendanceEvent`, `CourseOffering`, `LearningStandard`, `StudentSchoolAssociation`, `ExitWithdrawTypeDescriptor`, `InstructionLanguage` (not `MediumOfInstruction`), `EducationalEnvironmentDescriptor`. School-local grade labels (PG, NUR, LKG, …) stay the school's; the canonical projection happens only at the reporting boundary (`CLAUDE.md`, "School-first architecture").

**Multi-tenancy and RBAC on every route.** Every key is tenant-scoped (bare tenant UUID partition, per the entity factories). Every new read goes through `DataScopeService`. Every new or changed route gets a role-table spec over the 14 personas and an update to `scripts/audit/authz-allowlist.txt` / `authz-baseline.txt` (`npm run lint:authz`). A cross-service table read gets its IAM grant in the `tenant-template-stack-basic` diff (`CLAUDE.md`: an empty diff is the bug).

---

## 6. Sprint order (from the tracker)

| Sprint | Slice | Mostly | Waits on |
|---|---|---|---|
| S0 #1268 | Triage, decisions, discovery, ADRs | — | — |
| S1 #1269 | Stop silent data loss and wrong numbers; validate write bodies; scope on classwork and section-attendance writes; audit writer | integrity (P0) | S0; Core S13 deployed before the first ACAD deploy |
| S2 #1270 | Courses and curriculum integrity; adopt PR #1164/#1180 | integrity, capability | S1 |
| S3 #1271 | Classroom roster and lifecycle; classroom form backend (#1264); write lock part 1 | capability, integrity | S2 |
| S4 #1272 | Teaching writes (section write authority); write lock part 2 | integrity, capability | Core S4 live (it is), S3 |
| S5 #1273 | Student records and movements | integrity, capability | Core S5 and S11 live |
| S6 #1274 | Families and import | capability | Core S11 live, S5 |
| S7 #1275 | EMIS reporting, school calendar service | capability | S3, S0 discovery |
| S8 #1276 | **Phase 2**: standards, classwork scheduling, files | feature | owner's go, S2 |
| S9 #1277 | **Phase 2**: messaging | feature | owner's go, S6, POL-A2 |
| S10 #1278 | Audit read and coverage, nightly reconciliation (#1267), repairs, production gate | integrity | all |

Inside a sprint: integrity tickets first, then capability, then features.

---

## 7. Workflow, gates and signals

**Per ticket.**
1. Branch `acad/s<N>/<ticket-id>-<slug>` from a fresh `origin/sprint/acad-s<N>-<slug>`. One ticket, one branch, one PR. Stack only when a ticket truly needs another's unmerged code, and say so.
2. Re-read the ticket and its source items. Re-verify every `file:line`. Grep for an existing helper (section 3) before writing one.
3. Smallest change that meets the ticket. No drive-by refactors, no single-caller abstractions, no compatibility shims, no comments that restate code.
4. Tests ship with the change: unit tests; a role-table spec for any authz change; DynamoDB Local integration specs where the ticket touches transactions or pagination (if Docker isn't available, say so in the PR; never claim a test you didn't run).
5. Commit with `git commit -s` (DCO), `type(scope): summary`, a body that explains why, ending `Closes #<ticket>`. Never amend after pushing.
6. Open the PR into the sprint branch with title `ACAD-<id>: <summary>`.

**Gates (paste sanitized results in every PR).**
```bash
npm ci && (cd packages/shared-types && npm run build)
npm run typecheck:cdk
cd server/application && npx tsc -p microservices/academics/tsconfig.app.json --noEmit   # and any other touched service
npm run lint                       # errors fail; warnings are the known ratchet
cd server/application && npx jest <touched specs> && npm run test:academics
npm run lint:routes && npm run openapi:check && npm run lint:authz
bash scripts/lint/check-no-country-branch.sh
cd server && npx jest lib/          # when CDK changes
```
- **Route changes:** the Nest controller, then `server/lib/tenant-api-prod.json` and `server/lib/route-map.json`, then `npm run openapi:generate`, committing the regenerated `tenant-api-lambda.json`. Update the API Gateway route-count pins in the server-lib specs.
- **New providers or guards:** register them in `academics/src/__tests__/module-wiring.spec.ts` in the same PR.
- **DynamoDB:** no arithmetic in a `ConditionExpression`; reserved words escaped (Core's CORE-DEPLOY-2 broke on `roles`); one `query` call is one page.
- **Scripts that write data:** dry run by default, `--apply --confirm <tenant name>` to write, refuse unless the tenant is tagged `internal-dev` / `internal-dev-rehearsal`, idempotent, identifier-free output.

**PR body.**
```
Closes #<ticket>. Part of Academics Core S<N> (#<sprint issue>). Targets `<sprint branch>` (base ref <ref>@<sha>).
**What.** <the change and why, citing the request item>
**Kind.** integrity | capability | feature
**How it ships.** <dark / additive / flag `acad…` default off — what the deployer will see in cdk diff>
**Tests.** <each gate and result; what each new test proves>
**Frontend.** <the backendPending stub(s) this unblocks and the exact response shape the UI will receive>
**Not done / deviations.** <premise issues, environment limits, owner actions such as a shared-types publish>
**Rollback.** <flag value, revert, or compensating script>
```

**Done signal** (one comment on the sprint issue when every ticket has a PR):
```
Implementation wave complete for ACAD-S<N>. Ready for coordinator review.
| Ticket | PR | Gates | Notes |
Blocked or premise issues: …
Owner actions needed: shared-types publish, decisions, script runs.
Frontend: stubs now ready to wire: …
```
Then stop. The coordinator reviews, the owner merges, and the deployer runs the dark deploy after any Core deploy in progress. You don't post "ready for deploy".

**If you're stuck:** an unsigned decision means you comment and skip the ticket (or build behind a flag that defaults off, per 4.4). A test you can't run gets said plainly. A conflict with `CLAUDE.md` or a Core invariant means you comment on the ticket and don't work around it.

---

## 8. Starter prompt (paste into the agent session)

```
You are the backend implementation agent for the EdForge Academics Core epic
(shoaibrain/edforge, tracker #1279). Read docs/academics-core/BACKEND_AGENT_HANDOFF.md
completely (until its PR merges: git show origin/claude/academics-core-handoff:docs/academics-core/BACKEND_AGENT_HANDOFF.md),
then the repo's CLAUDE.md, then the review comment on #1279. Your assignment: ACAD-S0 (#1268) — triage every request item against the
current base ref, the discovery audit, the ADRs and the owner-decision record. No
product code, no deploys, no merges, no publishes, no AWS. Start by establishing the
base ref (section 2) and posting it on #1268, then work section 4 in order. Stop after
posting the "S0 complete" comment.
```

---

## Appendix A. Verified status of each request (base ref: Core tip, 2026-11-19)

Checked against `origin/core/s13/13.B11-iam-docs` (f5b722c1). Paths: `A/` = `server/application/microservices/academics/src/`, `ST/` = `packages/shared-types/src/schemas/`. The Core diff leaves grades, courses, sections, classwork and the attendance overview unchanged apart from scope checks, so every CONFIRMED item holds on `main` too. Requests with corrections carry a "Verification note" comment.

**Status key:**
- **CONFIRMED:** the defect exists as filed. Correct it.
- **PARTLY:** part exists. Complete it.
- **DONE:** the code already does it. Confirm, then propose closing.
- **NEW:** nothing to correct. Build only in its sprint and kind order.

### What needs correction (integrity, CONFIRMED)

| Item | What's wrong today | Evidence | Ticket |
|---|---|---|---|
| #1248.1 | The section gradebook reads GSI1 with `Limit 500` and then filters by section: one page, so grades are silently missing on larger schools. `bulkFinalizeGrades` reuses this read, so **finalize can be partial** | `A/grades/grades.service.ts:581-591`, `:775` | S1.B01 |
| #1248.2/.3/.5 | The overview's pass mark is fixed at 60 with fixed buckets, a blank counts as 0, and documents are counted as students | `grades.service.ts:941-981`, `:941`, `:1082` | S1.B02 |
| #1248.4 | One page of 2,000 grades, no `termId` | `grades.service.ts:843-853` | S1.B03 |
| #1249.1 | A policy PATCH drops `gpaScale`, `schemeType` and `divisions`, and create drops the last two. **The body isn't validated at all** (plain interface) | `A/grades/grading-policy.service.ts:577-587`, `:71-82`, `:131-146` | S1.B04, S1.B07 |
| #1249.2–.5 | No terminal-fail (NG) exemption in overlap and coverage; archetype-named default policy; letters frozen at write time; the only default can be unset | `grading-policy.service.ts:626-668`, `:405`, `:585` | S1.B05/B06, S4.B06 |
| #1246.7, #1254.1 | Section and course schemas strip unknown fields; course `isActive` can't be set back to true | `ST/academics/course-section.schema.ts:75-79`, `course.schema.ts:199-202`, `A/courses/courses.service.ts:366-387` | S1.B07 |
| #1253.1 | The course list ignores `gradeLevel`, `academicSubject` and `curriculumRef` (its `total` is exact) | `A/courses/courses.controller.ts:68-76`, `courses.service.ts:222-228` | S1.B08 |
| #1247.1/.2 | The attendance overview's section query has `Limit 200` before a filter, one page, no year; "recorded" comes from school-day records | `A/attendance/attendance.service.ts:1891-1903`, `:1932` | S1.B09 |
| #1247.4/.5, #1257.5 | Rates use the fixed `PLATFORM_ATTENDANCE_COUNTING_POLICY`; at-risk is fixed at 90% over 90 days (the policy's thresholds are never read), top 20, enrollments capped at 500 | `attendance.service.ts:1211`, `:1954`, `:1808`, `:1656`, `:1555-1564` | S1.B10/B11 |
| #1252.1 (scope) | **Classwork writes check no data scope.** Section-attendance writes check only the student, not the section | `A/classwork/classwork.service.ts`; `A/section-attendance/section-attendance.service.ts:93`, `:185` | S1.B14 |
| #1252.1 (authority) | The default Teacher role has no `grades:create`, so `POST /grades/record` returns 403; classwork needs `scheduling:create/edit` | `identity/src/common/entities/role-assignment.entity.ts:280-287`, `A/grades/grades.controller.ts:46-65` | S4.B01 (role defaults: Core) |
| #1246.1 | Enroll checks only active, capacity, scope, status and annual enrollment: no grade, same-course or clash check (the grade check is in PR #1180, not on the base ref) | `A/sections/section-enrollment.service.ts:59-160` | S2.B02, S3.B01 |
| #1246.4 | The service accepts a drop `reason` and writes `droppedAt`, but the controller never passes the reason | `section-enrollment.service.ts:247`, `:280-286`; `sections.controller.ts:221-234` | S3.B04 |
| #1252.2/.4/.6 | Section attendance takes one date; there's no unfinalize and no delete | `section-attendance.controller.ts:93`; — | S4.B02/B04/B05 |
| #1252.5 | `scheduledAt` and attachment fields exist on schema and entity, but create and update never pass them | `ST/academics/classwork.schema.ts:73-74`; `classwork.service.ts` ~307-372 | S8.B08 |
| #1257.1 | The student list returns no total and has no sort | `A/students/students.service.ts:546-692` | S5.B01 |
| #1257.3 | Student search matches names and numbers only. Reuse the CORE-11.B05 guardian directory search | `A/students/student-search.ts:13-23`, `guardian-directory.ts` | S5.B02 |
| #1257.4 | Batch attendance trends are capped at 50 ids | `attendance.service.ts:1704` | S5.B03 |
| #1258.2 | Duplicate candidates include every status, but the controller strips status; there's no guardian-phone match | `students.service.ts:1453-1463`, `students.controller.ts:189-192` | S5.B05 |
| #1259 | Admission is three calls; the student is saved alone as `pending`; enrollment isn't atomic in itself | `students.service.ts:376-394`, `A/enrollment/enrollment.service.ts` ~202-249 | S5.B08 |
| #1262.1 | The exit reason is a free string not checked against the catalog; transfer hard-codes `Transferred`; no-show takes no body | `ST/enrollment/enrollment.schema.ts:545-551`, `enrollment.service.ts:961` | S5.B11 |
| #1263.1/.4 | The generic import has no dry run; job lists exist only for the government-register import | `students.controller.ts:239`, `:394`, `:438` | S6.B06/B09 |

### Partly there (complete it, don't rebuild)

| Item | What exists | What's missing | Ticket |
|---|---|---|---|
| #1247.6 | Daily summary broken down by grade | Weekday breakdown | S7.B07 |
| #1252.3 | Re-recording the same `assignmentId` updates that student's entry; it's refused when final | Assessment-level rename, points change and delete | S4.B03 |
| #1254.2 | `courseType` exists | It mixes required/elective with honors/ap/ib; needs a separate requirement field | S2.B05 |
| #1257.2 | Filtered pages already fill (`partial` only when the read budget runs out) | Sort only | S5.B01 |
| #1258.1 | Re-enrolling into a **new** year already works on the same record (`POST /enrollments`, `enrollmentType: 'returning'`) | An explicit path for admission and import with a status check; duplicates come from the registration flow | S5.B04 |
| #1260.2/.4/.5 | `residencyStatusDescriptor` on the enrollment; `previousSchool` on the student; `photoUrl` | Boarder and transport; `lastGradePassed`; documents | S5.B10, S8.B09 |
| #1261.1–.3 | `alternatePhone`, `emergencyContacts[]`; guardians de-duplicated at read time; the CORE-11.B05 directory search | Guardian role flags and "local guardian"; shared guardian identity; phone normalisation in search; family search beyond `namePrefix` | S6.B01–B03 |
| #1263.2 | The register import de-duplicates by `emisStudentId` and **skips** matches | Re-enroll the match; matching in the generic import | S6.B07 |

### Already done (confirm and propose closing)

- **#1261.4.** `FAMILY_GROUPS_ENABLED` is `"true"` (`server/service-info.txt:181`).
- **#1262.4.** Graduated, withdrawn and transferred are counted separately (`A/enrollment/enrollment-counts.ts:23-29`, CORE-12.B01).
- **#1252 "to confirm" items.** `assignmentId` is kept as sent, and blank and excused marks are skipped in calculations (`grades.service.ts:233`, `:1006`).

### New (no defect; build in sprint order)

- **#1246.2/.3/.5/.6/.8/.9:** batch, move, roster PDF (feature), close/reopen, eligible students, data report.
- **#1247.3/.7:** day status on the overview, `meetsToday`.
- **#1250, #1251, #1255, #1256:** reporting format and logs, messaging (phase 2), standards (phase 2), curriculum config.
- **#1253.2/.3:** usage, warnings on save.
- **#1254.3/.4:** credit-hour defaults, archived state.
- **#1258.3–.5:** roster-wide candidates, merge, test flag.
- **#1260.1/.3:** section and roll, parents' names.
- **#1261.5:** dismissed suggestions (feature).
- **#1262.2/.3:** transfer certificate, movements read.
- **#1263.3:** saved mappings (feature).
- **#1264–#1267:** the classroom form backend, the write-lock rule, the academic audit, the reconciliation.

### Facts the design rests on

- **Validation.** A global `ZodValidationPipe` (`A/app-setup.ts:33`) validates only `createZodDto` classes (`A/common/dto/zod-dtos.ts`), and schemas use Zod's default strip. Grading policy, `grades/record(/bulk)`, section attendance and classwork take **unvalidated** bodies (plain interfaces, `z.infer` types or `any`). There is no response serializer.
- **Audit.** Academics has no general audit writer: only `IemisAuditLogger` (descriptor edits, `AUDIT#IEMIS#` rows) and permission-decision logging. Identity's `AuditedWriteService` (`identity/src/common/services/audited-write.service.ts`) is bound to identity's client and entities. Lift the pattern into `libs/common-utils`.
- **Locks.** `isFinal` on grades is enforced on record and finalize with a version condition (`A/common/entities/grade.entity.ts:64`, `grades.service.ts:285-289`, `:721`, `:344-354`). Exam scores lock; promotion decisions lock. **Section attendance has no lock.**
- **Paging.** `queryEveryPage` exists only in identity (`identity/src/common/services/query-pages.ts:31`). Academics has `queryGSIFilled` (fills one page), `countGSI`, and paging loops in a few places.
- **Write authority.** Classwork uses `scheduling:create/edit` with no scope check. Grades use `grades:create` (record), and `grades:edit` (finalize, policy PATCH). Section attendance uses `attendance:create/edit`. Teacher scope is `DataScopeService.resolveTeacherScope` (`A/common/services/data-scope.service.ts:288-296`): the section's `primaryTeacherId` or `coTeacherIds`, read in one page. There is **no StaffSectionAssociation entity**; S4 decides whether the section's staff fields become one, or stay embedded with Ed-Fi naming.

## Appendix B. Labels

`academics-core` (epic) · `acad-s0`…`acad-s10` (sprint) · `area:sections|attendance|grades|grading-policy|classwork|curriculum|standards|students|guardians|import|messaging|emis-reporting` · `kind:integrity|capability|feature` · `edfi` · `archetype:pabson` · `rbac` · `data-integrity` · `fe-stub-waiting` (the live UI shows a "waiting on the backend" toast for it) · `needs-decision` · `blocked:platform-core` · `P0|P1|P2`.
