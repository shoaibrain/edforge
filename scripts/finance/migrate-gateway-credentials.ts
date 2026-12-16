/**
 * Move plaintext payment gateway credentials out of the finance table (#1943).
 *
 * Finds GATEWAY_CONFIG rows that still carry a `credentials` map, writes each
 * map to its SSM SecureString (`/edforge/payment-gateways/<tenant>/<school>/<gateway>`),
 * then sets `credentialKeys` + `credentialsRef` and REMOVEs `credentials` on
 * the row. It prints ids and field names only, never a value.
 *
 * Usage (operator credentials for the target account):
 *   TABLE_NAME=edforge-finance-basic npx tsx scripts/finance/migrate-gateway-credentials.ts          # dry run (default)
 *   TABLE_NAME=edforge-finance-basic npx tsx scripts/finance/migrate-gateway-credentials.ts --apply  # write
 *   Optional: TENANT_ID=... to limit to one tenant.
 *
 * Safe to re-run: a migrated row has no `credentials` and is skipped. The SSM
 * write happens before the row update, so an interrupted run leaves the
 * plaintext in place and the next run repeats it.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

// Same rule and prefix as finance gateway-secrets.service.ts (a script cannot
// load that Nest module's path aliases under tsx).
const PREFIX = '/edforge/payment-gateways';
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
export function gatewaySecretName(tenantId: string, schoolId: string, gateway: string): string {
  for (const v of [tenantId, schoolId, gateway]) if (!SAFE_SEGMENT.test(v ?? '')) throw new Error('unsafe id');
  return `${PREFIX}/${tenantId}/${schoolId}/${gateway}`;
}

export interface LegacyRow {
  tenantId: string;
  entityKey: string;
  schoolId: string;
  gateway: string;
  credentials?: Record<string, unknown>;
}

export interface MigrationDeps {
  scan: (startKey?: Record<string, unknown>) => Promise<{ items: LegacyRow[]; lastKey?: Record<string, unknown> }>;
  putSecret: (name: string, value: string) => Promise<void>;
  updateRow: (row: LegacyRow, keys: string[], ref: string) => Promise<void>;
  log: (line: string) => void;
}

export async function migrateGatewayCredentials(
  deps: MigrationDeps,
  opts: { apply: boolean; tenantId?: string },
): Promise<{ found: number; migrated: number; skipped: number }> {
  let found = 0;
  let migrated = 0;
  let skipped = 0;
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await deps.scan(startKey);
    startKey = page.lastKey;
    for (const row of page.items) {
      if (!row.credentials || (opts.tenantId && row.tenantId !== opts.tenantId)) continue;
      found++;
      const creds: Record<string, string> = {};
      for (const [k, v] of Object.entries(row.credentials)) if (typeof v === 'string') creds[k] = v;
      const keys = Object.keys(creds).sort();
      let ref: string;
      try {
        ref = gatewaySecretName(row.tenantId, row.schoolId, row.gateway);
      } catch {
        skipped++;
        deps.log(`SKIP  tenant=${row.tenantId} key=${row.entityKey}: id not usable in an SSM name`);
        continue;
      }
      deps.log(`${opts.apply ? 'MOVE' : 'WOULD MOVE'}  tenant=${row.tenantId} school=${row.schoolId} gateway=${row.gateway} fields=[${keys.join(',')}]`);
      if (!opts.apply) continue;
      await deps.putSecret(ref, JSON.stringify(creds));
      await deps.updateRow(row, keys, ref);
      migrated++;
    }
  } while (startKey);
  deps.log(`${opts.apply ? 'Applied' : 'Dry run'}: ${found} row(s) with plaintext credentials, ${migrated} migrated, ${skipped} skipped.`);
  return { found, migrated, skipped };
}

async function main(): Promise<void> {
  const tableName = process.env.TABLE_NAME;
  if (!tableName) throw new Error('Set TABLE_NAME (e.g. edforge-finance-basic)');
  const region = process.env.AWS_REGION || 'ap-south-1';
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const ssm = new SSMClient({ region });
  const now = () => new Date().toISOString();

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
        await ssm.send(new PutParameterCommand({ Name: name, Value: value, Type: 'SecureString', Overwrite: true, Tier: 'Standard' }));
      },
      updateRow: async (row, keys, ref) => {
        await ddb.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { tenantId: row.tenantId, entityKey: row.entityKey },
            UpdateExpression: 'SET credentialKeys = :keys, credentialsRef = :ref, updatedAt = :now REMOVE credentials',
            ConditionExpression: 'attribute_exists(credentials)',
            ExpressionAttributeValues: { ':keys': keys, ':ref': ref, ':now': now() },
          }),
        );
      },
      log: (line) => console.log(line),
    },
    { apply: process.argv.includes('--apply'), tenantId: process.env.TENANT_ID },
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
