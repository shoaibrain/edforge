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
