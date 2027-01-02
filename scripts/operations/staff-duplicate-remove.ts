/// <reference types="node" />
/**
 * Removes the empty side of a likely import duplicate: a staff record that holds
 * only a placeholder address, beside the real record of the same person.
 *
 * A record goes only when nothing else hangs on it: no login, not working, no
 * row in academics or finance naming it, no event still waiting to be sent, and
 * no identity row beyond its own job and history. Audit rows stay.
 *
 * Without --apply nothing is written: the plan (with every row in full) goes to
 * an owner-only file and the screen shows counts and a code.
 *
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/staff-duplicate-remove.ts --tenant <id> --region <region> --label <test|pilot> --out <dir> \
 *     [--apply <code>] [--restore <backup.json>]
 *
 * --apply writes a backup first and removes exactly the rows the code stands for;
 * anything changed since the plan gives another code and stops the run.
 * --restore puts those rows back where nothing has taken their place.
 * Exit 0 done, 1 error.
 */

import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { isPlaceholderEmail } from '../../server/application/libs/common-utils/src/email';
import { parseArgs, readOnly } from './person-access-inspect';
import { holdings, importPairs, partition, FINANCE_TABLE, type Row } from './person-duplicate-holdings';
import { loadIdentityRows, previewPeople } from './person-record-preview';

const OWN = new Set(['STAFF', 'STAFF_ASSIGNMENT', 'STAFF_PRIMARY_ASSIGNMENT', 'STAFF_EMPLOYMENT_HISTORY', 'OUTBOX']);
const HISTORY = new Set(['PEOPLE_AUDIT', 'IEMIS_AUDIT_EVENT']);
const ENDED = new Set(['terminated', 'retired', 'resigned']);

export interface Removal {
  pair: number;
  staffId: string;
  remove: Row[];
  kept: string[];
  blockers: string[];
}

/** What would go for one placeholder record, and every reason it may not. */
export function planRemoval(pair: number, staffId: string, tables: Array<{ table: string; rows: Row[] }>): Removal {
  const held = holdings(tables, staffId);
  const identity = tables.find((t) => t.table === 'identity')?.rows ?? [];
  const byKey = new Map(identity.map((r) => [r.entityKey, r]));
  const blockers = held.filter((h) => h.table !== 'identity').map((h) => `${h.table} ${h.entityType} names it`);
  const remove: Row[] = [];
  const kept: string[] = [];
  for (const h of held.filter((x) => x.table === 'identity')) {
    if (HISTORY.has(h.entityType)) kept.push(...h.keys.map(() => h.entityType));
    else if (OWN.has(h.entityType)) remove.push(...h.keys.map((k) => byKey.get(k)!));
    else blockers.push(`identity ${h.entityType} names it`);
  }
  const staff = byKey.get(`STAFF#${staffId}`);
  if (!staff) blockers.push('no staff record');
  else {
    if (staff.userId) blockers.push('it has a login');
    if (staff.personId) blockers.push('it has a person record');
    if (typeof staff.email !== 'string' || !isPlaceholderEmail(staff.email)) blockers.push('its address is not a placeholder');
    if (staff.isActive !== false && !ENDED.has(String(staff.employmentStatus))) blockers.push('it is still on staff');
  }
  if (remove.some((r) => r.entityType === 'OUTBOX' && r.status === 'pending')) blockers.push('an event is still waiting to be sent');
  return { pair, staffId, remove: remove.sort((a, b) => a.entityKey.localeCompare(b.entityKey)), kept: kept.sort(), blockers };
}

// DynamoDB returns a map's attributes in no fixed order, so two reads of one row can differ as text.
const sorted = (_key: string, value: unknown): unknown =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
    : value;

export const planCode = (plan: Removal[]): string =>
  createHash('sha256').update(JSON.stringify(plan.map((p) => [p.staffId, p.blockers, p.remove]), sorted)).digest('hex').slice(0, 10);

const tally = (items: string[]) => [...new Set(items)].map((t) => `${t} ${items.filter((x) => x === t).length}`).join(', ');

export function screenReport(label: string, plan: Removal[]): string {
  return [
    `== ${label} school: duplicate import records ==`,
    ...(plan.length ? [] : ['  none found']),
    ...plan.flatMap((p) => [
      `  pair ${p.pair}:`,
      `    removes: ${tally(p.remove.map((r) => r.entityType ?? '(no type)')) || 'nothing'}`,
      `    stays: ${tally(p.kept) || 'nothing'}`,
      ...p.remove.filter((r) => r.entityType === 'OUTBOX').map((r) => `    event ${String(r.kind)}: ${String(r.status)}`),
      ...p.blockers.map((b) => `    BLOCKED: ${b}`),
    ]),
  ].join('\n');
}

type Doc = Pick<DynamoDBDocumentClient, 'send'>;

/** One transaction per record: its rows go, and an audit row says so. */
export async function remove(doc: Doc, table: string, tenantId: string, plan: Removal, now: Date = new Date()): Promise<void> {
  const at = now.toISOString();
  const auditId = randomUUID();
  await doc.send(new TransactWriteCommand({
    TransactItems: [
      ...plan.remove.map((row) => {
        // The column that moves when the row is written again.
        const guard = ['updatedAt', 'status', 'createdAt'].find((k) => typeof row[k] === 'string');
        return {
          Delete: {
            TableName: table,
            Key: { tenantId, entityKey: row.entityKey },
            ConditionExpression: guard ? '#g = :g' : 'attribute_exists(entityKey)',
            ...(guard && { ExpressionAttributeNames: { '#g': guard }, ExpressionAttributeValues: { ':g': row[guard] } }),
          },
        };
      }),
      {
        Put: {
          TableName: table,
          Item: {
            tenantId, entityKey: `AUDIT#PEOPLE#${at}#${auditId}`, entityType: 'PEOPLE_AUDIT',
            auditId, occurredAt: at, createdAt: at, action: 'STAFF_ARCHIVED',
            actor: { userId: 'operator', kind: 'system' },
            target: { type: 'STAFF', id: plan.staffId },
            subject: { staffId: plan.staffId },
            reason: 'Duplicate record from an import removed; the real record is kept',
          },
        },
      },
    ],
  }));
}

export async function restore(doc: Doc, table: string, rows: Row[], log: (line: string) => void): Promise<void> {
  let put = 0;
  for (const row of rows) {
    try {
      await doc.send(new PutCommand({ TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' }));
      put += 1;
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
    }
  }
  log(`put back ${put} of ${rows.length} rows; the rest were already there`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const take = (flag: string) => {
    const i = argv.indexOf(flag);
    return i < 0 ? undefined : argv.splice(i, 2)[1];
  };
  const apply = take('--apply');
  const backup = take('--restore');
  const args = parseArgs(argv);
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }), { marshallOptions: { removeUndefinedValues: true } });
  const log = (line: string) => process.stdout.write(`${line}\n`);
  if (backup) {
    const saved = JSON.parse(fs.readFileSync(backup, 'utf8')) as { tenant: string; plan: Removal[] };
    if (saved.tenant !== args.tenant) throw new Error('that backup belongs to another school');
    return restore(client, args.identityTable, saved.plan.flatMap((p) => p.remove), log);
  }
  const reads = readOnly(DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region })));
  const pairs = importPairs(previewPeople(await loadIdentityRows(reads, args))).filter((p) => p.side === 'placeholder record');
  const tables = await Promise.all(
    ([['identity', args.identityTable], ['academics', args.table], ['finance', FINANCE_TABLE]] as const)
      .map(async ([table, name]) => ({ table, rows: pairs.length ? await partition(reads, name, args.tenant) : [] })),
  );
  const plan = pairs.map((p) => planRemoval(p.pair, p.staffId, tables));
  const code = planCode(plan);
  log(screenReport(args.label, plan));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const refused = Boolean(apply && apply !== code);
  const kind = refused ? 'refused' : apply ? 'backup' : 'plan';
  const file = path.join(args.out, `${args.label}-remove-${kind}-${stamp}-private.json`);
  const save = () => fs.writeFileSync(file, `${JSON.stringify({ tenant: args.tenant, code, plan }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  if (!apply) {
    save();
    if (plan.some((p) => !p.blockers.length)) log(`nothing written. code: ${code}`);
    return;
  }
  if (refused) {
    // Kept so the two reads can be compared.
    save();
    throw new Error('the rows differ from the plan that code stands for; run again without --apply');
  }
  const ready = plan.filter((p) => !p.blockers.length);
  save();
  log(`backup: ${file}`);
  for (const p of ready) {
    await remove(client, args.identityTable, args.tenant, p);
    log(`  pair ${p.pair}: removed`);
  }
}

if (require.main === module) {
  main().catch((e: unknown) => {
    // Error text can quote a record; the name says enough to act on.
    const err = e as { name?: string; message?: string };
    process.stderr.write(`[staff-duplicate-remove] stopped: ${err?.name === 'Error' ? err.message : err?.name}\n`);
    process.exit(1);
  });
}
