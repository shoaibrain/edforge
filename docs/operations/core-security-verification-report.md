# Platform Core security verification — report (CORE-13.G03)

The [finance report](finance-security-verification-report.md) (FIN-10.3), extended to the identity
and academics routes. Committed, so it carries no tokens, tenant or school ids, ARNs, account ids,
emails or hostnames.

| Field | Value |
|---|---|
| Date | 2026-11-20 |
| Run by | deploy agent, for the owner |
| Backend commit deployed | `65e989ab` (Platform Core S13 through 13.B11) |
| Overall result, IAM mode | PASS (identity and academics) |
| Overall result, route coverage | PASS |
| Overall result, role-table smoke | PASS on `89635bb0`, accepted by the owner as the final run (see below) |
| Skipped checks | none for sign-off; the re-run on the final commit was waived by the owner |

## 1. Tenant isolation in IAM

`scripts/security/finance-security-verification.ts --mode iam`, run with each service's tenant role
and that service's table. "Another tenant" is a random id that belongs to no tenant. The run uses
read-only `iam simulate-principal-policy` calls.

| Role / table | Another tenant's partition: GetItem, Query, PutItem, UpdateItem, DeleteItem, BatchGetItem, BatchWriteItem | Own partition (control), same actions |
|---|---|---|
| identity | `implicitDeny` ×7 | `allowed` ×7 |
| academics | `implicitDeny` ×7 | `allowed` ×7 |

As in the finance report, index (GSI) queries are not bound by IAM. Isolation there depends on the
service building every key from the token's tenant. The role-table smoke covers it at the API.

## 2. Route coverage

- `npm run lint:authz`: 417 routes. 349 have an authorization guard, 2 are internal, 64 are
  authn-only and 2 are public. Every authn-only and public route is allowlisted (66 entries).
  The finance access matrix covers all 81 finance routes.
- `npm run lint:routes`: the Nest controllers, the API spec and the function map agree. A route that
  is not in the deployed spec cannot be reached.

## 3. Role-table smoke (`npm run core:smoke`)

The smoke signs in as each test persona on an internal tenant: TenantAdmin, Principal,
VicePrincipal, Teacher, Accountant, Parent, Teacher who is also a Parent, Student, a user with no
role, and a terminated staff member. Each persona calls the identity and academics routes, and each
answer is compared with the expected role table: 200, a guard 403 or 404, never a 5xx. Two schools
are used for cross-school checks.

- **Last full run:** after the 13.B09 deploy (`89635bb0`), 2026-11-19. Every compared answer matched
  except one known harness difference (CORE-DEPLOY-1: a Teacher's family-members read is refused,
  and the harness expectation lags it). This was also the result after every Core sprint deploy
  from S1 onward.
- **Since then:** 13.B10 + 13.B11 changed only the cursor handling and docs. Checked on
  `65e989ab` with the admin token: a sealed cursor returns the next page (200), and a raw cursor
  is refused with 400 `INVALID_CURSOR`.
- **Re-run on the final commit:** waived by the owner on 2026-11-20, and the run on `89635bb0` is
  accepted as the evidence. Running the persona smoke on a schedule, with the persona passwords in a
  secret store, is tracked in the DevOps epic (#1482).

## 4. Session revocation

Verified before 10.B99 made it permanent: one session revoked gets 401 in identity, academics and
finance, while the user's other session still gets 200, with no 5xx.

## 5. Optimistic concurrency (`versionCheck`, 13.B02)

On 2026-11-20, with `versionCheck` on in all three services, the same edit was sent once and then
six times in parallel, for a USER, a STAFF and a STUDENT row:

- a single edit: 200;
- parallel edits: 200s plus 409 `VERSION_CONFLICT`, never a 5xx.

The ROLE path is covered by the unit and integration specs only.
