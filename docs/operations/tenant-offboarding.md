# School offboarding and data export (#1981)

A school that leaves EdForge gets everything it holds as files, then a window
in which nothing is deleted, then deletion, then a deletion receipt. Every step
runs from `scripts/tenant/offboarding.ts` with an operator profile; there is no
tenant-facing route yet. The steps never skip each other: the deprovisioner
itself refuses a school whose export or retention window is not done.

**Never run any of this against a pilot school without the owner's written
go-ahead.** Starting offboarding on a production school needs
`--confirm-production` and the school's exact name (`--confirm-name`).

## The steps

| Step | Command | What changes |
|---|---|---|
| 1. Look | `offboarding.ts status --tenant <id>` | Nothing. Shows the record, if any. |
| 2. Start | `offboarding.ts start --tenant <id> [--retention-days 30] [--by <name>] [--reason <text>] [--confirm-production --confirm-name "<school name>"] --execute` | The school is read-only at once (every write refused with `PLAN_READ_ONLY`, fee payments included; reads and sign-in stay open). After 70 seconds (the services cache the plan check for 60) the export runs and the retention window starts. |
| 3. Hand over | `offboarding.ts link --tenant <id> [--hours 72]` | Nothing. Prints a download link and the archive's SHA-256 for the school. |
| 4. Wait | | The window (default 30 days, 1–365) runs from the latest export. `export --execute` makes a fresh archive and restarts the window. |
| 5. Delete | `offboarding.ts export --tenant <id> --execute`, then `offboarding.ts delete --tenant <id>` after the new window passes (the fresh export restarts the window, so deletion moves out by one more full window) | Nothing by itself: checks the window and prints the `offboard.ts` command. Delete the registration in AdminWeb first, then run that command. |
| 6. Receipt | `offboarding.ts receipt --tenant <id>` | Nothing. Prints the deletion receipt (also emailed to the operator topic when deletion finishes); send it to the school. |

`cancel --execute` at steps 2–4 makes the school writable again and removes
its offboarding archives. A cancelled school can be started again later.

### Step 2a. Switch the public inquiry link off

Do this when step 2 starts. The public inquiry form (`/public-inquiries/<token>`)
takes no sign-in, so the read-only plan check at step 2 does not stop it, and
the function cannot read the offboarding record. Until the school is
deprovisioned the form would keep accepting inquiries into a school that is
leaving. Deprovisioning does not delete the link's token row (it lives outside
the tenant partition); the form still refuses it, because the school's
identity records are gone.

1. In the `/edforge/core-flags/academics` SSM parameter, add the key
   `acadInquiryPublicLink@tenant:<tenantId>` with the value `off`. Follow the
   per-tenant override procedure in
   [wave-1-flags.md](../academics-core/wave-1-flags.md) (read the parameter,
   merge the key with `jq`, write it back, read it back to confirm).
2. Check: `GET /public-inquiries/<any token>` for that school answers a bare
   404 on the next request (the flag is read on every public request).
3. On `cancel`, remove the key (or set it `on`) to restore the link. A school
   archived or deprovisioned later is refused by the code regardless of the flag.

No IAM change is needed.

## What the archive holds

One ZIP, `edforge-export-<date>.zip`, under
`tenants/<id>/offboarding-export/<exportId>/` in the pdfs bucket (access-logged,
and removed by the deprovisioner with the rest of the tenant prefix):

- `identity/`, `academics/`, `finance/`: a CSV and a JSON Lines file per record
  type (students, guardians, staff, enrolments, exams, invoices, payments,
  ledger, audit logs and the rest). CSV cells that a spreadsheet would run as a
  formula are prefixed with `'`.
- `documents/`: student documents that passed the malware scan; `branding/`:
  logos, signatures, letterheads.
- `manifest.json` (row counts, sizes, SHA-256 per file) and `README.txt`.

Left out: sessions, sign-in links, calendar-feed tokens, invitations,
idempotency keys, locks, counters, outboxes and payment-gateway settings.
Fields whose names mark a secret are written as `[redacted]`. Index keys,
`ttl` and `tenantId` are dropped.

`export --execute` with no offboarding in progress makes a copy for a school
that only wants its data: under `data-export/`, tagged to expire after 7 days.

## Isolation

The export reads the three service tables only by a Query on the tenant's own
partition key and the buckets only under `tenants/<id>/`; the tenant id must be
letters, digits and hyphens before it goes into any key. A row or key from
another tenant fails the export (nothing is completed, the upload is aborted,
the operator is alerted). Tests: `offboarding.spec.ts` "export isolation".

## Failures

The function answers the script directly: a refusal prints `refused: …` and
exits 2; an error prints the function's message and is also published to the
`edforge-provisioning-alerts` topic. It has no alarm of its own (the
control-plane error alarm is at the metric-math limit of ten metrics). A failed
export leaves the record in `requested` (still read-only, nothing deleted); fix
the cause and run `export --execute`.

The whole export runs in one invocation with a 15-minute limit (the start adds
70 seconds of wait first). A very large school can hit that limit: the school
stays read-only in `requested` until someone runs `export --execute` again or
`cancel --execute`. The script waits up to 16 minutes for an answer.

If a service cannot read the offboarding record, it allows the write and logs
`offboarding check failed` rather than blocking the school; it does not cache
that result. Such a write would miss the archive, which is why step 5 makes a
fresh export just before deletion.

Deletion also removes the school's public QR verify rows (`DOC_VERIFY#<id>` in
the platform table, #1858 B4). The deprovisioner finds them from the school's
`ISSUED_DOCUMENT#` rows before it deletes the academics partition, and each
delete holds only if the row names this tenant.

## Deploy

Code: `controlplane-stack` (the new function, the deprovisioner's gate, receipt
and documents-bucket deletion, IAM). The read-only check is in `libs/auth`
(`plan-gate.ts`) and ships with `tenant-template-stack-basic`; until it is
deployed, `start` still exports and the deletion gate still holds, but the
school is not yet read-only. Deploy `tenant-template-stack-basic` with or
before the first real offboarding.

Nonprod check after the controlplane deploy (not yet verified): the
deprovisioner's service-table `BatchWriteItem` grant may name only the key
attributes. Confirm on the deployed role with `aws iam
simulate-principal-policy` and a test tenant that a delete with only
`tenantId` and `entityKey` is allowed, a put carrying any other attribute is
refused, and a full deprovision of the test tenant still empties its
partition.

## A school's own copy (no offboarding)

A school's TenantAdmin can take a copy of all its data at any time, also
while the plan is read-only:

- `POST /data-exports` → 202. Puts `TenantDataExportRequested` on the SBT bus
  (tenant id from the caller's token); the rule `edforge-tenant-data-export`
  runs this same function in `school-export` mode. 429
  `DATA_EXPORT_RATE_LIMITED` (with `nextAllowedAt`) inside 24 hours of the last
  start.
- `GET /data-exports/latest` → `none | building | ready | failed | expired`,
  and when ready a link valid for 10 minutes.

The 24-hour limit is the function's conditional write on
`{tenantId}/DATA_EXPORT` (its only writer), so two clicks cannot start two
exports; identity's read only answers an obvious repeat early. A failed export
may be retried at once. The archive is the same ZIP, under `data-export/`,
removed after 7 days. Identity signs the link with the caller's own tenant
credentials, which may read only `tenants/<own tenant>/data-export/*`.
