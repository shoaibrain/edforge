/**
 * Move plaintext payment gateway credentials out of the finance table (#1943).
 *
 * Two phases, so neither the old code nor the new code is ever left without
 * keys:
 *
 *   copy   (before the deploy) — for each GATEWAY_CONFIG row with a plaintext
 *          `credentials` map and no `credentialsRef`: write the map to a new
 *          SSM SecureString and set `credentialKeys` + `credentialsRef`. The
 *          plaintext stays, so the old code keeps working.
 *   remove (after the deploy)  — for each row that still has `credentials`:
 *          if SSM does not hold the same values (the old code saved after
 *          the copy), write them to a new parameter first; then point the row
 *          at it and REMOVE the plaintext.
 *
 * Every row update is conditioned on the row's `version`, so a save made
 * between the scan and the update is never overwritten (the row is skipped
 * and reported; run again). Prints ids and field names only, never a value.
 *
 * Usage (operator credentials for the target account):
 *   TABLE_NAME=edforge-finance-basic npx tsx scripts/finance/migrate-gateway-credentials.ts copy            # dry run
 *   TABLE_NAME=edforge-finance-basic npx tsx scripts/finance/migrate-gateway-credentials.ts copy --apply
 *   TABLE_NAME=edforge-finance-basic npx tsx scripts/finance/migrate-gateway-credentials.ts remove          # dry run
 *   TABLE_NAME=edforge-finance-basic npx tsx scripts/finance/migrate-gateway-credentials.ts remove --apply
 *   Optional: TENANT_ID=... to limit to one tenant.
 */

import { randomBytes } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

// Same rule and prefix as finance gateway-secrets.service.ts (a script cannot
// load that Nest module's path aliases under tsx).
const PREFIX = '/edforge/payment-gateways';
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
export function newSecretName(tenantId: string, schoolId: string, gateway: string): string {
  for (const v of [tenantId, schoolId, gateway]) if (!SAFE_SEGMENT.test(v ?? '')) throw new Error('unsafe id');
  return `${PREFIX}/${tenantId}/${schoolId}/${gateway}/v${randomBytes(8).toString('hex')}`;
}

export type Phase = 'copy' | 'remove';

export interface LegacyRow {
  tenantId: string;
  entityKey: string;
  schoolId: string;
  gateway: string;
  version: number;
  credentials?: Record<string, unknown>;
  credentialsRef?: string;
}

export interface RowUpdate {
  keys: string[];
  ref: string;
  removePlaintext: boolean;
  expectedVersion: number;
}

export interface MigrationDeps {
  scan: (startKey?: Record<string, unknown>) => Promise<{ items: LegacyRow[]; lastKey?: Record<string, unknown> }>;
  putSecret: (name: string, value: string) => Promise<void>;
  getSecret: (name: string) => Promise<string | undefined>;
  /** Resolves false when the row changed since the scan (condition failed). */
  updateRow: (row: LegacyRow, update: RowUpdate) => Promise<boolean>;
  log: (line: string) => void;
}

export interface MigrationResult {
  found: number;
  migrated: number;
  skipped: number;
  conflicts: number;
}

function sameValues(a: Record<string, string>, raw: string | undefined): boolean {
  if (raw === undefined) return false;
  try {
    const b = JSON.parse(raw) as Record<string, unknown>;
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
  } catch {
    return false;
  }
}

export async function migrateGatewayCredentials(
  deps: MigrationDeps,
  opts: { phase: Phase; apply: boolean; tenantId?: string },
): Promise<MigrationResult> {
  const res: MigrationResult = { found: 0, migrated: 0, skipped: 0, conflicts: 0 };
  const verb = opts.apply ? '' : 'WOULD ';
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await deps.scan(startKey);
    startKey = page.lastKey;
    for (const row of page.items) {
      if (!row.credentials || (opts.tenantId && row.tenantId !== opts.tenantId)) continue;
      if (opts.phase === 'copy' && row.credentialsRef) continue;
      res.found++;
      const where = `tenant=${row.tenantId} school=${row.schoolId} gateway=${row.gateway}`;

      const creds: Record<string, string> = {};
      const dropped: string[] = [];
      for (const [k, v] of Object.entries(row.credentials)) {
        // The old save stored whatever was sent, so a literal mask or blank is not a key.
        if (typeof v === 'string' && v !== '****' && v !== '') creds[k] = v;
        else dropped.push(k);
      }
      const keys = Object.keys(creds).sort();
      if (dropped.length) deps.log(`NOTE  ${where}: non-text, masked or blank fields not moved=[${dropped.sort().join(',')}]`);
      if (keys.length === 0) {
        res.skipped++;
        deps.log(`SKIP  ${where}: no text credential values to move`);
        continue;
      }
      if (![row.tenantId, row.schoolId, row.gateway].every((v) => SAFE_SEGMENT.test(v ?? ''))) {
        res.skipped++;
        deps.log(`SKIP  ${where}: id not usable in an SSM name`);
        continue;
      }

      let ref = row.credentialsRef;
      const needsWrite = opts.phase === 'copy' || !ref || !sameValues(creds, await deps.getSecret(ref));
      const action =
        opts.phase === 'copy'
          ? 'COPY to SSM'
          : needsWrite
            ? 'COPY newer plaintext to SSM, then REMOVE plaintext'
            : 'REMOVE plaintext';
      deps.log(`${verb}${action}  ${where} fields=[${keys.join(',')}]`);
      if (!opts.apply) continue;

      if (needsWrite) {
        ref = newSecretName(row.tenantId, row.schoolId, row.gateway);
        await deps.putSecret(ref, JSON.stringify(creds));
      }
      const ok = await deps.updateRow(row, {
        keys,
        ref: ref!,
        removePlaintext: opts.phase === 'remove',
        expectedVersion: row.version,
      });
      if (ok) {
        res.migrated++;
      } else {
        res.conflicts++;
        deps.log(`CONFLICT  ${where}: row changed since the scan; run again`);
      }
    }
  } while (startKey);
  deps.log(
    `${opts.apply ? 'Applied' : 'Dry run'} (${opts.phase}): ${res.found} row(s), ${res.migrated} migrated, ${res.skipped} skipped, ${res.conflicts} conflict(s).`,
  );
  return res;
}

async function main(): Promise<void> {
  const phase = process.argv[2] as Phase;
  if (phase !== 'copy' && phase !== 'remove') throw new Error('First argument must be copy or remove');
  const tableName = process.env.TABLE_NAME;
  if (!tableName) throw new Error('Set TABLE_NAME (e.g. edforge-finance-basic)');
  const region = process.env.AWS_REGION || 'ap-south-1';
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const ssm = new SSMClient({ region });

  await migrateGatewayCredentials(
    {
      scan: async (startKey) => {
        const res = await ddb.send(
          new ScanCommand({
            TableName: tableName,
            FilterExpression: 'entityType = :t AND attribute_exists(credentials)',
            ExpressionAttributeValues: { ':t': 'GATEWAY_CONFIG' },
            ExclusiveStartKey: startKey,
          }),
        );
        return { items: (res.Items ?? []) as LegacyRow[], lastKey: res.LastEvaluatedKey };
      },
      putSecret: async (name, value) => {
        await ssm.send(new PutParameterCommand({ Name: name, Value: value, Type: 'SecureString', Overwrite: false, Tier: 'Standard' }));
      },
      getSecret: async (name) => {
        try {
          const r = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
          return r.Parameter?.Value;
        } catch (err) {
          if ((err as { name?: string })?.name === 'ParameterNotFound') return undefined;
          throw err;
        }
      },
      updateRow: async (row, u) => {
        try {
          await ddb.send(
            new UpdateCommand({
              TableName: tableName,
              Key: { tenantId: row.tenantId, entityKey: row.entityKey },
              UpdateExpression:
                'SET credentialKeys = :keys, credentialsRef = :ref, updatedAt = :now, #v = #v + :one' +
                (u.removePlaintext ? ' REMOVE credentials' : ''),
              ConditionExpression: '#v = :expected AND attribute_exists(credentials)',
              ExpressionAttributeNames: { '#v': 'version' },
              ExpressionAttributeValues: {
                ':keys': u.keys,
                ':ref': u.ref,
                ':now': new Date().toISOString(),
                ':one': 1,
                ':expected': u.expectedVersion,
              },
            }),
          );
          return true;
        } catch (err) {
          if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return false;
          throw err;
        }
      },
      log: (line) => console.log(line),
    },
    { phase, apply: process.argv.includes('--apply'), tenantId: process.env.TENANT_ID },
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
