/// <reference types="node" />
/**
 * #1625 — give every guardian row an Ed-Fi Contact and a
 * StudentContactAssociation, and link each family's payer.
 *
 * From #1625 on, every guardian write dual-writes the Contact rows. Guardians
 * written before that have none; this back-fill creates them. The grouping
 * rules live in `contact-backfill-plan.ts`: rows merge into one Contact only
 * on a shared `contactUniqueId`, or as siblings of one family with the same
 * relationship and full name. A phone or email shared across ungrouped
 * students is reported as `candidateSiblingContacts`, never merged.
 *
 * Usage (DRY RUN by default — makes no writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/academics-edfi-contacts-backfill.ts \
 *     --tenant <tenantId> --region <region> [--school <schoolId>] \
 *     [--table edforge-academics-basic] [--identity-table edforge-identity-basic] \
 *     [--apply --confirm <tenant name> [--production]]
 *
 * Guards:
 *   - the tenant must have an identity METADATA row with a `tenantTag`;
 *   - `--apply` needs `--confirm` with the tenant name exactly as in METADATA;
 *   - a `production`-tagged tenant also needs `--production`.
 *
 * Apply writes one transaction per Contact, against the student and family
 * rows re-read just before it, each bound to the version read, with one
 * academic audit row per school (field names only). A group whose rows
 * changed meanwhile is skipped and counted; a re-run picks it up. Output is
 * counts only, plus `candidateSiblingContacts` as student/guardian id pairs.
 * Exit 0 nothing left to write, 2 writes pending (dry run) or groups skipped, 1 error.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { academicAuditRow, auditPut } from '../../server/application/libs/common-utils/src/academic-audit';
import type { Student } from '../../server/application/microservices/academics/src/common/entities/student.entity';
import type { FamilyEntity, FamilyMemberEntity } from '../../server/application/microservices/academics/src/common/entities/family.entity';
import type { ContactEntity } from '../../server/application/microservices/academics/src/common/entities/contact.entity';
import {
  groupItems,
  groupSchools,
  planContactsBackfill,
  type BackfillGroup,
  type BackfillPlan,
} from '../../server/application/microservices/academics/src/students/contacts/contact-backfill-plan';

export const BACKFILL_ACTOR = 'system:edfi-contacts-backfill';
/** One transaction holds 100 operations; leave room for the audit rows. */
export const MAX_GROUP_ITEMS = 90;

export interface Args {
  table: string;
  identityTable: string;
  region: string;
  tenant: string;
  school?: string;
  apply: boolean;
  confirm?: string;
  production: boolean;
}

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const region = get('--region');
  const tenant = get('--tenant');
  if (!region) throw new Error('Missing required arg: --region');
  if (!tenant) throw new Error('Missing required arg: --tenant (one tenant per run)');
  const apply = argv.includes('--apply');
  if (apply && argv.includes('--dry-run')) throw new Error('--apply and --dry-run are exclusive');
  const confirm = get('--confirm');
  if (apply && !confirm) throw new Error('--apply needs --confirm <tenant name>');
  return {
    table: get('--table') ?? 'edforge-academics-basic',
    identityTable: get('--identity-table') ?? 'edforge-identity-basic',
    region,
    tenant,
    school: get('--school'),
    apply,
    confirm,
    production: argv.includes('--production'),
  };
}

export function assertTenant(metadata: { name?: string; tenantTag?: string } | undefined, args: Pick<Args, 'apply' | 'confirm' | 'production'>): void {
  if (!metadata) throw new Error('Refusing: the tenant has no identity METADATA row');
  if (!metadata.tenantTag) throw new Error('Refusing: the tenant has no tenantTag');
  if (!args.apply) return;
  if (args.confirm !== metadata.name) throw new Error('Refusing --apply: --confirm must be the tenant name exactly');
  if (metadata.tenantTag === 'production' && !args.production) throw new Error('Refusing --apply: a production tenant also needs --production');
}

export async function queryAll<T>(doc: DynamoDBDocumentClient, table: string, tenantId: string, prefix: string, entityType: string): Promise<T[]> {
  const out: T[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :p)',
        FilterExpression: 'entityType = :t',
        ExpressionAttributeValues: { ':tenant': tenantId, ':p': prefix, ':t': entityType },
        ExclusiveStartKey: startKey,
      }),
    );
    out.push(...((page.Items ?? []) as T[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return out;
}

export async function loadTenant(doc: DynamoDBDocumentClient, args: Pick<Args, 'table' | 'tenant'>) {
  const [students, families, members, contacts] = await Promise.all([
    queryAll<Student>(doc, args.table, args.tenant, 'STUDENT#', 'STUDENT'),
    queryAll<FamilyEntity>(doc, args.table, args.tenant, 'FAMILY#', 'FAMILY'),
    queryAll<FamilyMemberEntity>(doc, args.table, args.tenant, 'FAMILY_MEMBER#', 'FAMILY_MEMBER'),
    queryAll<ContactEntity>(doc, args.table, args.tenant, 'CONTACT#', 'CONTACT'),
  ]);
  return { students, families, members, existingContactIds: new Set(contacts.filter((c) => c.isActive !== false).map((c) => c.contactId)) };
}

async function batchGet<T>(doc: DynamoDBDocumentClient, table: string, keys: Array<Record<string, unknown>>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < keys.length; i += 100) {
    let pending: Array<Record<string, unknown>> | undefined = keys.slice(i, i + 100);
    while (pending?.length) {
      const res = await doc.send(new BatchGetCommand({ RequestItems: { [table]: { Keys: pending, ConsistentRead: true } } }));
      out.push(...((res.Responses?.[table] ?? []) as T[]));
      pending = res.UnprocessedKeys?.[table]?.Keys as Array<Record<string, unknown>> | undefined;
    }
  }
  return out;
}

/** The transaction of one group: its writes, then one audit row per school they touch. */
export function groupTransaction(
  table: string,
  tenantId: string,
  group: BackfillGroup,
  students: Map<string, Student>,
  families: Map<string, FamilyEntity>,
  now: Date,
) {
  const items = groupItems(table, tenantId, group, students, families, BACKFILL_ACTOR, now.toISOString());
  const schools = new Set(groupSchools(group, students));
  for (const id of group.payerFamilyIds) if (families.get(id)) schools.add(families.get(id)!.schoolId);
  const fields = [...new Set(['contactId', ...(group.create ? ['contact'] : []), ...(group.payerFamilyIds.length ? ['payerContactId'] : [])])].sort();
  const audits = [...schools].map((schoolId) => {
    const row = academicAuditRow(
      { tenantId, userId: BACKFILL_ACTOR },
      {
        schoolId,
        action: 'CONTACT_BACKFILLED',
        target: { type: 'contact', id: group.contactId },
        after: { fields },
        mutationId: `edfi-contacts-backfill#${group.contactId}#${schoolId}`,
      },
      now,
    );
    return auditPut(table, { ...row, gsi1pk: `TENANT#${tenantId}#SCHOOL#${schoolId}`, gsi1sk: `AUDIT#ACAD#${row.changedAt}#${row.auditId}` });
  });
  return [...items, ...audits];
}

export interface ApplyResult { written: number; skippedChanged: number; skippedTooLarge: number }

/**
 * Writes each group in its own transaction against freshly read rows. A
 * group that changed meanwhile (a condition failed) is skipped and counted;
 * anything else is rethrown.
 */
export async function applyPlan(doc: DynamoDBDocumentClient, table: string, tenantId: string, plan: BackfillPlan, now = new Date()): Promise<ApplyResult> {
  const result: ApplyResult = { written: 0, skippedChanged: 0, skippedTooLarge: 0 };
  for (const group of plan.groups) {
    const studentRows = await batchGet<Student>(doc, table, [...new Set(group.rows.map((r) => r.studentId))].map((id) => ({ tenantId, entityKey: `STUDENT#${id}` })));
    const familyRows = await batchGet<FamilyEntity>(doc, table, group.payerFamilyIds.map((id) => ({ tenantId, entityKey: `FAMILY#${id}` })));
    const students = new Map(studentRows.map((s) => [s.studentId, s]));
    const families = new Map(familyRows.filter((f) => f.isActive && !f.payerContactId).map((f) => [f.familyId, f]));
    const fresh: BackfillGroup = {
      ...group,
      rows: group.rows.filter((r) => students.get(r.studentId)?.guardians?.some((g) => g.guardianId === r.guardianId && g.contactId === r.expectedContactId)),
      payerFamilyIds: group.payerFamilyIds.filter((id) => families.has(id)),
    };
    if (!fresh.rows.length && !fresh.payerFamilyIds.length) {
      result.skippedChanged++;
      continue;
    }
    const items = groupTransaction(table, tenantId, fresh, students, families, now);
    if (items.length > MAX_GROUP_ITEMS) {
      result.skippedTooLarge++;
      continue;
    }
    try {
      await doc.send(new TransactWriteCommand({ TransactItems: items as never }));
      result.written++;
    } catch (e: unknown) {
      if ((e as { name?: string }).name === 'TransactionCanceledException') result.skippedChanged++;
      else throw e;
    }
  }
  return result;
}

export function summary(plan: BackfillPlan, result: ApplyResult): string {
  const c = plan.counts;
  return (
    `students=${c.students} guardian-rows=${c.guardianRows} already-linked=${c.alreadyLinked} groups=${plan.groups.length} ` +
    `contacts-to-create=${c.contactsToCreate} rows-to-stamp=${c.rowsToStamp} merged-by-contact-unique-id=${c.mergedByContactUniqueId} ` +
    `merged-in-family=${c.mergedInFamily} family-payers-to-link=${c.familyPayersToLink} candidate-sibling-contacts=${c.candidateSiblingContacts} linked-conflicts=${c.linkedConflicts} ` +
    `written=${result.written} skipped-changed=${result.skippedChanged} skipped-too-large=${result.skippedTooLarge}`
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const meta = await doc.send(new GetCommand({ TableName: args.identityTable, Key: { tenantId: args.tenant, entityKey: 'METADATA' } }));
  assertTenant(meta.Item as { name?: string; tenantTag?: string } | undefined, args);
  process.stderr.write(`[edfi-contacts-backfill] tag=${meta.Item?.tenantTag} mode=${args.apply ? 'apply' : 'dry-run'}\n`);
  const plan = planContactsBackfill({ ...(await loadTenant(doc, args)), schoolId: args.school });
  const result = args.apply ? await applyPlan(doc, args.table, args.tenant, plan) : { written: 0, skippedChanged: 0, skippedTooLarge: 0 };
  process.stderr.write(`[edfi-contacts-backfill] ${summary(plan, result)}\n`);
  process.stdout.write(`${JSON.stringify({ counts: plan.counts, candidateSiblingContacts: plan.candidateSiblingContacts, linkedConflicts: plan.linkedConflicts, result }, null, 2)}\n`);
  if (!args.apply && plan.groups.length) process.stderr.write('[edfi-contacts-backfill] dry run — add --apply --confirm <tenant name> to write\n');
  const pending = args.apply ? result.skippedChanged + result.skippedTooLarge : plan.groups.length;
  process.exit(pending === 0 ? 0 : 2);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[edfi-contacts-backfill] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
