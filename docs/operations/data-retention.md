# Data retention: what EdForge keeps, for how long, and how it is deleted

Status: proposal from the platform audit (#1868), 2026-12-17. The "Current" column
is read from the code at the time of writing. The "Target" column is the default
the agents chose, with the reason. Shoaib reviews the wording before any of it
goes into a school-facing note.

The school is the controller of its data, and EdForge is the processor. Every
period below can be shortened for a school on request. None can be extended
past what the school agreed to.

## Records in the service tables (identity, academics, finance)

| Record | Current | Target | Why |
|---|---|---|---|
| Students, staff, guardians, classes, marks, attendance (live) | Kept while the school is a customer | Same | The school runs on them |
| Rows deleted in the app (`isActive: false`) | Kept forever (single-table soft delete) | Removed 90 days after deletion | 90 days covers an undo by support; after that a deleted row is only a liability |
| Withdrawn, graduated or transferred students: academic record (name, class history, marks, certificates issued) | Kept forever | Kept while the school is a customer | Schools re-issue transfer and character certificates and result copies years later |
| Withdrawn students: guardian contact details and uploaded documents | Kept forever | Removed 3 years after the exit date | Contact details aren't needed after the student has left. Documents follow the document sweep (#1850) |
| Finance books (invoices, payments, ledger, finance audit rows) | Kept | Kept 7 years after the financial year closes (D-12) | Record-keeping duty for financial records |
| Other audit rows (identity, academics) | Kept | Kept 2 years | Enough to answer "who changed this" questions; matches the table TTL comment |
| Sessions, login history | TTL: session expiry; login history 180 days | Same | Already bounded |
| Idempotency keys, job rows, locks | TTL (hours to days) | Same | Already bounded |
| Messaging: system messages (`SYS_MSG#`), in-app inbox rows (`SYS_INBOX#`), delivery markers (`MSG_DELIVERY#`) (#1798) | TTL 400 days from writing | Same | A school year plus a term covers "what did we tell this family"; nudges and bus alerts are written daily and must not pile up |
| Messaging: staff conversations (`CONV#`, `CONV_MSG#`, `MY_CONV#`, `CONV_CLIENT#`, `CONV_DIRECT#`) (#1798) | TTL 400 days from the last write to each row | Same | A conversation older than the school year plus a term is out of the inbox (idle 90 days is already hidden); rows are written on every message, so a live thread keeps itself |

## Files (S3)

| Files | Current | Target |
|---|---|---|
| Student documents (uploads) | Kept; old versions removed after 90 days; report-only sweep (#1850) | Per the #1850 rules once the sweep leaves report-only mode |
| Generated PDFs, tagged as jobs | Removed after 7 days | Same |
| Generated PDFs, untagged | Kept forever | Tag them, or remove them after 30 days |
| Report CSVs (IEMIS), staging | Moved to infrequent access after 30 days; never removed | Kept while the school is a customer. Removed on offboarding (#2166) |
| Report CSVs, archive | Glacier after 180 days; never removed | Same as staging |
| Analytics CSV exports | Removed after 1 day | Same |
| Access logs of the PDF and document buckets | Removed after 90 days | Same |

## Analytics tables

| Data | Current |
|---|---|
| Raw event landing rows | 90 days (TTL) |
| Daily aggregates | 90 days |
| Weekly and monthly aggregates | about 13 months |
| User session history | 13 months |

## Logs

| Logs | Current | Target |
|---|---|---|
| Identity and academics service logs | 1 month | Same |
| Finance service logs | 7 years (D-12) | Same, unless Shoaib changes D-12 |
| Tenant API access logs | 1 week, no caller IP or user | Same |
| Sign-up API access logs | 1 month, with caller IP (abuse control) | Same |
| Log groups that CDK creates for its helper functions | No expiry set | Find with `inspect logs`, then set 1 month |

## Backups

DynamoDB point-in-time recovery: 35 days, on every table. This is the only
backup. Restore drill: #1972.

## When a school leaves

Offboarding (#1981, `tenant-offboarding.md`) exports the school's data first,
then waits out a retention window (default 30 days, 1 to 365). After that the
deprovisioner deletes:

- the school's users and group;
- its partition in the three service tables;
- its analytics rows;
- its files in the PDF, PDF-asset, document and report buckets;
- its alert topic.

Production schools need an explicit confirmation.

## Work that follows from the targets

1. A sweep for deleted rows older than 90 days and for withdrawn students' contact
   details older than 3 years. It runs report-only first, like #1850, then deletes
   once the report has been checked on the test school.
2. Tag or expire untagged generated PDFs.
3. A path to export or erase one student's or guardian's data on request
   (operator script plus runbook).
