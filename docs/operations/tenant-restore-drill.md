# Tenant snapshot and restore drill (#1972)

`scripts/tenant/snapshot.ts` exports or imports one tenant's partition of the three service tables
(`edforge-identity-basic`, `edforge-academics-basic`, `edforge-finance-basic`, key `tenantId` + `entityKey`).
Point-in-time recovery restores whole tables only; this tool is the per-tenant path.
`scripts/tenant/restore-drill.ts` proves the export and restore path end to end on a local emulator.

## 1. Drill on a local emulator (any agent, no AWS)

```bash
docker run -d --name floci-drill -p 4566:4566 floci/floci:2.7.0   # or DynamoDB Local
npx tsx scripts/tenant/restore-drill.ts --endpoint http://localhost:4566 --rows 5000
```

The drill refuses any endpoint that is not a local host, so it can never write to AWS.
It seeds a synthetic drill tenant and a neighbour, exports the drill tenant, then deletes about 10% of its rows,
changes another 10% and adds 5 rows the snapshot never had. It restores with the same code as
`snapshot.ts import --execute --delete-extra` and checks every table equals the snapshot and the neighbour is untouched.
It prints one JSON report and exits 1 on any difference.

Last result (Floci 2.7.0, 2026-12-17): `ok: true` at 200 and 5,000 rows per table; 5,000 rows per table exported in
0.2 s and restored in 2.3 s on the emulator. AWS times will be longer (provisioned write throughput, network).

## 2. Drill on the internal test tenant (owner run, production account)

Scoggins Middle School only. Never a pilot tenant. Needs the owner's yes in the thread, because it writes production tables.

1. Stop writes for the test tenant (no one uses Scoggins during the window).
2. Export: `npx tsx scripts/tenant/snapshot.ts export --tenant <scoggins id> --tables edforge-identity-basic,edforge-academics-basic,edforge-finance-basic --out <private dir> --confirm-quiet`
3. Write one marker row change you can see in the app (for example rename a test section), and note it.
4. Dry run: `snapshot.ts import --tenant <id> --tables ... --in <dir>`; it lists, per table, rows that exist now and are not in the snapshot.
5. Restore: the same command with `--execute --delete-extra`.
6. Check: the marker change is gone in the app, the post-deploy feature pack passes on Scoggins, and a second export has the same counts as the first.
7. Delete the private directory. It holds personal data of the test tenant and is never committed.

Record only the sanitized result (counts and times, no ids) in this file.

## Limits

- Not a point in time: tables are read one after another. Stop writes first (`--confirm-quiet`).
- The platform table (`edforge-platform-basic`, key `pk`) is not covered: it holds plan, invoice and offboarding rows
  whose recovery is the platform owner's, not a school restore.
- S3 objects (documents, photos, PDFs) are not covered; their buckets keep their own versioning and lifecycle.
- Cognito users are not covered: a restore brings back rows, not sign-ins.
- The tables have no DynamoDB streams, so an import triggers nothing downstream and can be run again.

## When to run

Before any pilot year rollover run (plan dependency), and after any change to `snapshot.ts`.
