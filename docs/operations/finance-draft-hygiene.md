# Finance draft invoice hygiene

Bulk generation creates invoices as drafts. A school that never issues some of
them builds up a large pile: on the internal-dev tenant, 1,281 of 1,667
invoices were drafts (audit §14.1). This page covers how to measure the pile
and how to clear it safely with `bulk-cancel-drafts`.

## Why drafts matter, and why they are safe to cancel

- A draft has **posted nothing**. It is in no balance, statement, dues list or
  reconciliation figure. Cancelling one changes no money, writes no ledger
  entry, and adds no audit row: there is no money action to audit.
- A draft does cost something:
  - it crowds every invoice list;
  - it holds its billing-period claim (the same fee for the same period cannot
    be billed again while it exists);
  - an agreement draft holds its term lock.
  Cancelling releases the claim and the lock in the same write.
- Cancelling is final. A cancelled draft cannot be reopened. If a school wants
  it back, it generates the invoice again for that period, which the released
  claim now allows.

## 1. Measure (read-only)

```bash
AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
  scripts/operations/finance-draft-invoice-report.ts \
  --table edforge-finance-basic --region ap-south-1 --tenant <tenantId> \
  > "${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}/draft-report-$(date -u +%F).csv"
```

There is one row per school, plus `TOTAL`:
- the invoices, the drafts, and the drafts' share;
- the drafts by age since `createdAt` (0–30, 31–90, 91–180, 181–365, over 365
  days, unknown);
- the oldest draft;
- the agreement drafts;
- the drafts' total amount;
- the drafts per academic year.

The output names schools by id, so keep it in the log dir. Only counts go in
`docs/deploys/INDEX.md`.

## 2. Agree a threshold with the school

Clearing drafts is the school's decision, because a draft may be a bill the
accountant still means to issue. Bring the report and propose:

- drafts older than **90 days** in the current academic year; or
- every draft of a **past academic year**.

Then check the school's own invoice list, filtered to drafts, for what the
threshold would take.

Do not clear a school's drafts during a billing run or on the day fees are due.

## 3. Dry run

`POST /finance/schools/{schoolId}/invoices/bulk-cancel-drafts` needs `billing:edit`
as finance staff at that school. **The dry run is the default**: a body without
`"dryRun": false` writes nothing.

```json
{ "olderThanDays": 90, "academicYear": "2082" }
```

The response is `{ matched, cancelled: 0, dryRun: true, sample }`, where `sample`
is the first 10 invoice numbers. `matched` should equal the report's count for
that school and threshold. If it does not, stop and find out why: a draft
created or issued since the report is the usual reason.

## 4. Cancel

The same body with `"dryRun": false`. Each cancel is conditional on the
invoice still being a draft at that version. A draft issued between the query
and the write is skipped, never cancelled. The response's `cancelled` can
therefore be below `matched`. Run the dry run again to see what remains.

Each cancelled draft records `statusHistory` `{ from: 'draft', to: 'cancelled',
reason: 'bulk_draft_cleanup', changedBy: <operator> }`.

## 5. Verify

- Run the report again. The school's drafts above the threshold are 0.
- Run the reconciliation (`finance-balance-reconciliation.ts --tenant <id>`)
  or read the FIN-9.3 metric. It is unchanged, because drafts were never in it.
- The school's dues list and statements are unchanged.

## Limits

- One school per call, and up to 10,000 drafts per call. Repeat for more.
- `olderThanDays` counts from `createdAt` in UTC days.
- There is no undo (see above). The dry run and the school's review are the guard.
