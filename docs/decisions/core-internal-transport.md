# Replacing `/internal/*` — service-to-service transport (CORE-3.B05)

**Status:** PROPOSED. Needs the Finance owner's sign-off before 3.B06–3.B08 merge (plan S3).
**Findings:** SEC-15 (derivable shared key; TenantAdmin-context finance webhooks), XM-06 (tenant from a header or body), GP-03 class (fire-and-forget calls that are lost on failure).

## Today
Five routes, all on API-B behind the tenant authorizer plus `x-internal-api-key`:

| Route | Owner | Caller | What it carries |
|---|---|---|---|
| `GET /internal/schools/:schoolId/academic-years` | identity | finance `getAcademicYears` (billing AY resolution) | tenant from `x-tenant-id` header |
| `GET /internal/schools/:schoolId/years/:yearId/enrollment-types` | academics | finance `getEnrollmentTypesForYear` | tenant from header |
| `GET /internal/…/students/:studentId/enrollment-type` | academics | finance `getStudentEnrollmentType` | tenant from header |
| `POST /internal/webhooks/enrollment-completed` | finance | academics enrollment (×2: create, import) | tenant from body; runs as TenantAdmin |
| `POST /internal/webhooks/student-withdrawn` | finance | academics withdraw | tenant from the JWT since 1.B12 |

The calls exist because the operator's own permissions do not cover the read or write the other service needs: an Accountant generating invoices has no `scheduling:view` for academic years; a Principal enrolling a student has no `billing:*` to open the account. The webhooks are fire-and-forget: a failed call is logged and the billing is lost.

## Options considered
| | A. IAM-authorised API-B route (SigV4) | B. Direct Lambda invoke | C. Direct read grant (reads) + JWT-authenticated route with durable delivery (writes) |
|---|---|---|---|
| Latency | API GW hop, as today | lowest (no API GW) | reads: one DynamoDB call, faster than today; writes: as today, but off the request path |
| IAM | new IAM authoriser on API-B; callers sign with their function role; **the tenant is not in the signature**, so it still needs a claim | `lambda:InvokeFunction` per pair; the payload carries the tenant, trusted on IAM alone | reads: `dynamodb:GetItem`/`Query` on the other table for the caller's function role (the academics → identity METADATA pattern already in production); writes: none new |
| Tenant | needs a separate signed claim | trusted from payload | reads: the verified request tenant (JWT) or the signed job context; writes: the forwarded, Cognito-verified JWT |
| Local testability | needs SigV4 in tests | needs a synthetic API GW event or a second handler entry | reads: plain DynamoDB Local; writes: the existing Nest controller tests |
| Finance impact | rewrite the three finance HTTP calls and both webhook receivers | new invoke handler in finance; Nest HTTP adapter cannot serve it directly | reads: a small reader per table, swapped in behind a flag; writes: the existing webhook handlers, now JWT-authenticated |
| Removes the shared key | yes | yes | yes |

## Recommendation: C
1. **Reads (3.B07, 3.B08).** Finance reads the identity academic-year rows and the academics enrollment rows itself, through read-only `dynamodb:Query`/`GetItem` grants on the finance function role, keyed by the verified tenant. Each grant ships with a CDK assertion (CLAUDE.md cross-service rule). A runtime flag (`internalReadsDirect`, finance: `off` = today's HTTP call, `on` = direct read) is the rollback lever while both paths exist.
2. **Writes (3.B06, 3.B10).** The webhooks stay HTTP for now but are authenticated by the operator's forwarded, Cognito-verified JWT — the tenant comes from that signed claim, never a header or body (3.B10) — and are made durable: academics enqueues the call on its existing jobs queue (SQS with redrive and the jobs DLQ alarm) instead of firing it inline, and the worker delivers it. Finance's handler is already idempotent per `enrollmentId`, so a redelivery cannot double-bill. Retries are bounded by the JWT's life (1 h); a call still failing then lands in the DLQ and is replayed by an operator.
3. **Later (S5).** 5.B00 (outbox) and 5.B01 (signed job context) remove the JWT bound from (2): the outbox row carries a signed job context instead of the operator's token, and the webhook becomes an event consumer.
4. **4.B14** removes the `/internal/*` routes from API-B once no caller uses them.
   Done for the three reads (finance reads those tables directly since 3.B07/3.B08,
   unconditionally since 4.B99). The two finance webhooks stay on API-B, JWT-authenticated
   and queued, until 5.B00/5.B01 turn them into event consumers.

Why not A: SigV4 proves *which function* called, not *which tenant*, so it still needs a claim, and it adds an authoriser type to API-B. Why not B: it couples deployments function-to-function and cannot reuse the Nest controllers or their tests.

## Sign-off
Finance owner: ____________ Date: ________
Platform owner: ____________ Date: ________
