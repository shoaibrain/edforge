# Finance post-deploy monitor

Every finance deploy, to internal-dev and then to production, ends with a monitor
window (plan, rule 9). This page lists what to watch, where to find it, and when
to roll back. It complements [finance-hot-path-dashboard.md](finance-hot-path-dashboard.md),
which covers the sequence and bulk-worker latency metrics.

Raw output (metric values with tenant or school dimensions, log lines, request
IDs) stays in `${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}`. Only a sanitised
summary goes into `docs/deploys/INDEX.md`, checked with `npm run lint:deploy-evidence`.

## The window

| When | What |
|---|---|
| T+0 (deploy done) | The internal-dev smoke for the sprint passes. `edforge-service-functions-errors-<tier>` is OK. |
| T+0 to T+60 min | Watch the signals below every 15 minutes. Use a quiet hour, so a cashier's refusals are not lost in noise. |
| Next :00 and :30 | The hourly timers have run once: `FinanceScheduledJobNotRun` is 0 for `overdue-detection` and `unbilled-accounts-check`. |
| Next 02:15 NPT | Only when the reconciliation schedule is on: the daily run reported, `FinanceReconciliationTruncated` = 0, violations as expected. |
| T+24 h | Close the window: write the summary row in `docs/deploys/INDEX.md`. |

## Signals

All are in namespace `EdForge/Finance`. Paste an expression as a **Math expression**
in the CloudWatch console (Metrics → All metrics → Graphed metrics → Add math →
Start with empty expression). The dimensionless series need no `SEARCH`. They
are the companions the emitters publish for alarms.

| Signal | Expression | Healthy |
|---|---|---|
| Finance 5xx responses (FIN-9.10), total | `FinanceServerError`, no dimension, Sum, 300 s | 0 |
| 5xx by status | `SEARCH('{EdForge/Finance,HttpStatus} MetricName="FinanceServerError"', 'Sum', 300)` | no lines |
| Domain refusals, total (FIN-0.10) | `FinanceDomainError`, no dimension, Sum, 300 s | Near the pre-deploy baseline. A new refusal code shows up here first. |
| Refusals by code | `SEARCH('{EdForge/Finance,Code} MetricName="FinanceDomainError"', 'Sum', 300)` | No code that is new in this deploy dominates. |
| Error-rate signal (the FIN-9.10 alarm's math) | `IF(FILL(server, 0) > 0 OR FILL(domain, 0) > 25, 1, 0)` | 0 |
| Scheduled job windows not run (FIN-9.5) | `SEARCH('{EdForge/Finance,Job} MetricName="FinanceScheduledJobNotRun"', 'Sum', 3600)` | 0 for every job except `payment-sweep` (its schedule is disabled, so it reports nothing) |
| Why a window did not run | `SEARCH('{EdForge/Finance,Job,Reason} MetricName="FinanceScheduledJobNotRun"', 'Sum', 3600)` | `failed` and `error` never appear; `lease-held` is a duplicate delivery and is harmless |
| Reconciliation violations, total (FIN-9.3) | `FinanceReconciliationViolations`, no dimension, Sum, 86400 s | 0 after FIN-9.1 and FIN-9.7, or the known baseline |
| Violations by check | `SEARCH('{EdForge/Finance,Check} MetricName="FinanceReconciliationViolations"', 'Sum', 86400)` | Only checks with a recorded disposition are non-zero. |
| Reconciliation truncated | `FinanceReconciliationTruncated`, no dimension, Max, 86400 s | 0 |
| Reconciliation not clean (the FIN-9.4 alarm's math) | `FILL(violations, 0) + FILL(truncated, 0)`, Sum, 86400 s | 0 |

The scheduled reconciliation reads each entity type with its own paged Query,
so a run is **not a point-in-time snapshot**. A payment or cancel that commits
while it reads can show as a one-off violation on that account (for example
LEDGER_VS_BALANCE, if the ledger page was read before the write and the account
page after). Before acting on a violation, re-run the reconciliation for the
tenant (`finance-balance-reconciliation.ts --tenant <id>`, or invoke the
function again). A violation that is gone on the re-run was a read during a
write; one that stays is real. A crashed run (an error, not a violation) fires
`edforge-service-functions-errors-<tier>`, which covers the reconciliation
function too.

Lambda's own metrics for `edforge-finance-<tier>-api`, `-scheduled`, `-worker` and
`-reconciliation` (Errors, Throttles, Duration p95) are on the function's
Monitoring tab. A finance 5xx is a handled response under serverless-express,
so it is **not** a Lambda error. That is why `FinanceServerError` exists.

## Alarms

| Alarm | State today | Fires on |
|---|---|---|
| `edforge-service-functions-errors-<tier>` | live | Any identity, academics or finance function invocation error (finance: api, scheduled, worker, reconciliation), or an API-B 5xx |
| `edforge-jobs-dlq-<tier>` | live | A bulk job reached a jobs DLQ |
| `edforge-finance-error-rate-<tier>` (FIN-9.10) | **not created**: needs `CDK_PARAM_FINANCE_ERROR_RATE_ALARM=true` (1 slot) | Any 5xx, or more than 25 domain refusals, in 5 minutes |
| `edforge-finance-reconciliation-<tier>` (FIN-9.4) | **not created**: needs `CDK_PARAM_FINANCE_RECONCILIATION_ALARM=true` (1 slot) | Daily violations + truncated runs > 0 |

The account holds ten alarms and the budget is full. Each flag-gated alarm has
its own flag and takes one slot, so the owner can turn on one without the
other once a slot is free. Until then, the signals above are checked by hand
in each window.
The spike line (25 per 5 minutes) has no baseline yet. Set it from a week of
`FinanceDomainError` totals before turning the alarm on (`DOMAIN_ERROR_SPIKE_PER_5_MIN`
in `server/lib/tenant-template/finance-alarms.ts`).

## Logs Insights

Log group `/aws/lambda/edforge-finance-<tier>-api` (or `-scheduled`, `-reconciliation`):

```
# 5xx in the window
fields @timestamp, @message
| filter FinanceServerError = 1
| sort @timestamp desc

# refusals by code in the window
filter ispresent(FinanceDomainError)
| stats sum(FinanceDomainError) as n by Code
| sort n desc

# a scheduled window that did not run
filter ispresent(FinanceScheduledJobNotRun) and FinanceScheduledJobNotRun = 1
| fields @timestamp, Job, Reason

# what the reconciliation found (rows carry tenant and account ids: keep the output private)
filter action = "finance.reconciliation.violation"
| stats count(*) by check
```

## Roll back when

- Any `FinanceServerError` that the deploy introduced: the code path is new, or the
  error was not there before. A single 5xx from a known transient (a throttled
  DynamoDB call that then succeeded) is noted, not rolled back.
- A refusal code climbs that this deploy introduced, and the cashier guide
  ([finance-cashier-guide.md](finance-cashier-guide.md)) does not explain it as expected.
- `FinanceScheduledJobNotRun` with `Reason=failed` or `error` twice in a row for one job.
- A new reconciliation violation on a check that was 0 before the deploy.

Rollback is the deploy PR's: redeploy the `main` sha that was current at
rollback time with `scripts/deploy.sh`. Then run the internal-dev smoke again and
reopen this window.
