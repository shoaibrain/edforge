# ADR: Ledger and audit immutability (FIN-4.10)

- **Status:** Proposed, awaiting owner sign-off.
- **Decision it implements:** D-12 (Audit retention and immutability), finding S-04.
- **Scope:** `LEDGER#…` rows and ledger audit rows (`AUDIT#FIN#…`, FIN-4.1) in the finance table.
- **Implementation:** a follow-up issue, not this change.

## Context

Since FIN-4.1–4.6, every money-changing operation writes an audit row in the same
TransactWrite as the change. Audit puts are conditional on a fresh key
(`attribute_not_exists(entityKey)`), so the service never overwrites one.

Nothing stops a later write from changing or removing these rows:

- The finance functions reach DynamoDB through the tenant ABAC role. That role
  grants `PutItem`, `UpdateItem`, `DeleteItem` and `BatchWriteItem` on the
  finance table, scoped by `dynamodb:LeadingKeys` to the tenant's partition
  (`server/lib/tenant-template/ecs-dynamodb.ts`).
- IAM can scope by partition key but **not by sort-key prefix**. A policy cannot
  say "no `UpdateItem` on `LEDGER#*` or `AUDIT#FIN#*`" for a table that also
  holds invoices and payments, which must stay updatable.
- IAM also cannot require a `ConditionExpression`, so an unconditional `PutItem`
  overwrites a row as well.
- So a code defect, or a misuse of the role, can rewrite ledger or audit history
  and leave no trace.
- Point-in-time recovery (35 days) restores a table. It is not an evidence trail
  and does not reach the 7 years D-12 asks for.

## Options

### A. A separate audit table with no update or delete grant

Audit rows move to `edforge-finance-audit-<tier>`. The roles get `PutItem`,
`GetItem` and `Query` on it, with no `UpdateItem`, `DeleteItem` or
`BatchWriteItem`. TransactWriteItems spans tables, so the audit Put stays in the
same transaction as the change.

- **For:** update and delete of an audit row are denied at IAM.
- **Against:**
  - An unconditional `PutItem` can still overwrite a row; IAM cannot require the
    condition.
  - It does not protect `LEDGER#` rows. They stay in the main table, next to
    rows that must stay updatable. Moving the ledger as well would rewrite every
    money path and reader (statements, books checks, reconciliation).
  - It needs a second table:
    - its own PITR, alarms and IAM;
    - the FIN-4.1–4.7 writers and the FIN-4.7 reader repointed;
    - 7-year retention as a table-retention policy rather than a storage tier.

### B. DynamoDB Streams → S3 with Object Lock (compliance mode)

1. Enable a stream on the finance table (`NEW_AND_OLD_IMAGES`).
2. A Lambda with an event filter for `LEDGER#` and `AUDIT#FIN#` sort keys writes
   every insert, modify and remove as an object to a bucket with S3 Object Lock in
   **compliance** mode, with a 7-year default retention.
3. A partial-batch failure goes to an on-failure destination (SQS) and is retried
   from there.

- **For:**
  - It covers ledger **and** audit rows, with no change to any write path, reader
    or key design.
  - Any later modification or removal of a protected row is itself captured,
    with the old image, in storage nobody can alter or delete before 7 years,
    including the account root.
  - It gives D-12's 7-year retention directly, and old objects can move to a
    colder storage class.
- **Against:**
  - It makes tampering **evident**, not impossible: the DynamoDB row can still be
    changed, but the change cannot be hidden.
  - Compliance-mode retention cannot be shortened once set.
  - The bucket must be created with Object Lock enabled.
  - A wrong retention period, or personal data written there by mistake, cannot
    be removed until it expires. That is why the filter is limited to ledger and
    audit rows, which hold ids and amounts, not names or contact details
    (FIN-4.1).
  - It adds a stream, a function, a queue and a bucket.

### C. Both

Option A's IAM denial plus option B's evidence. It has the cost of both and still
does not protect `LEDGER#` rows at IAM.

## Decision (proposed)

**Option B.** The requirement is a financial record that cannot be silently
rewritten and is kept for 7 years. B is the only option that covers the ledger
itself without redesigning it, and it costs no change to the transactional write
path that FIN-4.1–4.6 just made atomic.

Option A's added protection is narrow:
- it does not cover the ledger;
- an unconditional put can still overwrite a row;
- it has the highest migration cost.

Option A can be added later if an auditor asks for prevention rather than evidence.

## Consequences

- **Infrastructure** in `tenant-template-stack-basic`:
  - a stream on the finance table;
  - an `edforge-finance-ledger-archive-<account>-<region>` bucket with Object
    Lock (compliance, 7 years, versioning on, public access blocked, KMS);
  - the archiver Lambda, with an event-source filter on the two key prefixes;
  - an SQS on-failure destination.
- **Tenant isolation:** object keys are prefixed `tenant=<id>/`, as the reports
  bucket does, so a tenant's archive can be exported or reviewed alone.
- **Verification:** a scheduled reconciliation compares a sample of `LEDGER#` and
  `AUDIT#FIN#` rows with their archived images and reports any row whose latest
  image differs from its first. It can live beside the finance balance
  reconciliation (`scripts/operations/finance-balance-reconciliation.ts`).
- **Alerting:** a failed archive batch must page someone. The CloudWatch alarm
  budget (10) is full, so the archiver ships the metric and a dashboard signal,
  and **the alarm needs an owner budget decision**.
- **Cost:** stream reads and Lambda invocations scale with finance writes. Ledger
  and audit rows are about 1 KB, so archive storage is small next to the existing
  PDF buckets.
- **Not changed:** FIN-4.1–4.7 (writers, keys, the audit query) stay as they are.
  The conditional audit Put remains the first line of defence against overwrite
  by the service itself.

## Owner sign-off needed

1. Option B, as above, or A or C.
2. A 7-year compliance-mode retention, which cannot be shortened later. Confirm
   the local legal minimum for financial records first (D-12).
3. The archive-failure alarm, against the full alarm budget.

## Follow-up

Implementation: #800 (blocked on the sign-off above).
