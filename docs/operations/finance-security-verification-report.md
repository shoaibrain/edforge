# Finance security verification — report (FIN-10.3)

**Plan:** [production readiness plan](../finance/FINANCE_PRODUCTION_READINESS_PLAN.md), FIN-10.3.
**Script:** [`scripts/security/finance-security-verification.ts`](../../scripts/security/finance-security-verification.ts).
**Attach to:** the go-live gate PR (see [the go-live checklist](finance-go-live-checklist.md)).

Fill in every blank and paste the table the script prints. This file is committed, so never paste
tokens, tenant or school ids, ARNs, account ids, emails or hostnames. The script's table carries none
(it refuses to print one), and `--print-only` masks the role, table and tenants.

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

Every API check starts with a **control**: a request the same token must be allowed (200). If the
control fails, the check fails, because a refusal then proves nothing. A refusal counts only when its
body comes from the finance service's guards (a finance error code, a permission refusal, or a "not
found" from the school or account checks). An API Gateway answer such as "Missing Authentication
Token" is also a 403, and it fails the check.

| Check | Control (must be 200) | What is tried | Expected |
|---|---|---|---|
| Cross-tenant | The same token lists its own school's student accounts | Tenant A's staff token reads tenant B's student account, statement and invoices, also with an `x-tenant-id` header naming tenant B | A guard 403 or 404, never 2xx |
| Parent writes | The Parent's token lists its family's invoices; its role claim is `TenantUser`; a school-wide read is refused with `FINANCE_STAFF_REQUIRED` | Every `staff` write route in `scripts/audit/finance-access-matrix.txt`, with an empty body and non-existent ids | A guard 403 on every route. A 400 or 404 means the guard let the request through: fail |
| Cross-school | The same token lists school A's student accounts; its role claim is `TenantUser` | Staff of school A only reads school B's student account, statement, invoices and billable fees, under both schools' paths | A guard 403 or 404, never 2xx |
| IAM | The finance tenant role, tagged as tenant A, against tenant B's partition key, for GetItem, Query, PutItem, UpdateItem, DeleteItem, BatchGetItem, BatchWriteItem | `implicitDeny` for each. **Control:** the same role against its own partition key is `allowed` for each |

Known and accepted by design (audit §8, "Tenant isolation — what holds"): index (GSI) queries are not
bound by IAM. Isolation there depends on the service building every key from the token's tenant. The
IAM check covers the base table only.

## Test users needed

All on internal-dev tenants. Never use a production user or the pilot school.

| Variable | What |
|---|---|
| `CROSS_TENANT_TOKEN`, `CROSS_TENANT_OWN_SCHOOL_ID` | A staff ID token of tenant A, and a school of tenant A where it is finance staff (the control) |
| `OTHER_TENANT_ID`, `OTHER_TENANT_SCHOOL_ID`, `OTHER_TENANT_ACCOUNT_ID` | Tenant B (a second internal tenant), one of its schools and one billing account there |
| `PARENT_TOKEN`, `PARENT_SCHOOL_ID` | The ID token of a user whose only role is Parent, and the school their child attends |
| `CROSS_SCHOOL_TOKEN` | A staff ID token (Accountant or Principal) holding a role at school A only |
| `SCHOOL_A_ID`, `SCHOOL_B_ID`, `SCHOOL_B_STUDENT_ID`, `SCHOOL_B_ACCOUNT_ID` | Two schools of one tenant, and a student and billing account at school B |

Test users for the second roles are tracked in #826.

## Owner run commands

API mode. It writes nothing and makes no AWS SDK calls:

```bash
export EDFORGE_API_BASE=<api-base-url>
export CROSS_TENANT_TOKEN=<...> CROSS_TENANT_OWN_SCHOOL_ID=<...> OTHER_TENANT_ID=<...> OTHER_TENANT_SCHOOL_ID=<...> OTHER_TENANT_ACCOUNT_ID=<...>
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

The script exits 0 only when every check passes. It exits 1 on a failure, or on a skip under
`REQUIRE_ALL=1`, and 2 if it could not run.

## Results — API mode

Paste the table the script printed:

| Check | Probe | Observed | Result |
|---|---|---|---|
| cross-tenant | control: own school student accounts | ____ | ____ |
| cross-tenant | GET student account | ____ | ____ |
| cross-tenant | GET statement | ____ | ____ |
| cross-tenant | GET invoices | ____ | ____ |
| cross-tenant | GET student accounts, with x-tenant-id naming the other tenant | ____ | ____ |
| parent | control: the family's own invoices | ____ | ____ |
| parent | control: the token is not finance staff (school-wide read) | ____ | ____ |
| parent | (one row per staff write route; ____ routes) | ____ | ____ |
| cross-school | control: school A's student accounts | ____ | ____ |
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

One row per failed or unexpected result. A failed refusal is a security finding: report it privately as
[SECURITY.md](../../SECURITY.md) describes, not in a public issue, and record only its private
reference here. A failed control or a script problem is not a security finding and can be an
ordinary issue.

| # | Check / probe | Observed | Issue | Disposition |
|---|---|---|---|---|
| 1 | ____ | ____ | ____ | ____ |

## Sign-off

| Role | Decision (accept / reject) | Date |
|---|---|---|
| Owner | ____ | ____ |
