# ADR: Ledger and audit immutability (FIN-4.10)

- **Status:** Proposed (owner sign-off pending). Revised after the Sprint 4 review: the capture stream, the bucket encryption and free-text personal data.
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

### B. Change capture → S3 with Object Lock (compliance mode)

1. Capture every change to the finance table with old and new images, through
   **Kinesis Data Streams for DynamoDB**, with stream retention set well beyond
   the longest plausible outage (up to 365 days).
2. A Lambda with an event filter for `LEDGER#` and `AUDIT#FIN#` sort keys writes
   every insert, modify and remove as an object to a bucket with S3 Object Lock in
   **compliance** mode, with a 7-year default retention.
3. A failed batch is retried from the stream itself, which still holds the
   records. The on-failure destination (SQS) is for alerting and for finding
   the batch: for a stream event source it receives **metadata only** (shard,
   sequence-number range, error), not the changed rows.

Why not plain DynamoDB Streams: a DynamoDB stream keeps records for **24 hours**.
An archiver that is down or failing for longer loses those changes for good,
because the on-failure destination holds only the pointers to records the
stream has already expired. DynamoDB Streams is acceptable only if a failed
batch pages someone **within 24 hours** and the runbook replays it before the
records expire. With the alarm budget full (see Consequences), that guarantee
is not available today, so the proposal is Kinesis Data Streams.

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
  - A wrong retention period, or personal data in an archived row, cannot be
    removed until it expires. The filter is limited to ledger and audit rows,
    but those rows are not free of personal data (see "Free-text personal data"
    below).
  - It adds a stream, a function, a queue and a bucket. A Kinesis data stream
    is billed per shard-hour (or on demand) plus extended retention, unlike a
    DynamoDB stream, whose reads by Lambda are free.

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
  - a Kinesis data stream as the finance table's change-capture destination,
    with extended retention;
  - an `edforge-finance-ledger-archive-<account>-<region>` bucket with Object
    Lock (compliance, 7 years, versioning on, public access blocked);
  - the archiver Lambda, with an event-source filter on the two key prefixes;
  - an SQS on-failure destination (metadata only; alerting and replay pointers).
- **Encryption:** **SSE-S3** for the archive bucket. A customer-managed KMS key
  would put the archive's readability in the hands of whoever can disable the
  key, schedule its deletion or change its key policy: compliance mode stops
  anyone deleting the objects, but not anyone making them unreadable. A
  customer-managed key is acceptable only if an SCP denies
  `kms:ScheduleKeyDeletion`, `kms:DisableKey` and `kms:PutKeyPolicy` on that key
  for every principal, the account root included. SSE-S3 needs neither.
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
- **Free-text personal data:** ledger and audit rows carry ids, amounts and
  dates, but also free text an operator types: the `reason` on voids, refunds,
  write-offs and refund-request steps, the opening-balance `note`, and the ledger
  entry `description`. They also carry the acting user's id. An operator can type
  a parent's name, phone number or situation into a reason. Under compliance
  mode that text cannot be erased for 7 years, including in response to an
  erasure request. Proposed policy:
  1. The free-text fields are part of the financial record and are kept for the
     same 7 years. Their basis is the legal obligation to keep financial records,
     not consent, so an erasure request does not reach them while that
     obligation runs; the privacy notice says so.
  2. The archive stores them verbatim. Redacting or hashing them would weaken
     the evidence the archive exists to keep.
  3. The forms that collect them say "This reason is kept with the financial
     record for 7 years. Do not enter contact details or personal circumstances."
  4. No new free-text field joins a ledger or audit row without the same review.
- **Not changed:** FIN-4.1–4.7 (writers, keys, the audit query) stay as they are.
  The conditional audit Put remains the first line of defence against overwrite
  by the service itself.

## Owner sign-off needed

1. Option B, as above, or A or C.
2. A 7-year compliance-mode retention, which cannot be shortened later. Confirm
   the local legal minimum for financial records first (D-12).
3. Kinesis Data Streams for DynamoDB as the capture stream (and its retention
   period), or DynamoDB Streams with an alarm that pages within 24 hours.
4. SSE-S3 for the archive bucket, or a customer-managed KMS key protected by an
   SCP as above.
5. The free-text personal data policy above, including the form wording and the
   privacy-notice line.
6. The archive-failure alarm, against the full alarm budget.

## Follow-up

Implementation: #800 (blocked on the sign-off above).
