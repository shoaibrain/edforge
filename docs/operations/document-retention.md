# Student document retention sweep (#1850)

The function `edforge-documents-retention` (analytics-stack) runs every day at
03:00 Nepal time. It does two things to student documents:

- It removes an upload that never finished: a row still `pending` more than
  24 hours after it was added. The list hides pending rows, so nobody can see
  or remove these.
- It removes a document that someone removed (`isActive: false`) once the
  recycle window has passed since it was removed. The window defaults to 30
  days and can't be set lower than that. A row with `legalHold: true` is never
  removed.

## Modes

| Setting | Effect |
|---|---|
| unset (default) | **Report only.** One log line per school with anything due, listing document ids (no names), then a summary line. Nothing is deleted. |
| `CDK_PARAM_DOCUMENT_RETENTION_MODE=delete` | Deletes. Each row is deleted only if its version, its state and its hold are still what the sweep read; a row changed in the meantime is skipped, along with its file. Then the file is deleted. At most 500 deletions per run. |
| `CDK_PARAM_DOCUMENT_RECYCLE_DAYS=<30-3650>` | Keeps removed documents longer. |

Set either value in the operator's `server/.env.<profile>` and deploy
`analytics-stack`. Read a few days of report lines first (CloudWatch Logs,
`/aws/lambda/edforge-documents-retention`, filter `document-retention`).

The bucket is versioned, so a deleted file stays recoverable as an older
version for 90 days (the bucket's noncurrent-version rule). After that it is
gone.

## Isolation

Schools are found from the `tenants/<id>/` prefixes of the documents bucket. A
school with no stored file is skipped, and so are its pending rows, which have
no file anyway. Each school's rows come from a Query on its own partition. A
row from another school, or a file key outside `tenants/<id>/documents/`, stops
that school's run with an error before anything more is deleted there. The
role may delete only `tenants/*/documents/*` objects and only in tenant-id
partitions of the academics table.

## Failures

Errors fail the invocation after every school was tried, and they count in
`edforge-analytics-functions-errors` (term `docret`). There is no separate
alarm.

## Not yet

- No school setting for retention, and no route that sets `legalHold`. Until a
  route sets the flag, an operator sets it directly on the row.
- Removing a whole school's documents on offboarding is done by the
  deprovisioner (#1981).
