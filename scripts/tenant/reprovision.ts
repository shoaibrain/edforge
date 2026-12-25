/**
 * Runs a tenant's setup again after it failed.
 *
 *   npx tsx scripts/tenant/reprovision.ts --tenant <tenantId> [--execute]
 *
 * Puts `sbt_aws_onboardingRequest` on the SBT event bus again, built from the
 * tenant record SBT kept. Every setup step only creates what is missing, so it
 * is safe to run on a tenant that is partly or fully set up. It sends no second
 * invite to an admin who already has one (see resend-admin-invite.ts).
 * Dry-run by default. Needs events:PutEvents on the SBT bus,
 * cloudformation:ListExports, dynamodb:ListTables and GetItem on the SBT
 * tenant table.
 */
import { CloudFormationClient, ListExportsCommand } from '@aws-sdk/client-cloudformation';
import { DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';

export const ONBOARDING_DETAIL_TYPE = 'sbt_aws_onboardingRequest';

export function parseArgs(argv: string[]): { tenantId: string; execute: boolean } {
  let tenantId = '';
  let execute = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tenant' && argv[i + 1]) tenantId = argv[++i];
    else if (argv[i] === '--execute') execute = true;
  }
  if (!tenantId) throw new Error('usage: reprovision.ts --tenant <tenantId> [--execute]');
  return { tenantId, execute };
}

/** The detail SBT sent the first time is the tenant record itself. */
export function buildOnboardingDetail(tenant: Record<string, unknown> | undefined, tenantId: string): Record<string, unknown> {
  if (!tenant) throw new Error(`no tenant record for ${tenantId}`);
  if (tenant.sbtaws_active === false) throw new Error(`tenant ${tenantId} was deleted; it is not set up again`);
  if (!tenant.tenantRegistrationId) throw new Error(`tenant record ${tenantId} has no tenantRegistrationId`);
  return { ...tenant, tenantId };
}

async function main(): Promise<void> {
  const { tenantId, execute } = parseArgs(process.argv.slice(2));
  const region = process.env.AWS_REGION ?? 'ap-south-1';
  const exports = await new CloudFormationClient({ region }).send(new ListExportsCommand({}));
  const busName = exports.Exports?.find((e) => e.Name === 'SbtEventBusName')?.Value;
  if (!busName) throw new Error('export SbtEventBusName not found');

  const ddb = new DynamoDBClient({ region });
  const tables = (await ddb.send(new ListTablesCommand({}))).TableNames?.filter((t) => t.includes('TenantDetails')) ?? [];
  if (tables.length !== 1) throw new Error(`expected one SBT tenant table, found ${tables.length}`);
  const found = await DynamoDBDocumentClient.from(ddb).send(new GetCommand({ TableName: tables[0], Key: { tenantId } }));
  const detail = buildOnboardingDetail(found.Item, tenantId);

  console.log(JSON.stringify({ mode: execute ? 'execute' : 'dry-run', tenantId, tenantName: detail.tenantName, tier: detail.tier, archetype: detail.archetype, tenantTag: detail.tenantTag }, null, 2));
  if (!execute) {
    console.log('dry run — add --execute to run setup again');
    return;
  }
  const res = await new EventBridgeClient({ region }).send(
    new PutEventsCommand({
      Entries: [{ EventBusName: busName, Source: 'sbt.control.plane', DetailType: ONBOARDING_DETAIL_TYPE, Detail: JSON.stringify(detail) }],
    }),
  );
  if ((res.FailedEntryCount ?? 0) > 0) throw new Error(`PutEvents failed: ${JSON.stringify(res.Entries)}`);
  console.log('setup requested; watch edforge-tenant-provisioner and the provisioning-alerts topic');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
