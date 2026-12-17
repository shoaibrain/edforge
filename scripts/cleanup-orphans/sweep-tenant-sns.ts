/**
 * Sprint 0.5 T0.9b — Per-tenant SNS topic deletion (idempotent).
 *
 * THROWAWAY ops script. Will be productized as Sprint 5 T5.6.
 *
 * Deletes the per-tenant SNS topic created during provisioning:
 *   `edforge-alerts-tenant-<tenantId>`
 *
 * Idempotent: silently no-ops if the topic doesn't exist (some tenants like
 * prodtestadmin were provisioned before the SNS-topic feature was added).
 *
 * Refuses to touch operator-level topics:
 *   - edforge-alerts-operator
 *   - edforge-provisioning-alerts
 *
 * Safety:
 *   - Refuse-list of production tenant ids from EDFORGE_PROTECTED_TENANT_IDS
 *   - Whitelist of test tenant ids from EDFORGE_CLEANUP_TENANT_IDS
 *   - Dry-run default; --apply required
 *   - Topic ARN must literally contain `edforge-alerts-tenant-<tenantId>` to be considered for deletion
 *
 * Requires EDFORGE_PROTECTED_TENANT_IDS and EDFORGE_CLEANUP_TENANT_IDS (comma-separated).
 *
 * Usage:
 *   npx ts-node scripts/cleanup-orphans/sweep-tenant-sns.ts <tenantId>
 *   npx ts-node scripts/cleanup-orphans/sweep-tenant-sns.ts <tenantId> --apply
 */

import {
  SNSClient,
  ListTopicsCommand,
  DeleteTopicCommand,
  ListSubscriptionsByTopicCommand,
} from '@aws-sdk/client-sns';

function idsFromEnv(name: string, purpose: string): readonly string[] {
  const ids = (process.env[name] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0) {
    console.error(`${name} is not set. It must list ${purpose}.`);
    process.exit(2);
  }
  return ids;
}

const PROTECTED_TENANT_IDS = idsFromEnv('EDFORGE_PROTECTED_TENANT_IDS', 'the production tenant ids that must never be touched (comma-separated)');
const ALLOWED_TENANTS: readonly string[] = idsFromEnv('EDFORGE_CLEANUP_TENANT_IDS', 'the throwaway test tenant ids this script may act on (comma-separated)');
if (ALLOWED_TENANTS.some((t) => PROTECTED_TENANT_IDS.includes(t))) {
  console.error('A tenant id is in both EDFORGE_PROTECTED_TENANT_IDS and EDFORGE_CLEANUP_TENANT_IDS. Fix the lists before running.');
  process.exit(2);
}

const REGION = process.env.AWS_REGION || 'ap-south-1';

const args = process.argv.slice(2);
const tenantId = args[0];
const apply = args.includes('--apply');

if (!tenantId) {
  console.error('Usage: sweep-tenant-sns.ts <tenantId> [--apply]');
  process.exit(2);
}

if (PROTECTED_TENANT_IDS.includes(tenantId)) {
  console.error(`REFUSED: tenantId ${tenantId} is a protected production tenant. Aborting.`);
  process.exit(3);
}

if (!ALLOWED_TENANTS.includes(tenantId)) {
  console.error(`REFUSED: tenantId ${tenantId} is not in the test tenant whitelist. Aborting.`);
  process.exit(4);
}

const client = new SNSClient({ region: REGION });

async function findTopicArn(): Promise<string | null> {
  const targetFragment = `edforge-alerts-tenant-${tenantId}`;
  let nextToken: string | undefined;
  do {
    const r = await client.send(new ListTopicsCommand({ NextToken: nextToken }));
    for (const t of r.Topics || []) {
      if (t.TopicArn && t.TopicArn.includes(targetFragment)) {
        return t.TopicArn;
      }
    }
    nextToken = r.NextToken;
  } while (nextToken);
  return null;
}

async function main() {
  console.log(`\n=== Sweep tenant SNS topic: ${tenantId} ===`);
  console.log(`  Mode: ${apply ? 'APPLY (destructive)' : 'DRY-RUN'}`);

  const arn = await findTopicArn();
  if (!arn) {
    console.log('  Topic not found — nothing to do (idempotent no-op).');
    return;
  }

  console.log(`  Found topic: ${arn}`);

  // Defense in depth: re-confirm ARN matches the expected pattern before delete
  const expectedFragment = `edforge-alerts-tenant-${tenantId}`;
  if (!arn.includes(expectedFragment)) {
    console.error(`REFUSED: topic ARN ${arn} does not contain the expected fragment '${expectedFragment}'. Aborting.`);
    process.exit(5);
  }

  // Refuse operator-level topic patterns explicitly
  const FORBIDDEN_PATTERNS = ['edforge-alerts-operator', 'edforge-provisioning-alerts'];
  for (const f of FORBIDDEN_PATTERNS) {
    if (arn.includes(f)) {
      console.error(`REFUSED: topic ARN ${arn} matches operator-level forbidden pattern '${f}'. Aborting.`);
      process.exit(6);
    }
  }

  // Show subscriptions (operator visibility)
  const subs = await client.send(new ListSubscriptionsByTopicCommand({ TopicArn: arn }));
  console.log(`  Subscriptions: ${(subs.Subscriptions || []).length}`);
  for (const s of subs.Subscriptions || []) {
    console.log(`    ${s.Protocol}: ${s.Endpoint}`);
  }

  if (!apply) {
    console.log('  Dry-run — would delete topic + subscriptions on --apply.');
    return;
  }

  await client.send(new DeleteTopicCommand({ TopicArn: arn }));
  console.log(`  Deleted topic ${arn}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
