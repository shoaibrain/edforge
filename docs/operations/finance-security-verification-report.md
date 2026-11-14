# Finance security verification — report (FIN-10.3)

**Plan:** [production readiness plan](../finance/FINANCE_PRODUCTION_READINESS_PLAN.md), FIN-10.3.
**Script:** [`scripts/security/finance-security-verification.ts`](../../scripts/security/finance-security-verification.ts).
**Attach to:** the go-live gate PR (see [the go-live checklist](finance-go-live-checklist.md)).

Fill in every blank. Paste the tables the script prints. Do not paste tokens, tenant or school ids,
ARNs, account ids, emails or hostnames: the script prints none, and this file is committed.

| Field | Value |
|---|---|
| Date (school's calendar day) | ____ |
| Run by (role, not a name or email) | ____ |
| Backend commit deployed when the run was made | ____ |
| Finance stack deploy record (`docs/deploys/INDEX.md` entry date) | ____ |
| Overall result, API mode | PASS / FAIL |
| Overall result, IAM mode | PASS / FAIL |
| Skipped checks (must be none for sign-off) | ____ |

## What must be refused

S-01 is verified separately by the owner and is not part of this report.

| Check | What is tried | Expected |
|---|---|---|
| Cross-tenant | A staff token of tenant A reads tenant B's student account, statement and invoices, also with an `x-tenant-id` header naming tenant B | 403 or 404, never 2xx |
| Parent writes | A Parent token calls every `staff` write route in `scripts/audit/finance-access-matrix.txt`, with an empty body and non-existent ids | 403 on every route. A 400 or 404 means the guard let the request through: fail |
| Cross-school | A staff token of school A only (not a TenantAdmin) reads school B's student account, statement, invoices and billable fees, under both schools' paths | 403 or 404, never 2xx |
| IAM | The finance tenant role, tagged as tenant A, against tenant B's partition key, for GetItem, Query, PutItem, UpdateItem, DeleteItem, BatchGetItem, BatchWriteItem | `implicitDeny` for each. **Control:** the same role against its own partition key is `allowed` for each |

Known and accepted by design (audit §8, "Tenant isolation — what holds"): index (GSI) queries are not
bound by IAM. Isolation there depends on the service building every key from the token's tenant. The
IAM check covers the base table only.

## Test users needed

All on internal-dev tenants. Never use a production user or the pilot school.

| Variable | What |
|---|---|
| `CROSS_TENANT_TOKEN` | A staff ID token of tenant A |
| `OTHER_TENANT_ID`, `OTHER_TENANT_SCHOOL_ID`, `OTHER_TENANT_ACCOUNT_ID` | Tenant B (a second internal tenant), one of its schools and one billing account there |
| `PARENT_TOKEN`, `PARENT_SCHOOL_ID` | A Parent's ID token and the school their child attends |
| `CROSS_SCHOOL_TOKEN` | A staff ID token (Accountant or Principal) holding a role at school A only |
| `SCHOOL_A_ID`, `SCHOOL_B_ID`, `SCHOOL_B_STUDENT_ID`, `SCHOOL_B_ACCOUNT_ID` | Two schools of one tenant, and a student and billing account at school B |

Test users for the second roles are tracked in #826.

## Owner run commands

API mode. It writes nothing and makes no AWS SDK calls:

```bash
export EDFORGE_API_BASE=<api-base-url>
export CROSS_TENANT_TOKEN=<...> OTHER_TENANT_ID=<...> OTHER_TENANT_SCHOOL_ID=<...> OTHER_TENANT_ACCOUNT_ID=<...>
export PARENT_TOKEN=<...> PARENT_SCHOOL_ID=<...>
export CROSS_SCHOOL_TOKEN=<...> SCHOOL_A_ID=<...> SCHOOL_B_ID=<...> SCHOOL_B_STUDENT_ID=<...> SCHOOL_B_ACCOUNT_ID=<...>
REQUIRE_ALL=1 npx ts-node --compiler-options '{"module":"commonjs"}' \
  scripts/security/finance-security-verification.ts --mode api
```

IAM mode. It runs read-only `aws iam simulate-principal-policy` calls and needs IAM read credentials.
Find the role in the finance function's `IAM_ROLE_ARN` environment variable, and the table ARN from
`aws dynamodb describe-table --table-name edforge-finance-basic --query Table.TableArn`.

```bash
# Look first: prints the two commands, runs nothing.
npx ts-node --compiler-options '{"module":"commonjs"}' scripts/security/finance-security-verification.ts \
  --mode iam --print-only --role-arn <finance tenant role arn> --table-arn <finance table arn> \
  --own-tenant <tenant A id> --other-tenant <tenant B id>
# Then run it:
AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' scripts/security/finance-security-verification.ts \
  --mode iam --role-arn <finance tenant role arn> --table-arn <finance table arn> \
  --own-tenant <tenant A id> --other-tenant <tenant B id>
```

The script exits 0 only when every check passes; 1 means a failure, or a skip under `REQUIRE_ALL=1`.

## Results — API mode

Paste the table the script printed:

| Check | Probe | Observed | Result |
|---|---|---|---|
| cross-tenant | GET student account | ____ | ____ |
| cross-tenant | GET statement | ____ | ____ |
| cross-tenant | GET invoices | ____ | ____ |
| cross-tenant | GET student accounts, with x-tenant-id naming the other tenant | ____ | ____ |
| parent | (one row per staff write route; ____ routes) | ____ | ____ |
| cross-school | GET school B's account under school B | ____ | ____ |
| cross-school | GET school B's statement under school B | ____ | ____ |
| cross-school | GET school B's invoices for the student | ____ | ____ |
| cross-school | GET school B's account under school A | ____ | ____ |
| cross-school | GET school B's statement under school A | ____ | ____ |
| cross-school | GET school B's student's billable fees under school A | ____ | ____ |

## Results — IAM mode

| Action | Another tenant's partition (expect `implicitDeny`) | Own partition, control (expect `allowed`) |
|---|---|---|
| dynamodb:GetItem | ____ | ____ |
| dynamodb:Query | ____ | ____ |
| dynamodb:PutItem | ____ | ____ |
| dynamodb:UpdateItem | ____ | ____ |
| dynamodb:DeleteItem | ____ | ____ |
| dynamodb:BatchGetItem | ____ | ____ |
| dynamodb:BatchWriteItem | ____ | ____ |

## Findings

One row per failed or unexpected result. File an issue for each finding; security findings go through
[SECURITY.md](../../SECURITY.md) and stay out of the issue text.

| # | Check / probe | Observed | Issue | Disposition |
|---|---|---|---|---|
| 1 | ____ | ____ | ____ | ____ |

## Sign-off

| Role | Decision (accept / reject) | Date |
|---|---|---|
| Owner | ____ | ____ |
