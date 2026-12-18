# Nightly platform health check (#1522 B)

`edforge-platform-health-<tier>` runs every night at 02:00 Asia/Kathmandu (tenant-template stack,
`server/lib/platform-health/`). It is read-only. It emails the operator topic (`edforge-alerts-operator`)
only when it finds a problem, and once when it cannot run at all. It adds no CloudWatch alarm.

It checks:

- every Lambda event source mapping of an `edforge-` function is `Enabled` (the finance, academics and
  messaging job workers and the event-DLQ processor), and that there is at least one;
- every `edforge-` DynamoDB table is `ACTIVE`, can reach its KMS key and is not archived.

This is the check that would have caught the 2026-10 account suspension on its first night: three triggers
stayed disabled and three tables lost their key, and nothing said so for six weeks.

Between nights, the jobs-DLQ alarm (`edforge-jobs-dlq-<tier>`) already fires when a jobs queue holds a
message for over 30 minutes, which is how a disabled trigger shows up under traffic.

## When the email arrives

| Problem in the email | What to do |
|---|---|
| `event source mapping <fn> <- <queue> is Disabled` | Re-enable it: `aws lambda update-event-source-mapping --uuid <id> --enabled` (find the id with `aws lambda list-event-source-mappings --function-name <fn>`). Then check the queue drains and any job rows left `queued` (`finance-bulk-ops-runbook.md`, "Stuck at queued"). |
| `no event source mappings found` | A stack deploy removed the triggers or the account was reset. Run `cdk diff tenant-template-stack-basic` and `shared-infra-stack`; redeploy through `scripts/deploy.sh`. |
| `table <name> cannot reach its KMS key` / `is INACCESSIBLE_ENCRYPTION_CREDENTIALS` | The key is disabled or its grant was lost. Restore the key first; after 7 days DynamoDB archives the table. |
| `table <name> was archived` | Restore from the archival backup to the same name, then `cdk diff` the owning stack (expect no table change). See "After an AWS account suspension" in `finance-bulk-ops-runbook.md`. |
| `nightly platform check could not run` | Run `scripts/operations/aws-monitor-check.sh` by hand (same checks), then read the function's log for the error. |

Every fix in the production account is an owner step.

## Run it by hand

```bash
aws lambda invoke --function-name edforge-platform-health-basic /dev/stdout
```

The result lists the number of mappings and tables checked and the problems found. The function log has one
`platform-health-check` line per run with counts only.

## Permissions

`lambda:ListEventSourceMappings` and `dynamodb:ListTables` (no resource scoping exists for either),
`dynamodb:DescribeTable` on `table/edforge-*`, and `sns:Publish` on the operator topic. Nothing else: the
role reads no table data.
