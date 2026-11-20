# Smoke suites — environment

## Dev tenant only

Run these suites **only against the dev tenant, never the pilot**. Most of them
write data (fee structures, invoices, payments, credit notes) and do not clean
up after themselves. Before a run, check that the token you export belongs to a
dev-tenant user and that `SCHOOL_ID` and every other id belong to that tenant.

Never commit a real URL, hostname, token, tenant id or school id: every value
below comes from the environment. Tokens expire; export a fresh one per run.

## Variables

| Variable | What it is | Read by |
|---|---|---|
| `API_BASE_URL` | API Gateway stage URL, no trailing slash. Paths are appended directly (`/finance/...`), with no `/api` prefix. | all suites below except `finance-ledger-render` |
| `SCHOOL_ID` | A school on the dev tenant. | all suites below (`identity-service-flow` creates its own) |
| `TENANT_ADMIN_TOKEN` | Cognito ID token of a TenantAdmin. | `finance-e2e-comprehensive`, `finance-edge-cases-e2e`, `finance-billing-flow`, `finance-bulk-ops-smoke`, `rbac-smoke-test` |
| `ID_TOKEN` | Cognito ID token. For `parent-portal-smoke` it must be a **parent's** token. | `golden-thread-flow`, `identity-service-flow`, `parent-portal-smoke` |
| `ADMIN_TOKEN` | Cognito ID token of an admin. | `finance-ledger-render` |
| `JWT` | Bearer token for the PDF checks. | `c1-pdf-endpoints.sh` |
| `STUDENT_ID` | A student on `SCHOOL_ID`. | `finance-e2e-comprehensive`, `finance-edge-cases-e2e`, `finance-billing-flow` |
| `STUDENT_ACCOUNT_ID` | That student's billing account id. | `finance-ledger-render` |
| `INVOICE_ID` | An existing invoice on `SCHOOL_ID`. | `c1-pdf-endpoints.sh`, `finance-ledger-render` |
| `PAYMENT_ID` | An existing completed payment on `SCHOOL_ID`. | `c1-pdf-endpoints.sh` |
| `ACADEMIC_YEAR_ID` | The academic year's **`yearId`** (the field is `yearId`, not `id`) from `GET /schools/{schoolId}/academic-years`. An empty value breaks fee-structure creation. | `finance-e2e-comprehensive`, `finance-edge-cases-e2e`, `finance-billing-flow`, `rbac-smoke-test` |

`finance-billing-flow` also reads the optional `ACADEMIC_YEAR` (the year's
label, default `2082-2083`). `finance-ledger-render` takes its API base from
`API_BASE` and the frontend from `FRONTEND_BASE`.

## Role tokens

| Suite | Tokens |
|---|---|
| `rbac-smoke-test` | `TENANT_ADMIN_TOKEN`, `PRINCIPAL_TOKEN`, `TEACHER_TOKEN`, `STAFF_TOKEN`, `COUNSELOR_TOKEN` — one per role. For the teacher scope checks also `TEACHER_SECTION_ID` (a section the teacher is assigned to) and `OUT_OF_SCOPE_STUDENT_ID` (a student outside the teacher's sections). |
| `parent-portal-smoke` | `ID_TOKEN` of a parent linked to a student on `SCHOOL_ID`. It checks that the parent can open their own child's records and not another's, so an admin token does not exercise it. |
| `finance-e2e-comprehensive` | `TENANT_ADMIN_TOKEN`. While charge adjustments are on (`FINANCE_CHARGE_ADJUSTMENTS_ENABLED`, found by the script's probe), Phase 11 also needs `PRINCIPAL_TOKEN` and `ACCOUNTANT_TOKEN`: internal-dev users holding only that role at `SCHOOL_ID`. Without them the phase is skipped with a loud warning (test users: #826); set `REQUIRE_CONCESSION_ROLES=1` to make that a failure. With the flag off it is skipped. |
| `golden-thread-flow` | A single `ID_TOKEN`; the script reads no per-role variables. Every module runs as that one user, so steps the user's role may not perform fail. |

## Example

```bash
API_BASE_URL="<api-base-url>" \
TENANT_ADMIN_TOKEN="<jwt>" \
SCHOOL_ID="<school-id>" \
STUDENT_ID="<student-id>" \
ACADEMIC_YEAR_ID="<yearId>" \
npx ts-node scripts/smoke-tests/finance-e2e-comprehensive.ts
```

## Finance term rehearsal (`finance-term-rehearsal.ts`, FIN-10.1, FIN-10.2)

One term's money end to end: fee structures → bulk bill → collect (cash, a
cheque, one family payment across two students) → corrections (charge
adjustment, a `return_money` and a `price_reduced` refund, a void, a write-off,
an opening balance set and revised downward with `confirmExistingHistory` and a
note) → statements. `reconcile()` runs over the rehearsal students' rows after
every step. Any violation, or a balance that did not move by the step's amount,
fails the run. From the corrections on, every step also checks each student's
statement: the FIN-8.1 breakdown identities, closing balance = account balance,
and a regenerated statement repeating the same figures.

- **Roles.** Concessions run as the TenantAdmin (`APPROVER_REQUIRED`); the
  write-off runs as the Principal. Each token's role claim must match the role
  it is passed as (`TenantAdmin` for `TENANT_ADMIN_TOKEN`, `TenantUser` for
  `PRINCIPAL_TOKEN` and `ACCOUNTANT_TOKEN`). With `ACCOUNTANT_TOKEN` set, each
  concession is first tried as the Accountant and must be refused with 403
  `APPROVER_REQUIRED`. Without `ACCOUNTANT_TOKEN` those checks, and without
  `PRINCIPAL_TOKEN` the write-off, are skipped loudly (test users: #826);
  `REQUIRE_SECOND_ROLES=1` fails instead.
- **Retries.** Every keyed write is sent twice with the same key, and the
  retry must post nothing.
- **Charge adjustments.** The script probes `FINANCE_CHARGE_ADJUSTMENTS_ENABLED`
  without writing. While it is off, the adjustment and the `price_reduced`
  refund are skipped loudly; `REQUIRE_CHARGE_ADJUSTMENTS=1` fails instead.
- Refund approval (Sprint 7) is not exercised.

- **Tag-gated.** The tenant of `TENANT_ADMIN_TOKEN` must carry `tenantTag`
  `internal-dev` or `internal-dev-rehearsal` in its identity METADATA row
  (read with the operator's AWS credentials); `production`, another tag or no
  tag is refused before any write, and `--confirm <tenant name>` must match.
  `PRINCIPAL_TOKEN` and `ACCOUNTANT_TOKEN` are optional and must name the same
  tenant.
- **Students.** Pass at least three students of `--school` kept for
  rehearsals (`--students a,b,c`; the first two are paid as one family). The
  run leaves its invoices and payments on them, labelled `REH <runId>`.
- **Unique per run.** A new run id (`reh-YYYYMMDD-xxxxxx`) is made each time;
  `--run-id` reuses one, and a run id already used at the school is refused,
  also after cleanup.
  Every keyed write derives its key from the run id and step, so a retried
  request posts once. The run's fee structures are soft-deleted at the end
  unless `--keep-fees` is passed.
- **Reads DynamoDB, writes only through the API.** The books are read with
  `Query` on the token's tenant partition (`--finance-table`, default
  `edforge-finance-basic`), as the reconciliation script does.

```bash
export EDFORGE_API_BASE="<api-base-url>"
export TENANT_ADMIN_TOKEN="<jwt>"
AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
  scripts/smoke-tests/finance-term-rehearsal.ts \
  --school <school-id> --students <id>,<id>,<id> \
  --academic-year <label> --academic-year-id <yearId> \
  --confirm <tenant name> \
  --summary "${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}/term-rehearsal.json" --index-entry
```

Locally the same sequence runs through the real services on DynamoDB Local,
with `assertBooks()` after every step:

```bash
cd server/application
LOCALSTACK_ENDPOINT=http://localhost:8000 npm run test:integration -- finance-term-rehearsal
```

### Recording a run in `docs/deploys/INDEX.md`

The script prints only counts, totals and pass/fail, and refuses to print a
UUID, ARN, email, 12-digit account id, token or URL. `--index-entry` prints a
ready entry for the "Sanitized Timeline":

1. Run with `--index-entry`; keep the full stdout and the `--summary` file in
   the private evidence directory, never in the repository.
2. Paste the printed `### <date> — Finance term rehearsal …` block into
   `docs/deploys/INDEX.md` and fill in the PR numbers.
3. Run `npm run lint:deploy-evidence` before opening the PR.

## Academics Core smoke (`academics-core-smoke.ts`, ACAD-10.B04)

The production gate of the Academics Core epic: a read-only walk of the epic's
routes (S1–S10) on one school, as a TenantAdmin. Every probe is a GET except the
ACAD-10.B03 counter repair, which is sent as a dry run (no `apply`) and writes
nothing. A probe whose arguments are missing is skipped, never guessed.

```bash
EDFORGE_API_BASE="<api-base-url>" EDFORGE_JWT="<TenantAdmin id token>" \
npm run smoke:academics-core -- --school <schoolId> --year <academicYearId> \
  --calendar-month <YYYY-MM> --from <YYYY-MM-DD> --to <YYYY-MM-DD> \
  --environment non-prod --report <path outside the repo>
```

The report lists ticket, route template, status, row count and time only. It is
checked against the `lint:deploy-evidence` patterns (UUIDs, ARNs, account ids,
emails, JWTs, AWS hosts) and URLs before it is written, and the run fails if it
would carry one. Run it on the non-production environment first, then on
production after the approval gate; only a summary goes into
`docs/deploys/INDEX.md`.
