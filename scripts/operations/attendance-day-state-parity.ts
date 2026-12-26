/// <reference types="node" />
/**
 * ATT-S1.05 (#1661) — the attendance cutover parity run, read repair and gate.
 *
 * For every student-day of one tenant it compares three things: the section
 * marks (the source), the day-state item (#1657), and the stored school-day
 * row. Each student-day lands in one bucket:
 *
 *   MATCH                 the school-day row agrees with the day projection
 *   DAY_STATE_STALE       a day-state no longer describes the marks (written
 *                         while `acadDayState` was on, marks changed after it
 *                         was switched off). Unexplained until repaired.
 *   DRIFT                 a derived school-day row disagrees with the
 *                         projection of the marks under either policy.
 *                         Unexplained until repaired. On the test tenant these
 *                         were May-June 2026 rows from the earlier derivation,
 *                         which copied a mark's own status (late, remote) or
 *                         kept an absence while another class had the student
 *                         present; today's rule stores present, excused or
 *                         absent for the day.
 *   POLICY_HISTORY        a derived school-day row disagrees with --policy but
 *                         matches the other policy: it was derived while the
 *                         school resolved to that policy (before its own policy
 *                         was set, or on an archetype-default fallback). The
 *                         next save re-derives it under the school's policy on
 *                         either path, so it is history, kept (#1661).
 *   DIRECT_ONLY, DIRECT_WITH_SECTIONS, RESOLVED, SECTIONS_NO_DAY, ORPHAN_DERIVED
 *                         legacy buckets, explained and kept as they are (#1660)
 *
 * MULTI_ATTENDING counts days two or more classes marked attending (legacy
 * history, kept). Day-states are counted too: a student-day without one is
 * seeded from its marks on its next save, by design (ADR attendance-day-state).
 *
 * Modes (one tenant per run, dry run by default):
 *   --apply         read repair: deletes each stale day-state, conditioned on
 *                   the version read, so the next save re-seeds it from the
 *                   marks. A DRIFT row is re-derived the way a save would
 *                   re-derive it, and only when both policies project the
 *                   same status (so the school's policy cannot matter):
 *                   status, derivedAt, updatedAt, updatedBy and version, on
 *                   the condition that its version, status and derivedFrom
 *                   are still the ones read. Marks are never touched.
 *                   Throttled by --max-writes-per-sec. A repair run exits 2
 *                   when it changed anything; run again.
 *   --record-gate   after a full pass (no --school/--from/--to) with zero
 *                   DAY_STATE_STALE and zero DRIFT, writes the tenant's
 *                   ATTEND_CUTOVER record. `acadDayState` takes effect for a
 *                   tenant only once that record exists (cutover-gate.ts).
 *   --checkpoint <file>  resumable pass: months already finished are skipped
 *                   and their counts reused. Not allowed with --record-gate,
 *                   which always reads every month fresh.
 *
 * Writes need `--confirm <tenant name>` exactly as in the identity METADATA
 * row; a `production`-tagged tenant also needs `--production` (owner only).
 *
 * Usage:
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/attendance-day-state-parity.ts \
 *     --tenant <tenantId> --region <region> --policy daily_presence|per_section_granular \
 *     [--table edforge-academics-basic] [--identity-table edforge-identity-basic] \
 *     [--school <schoolId>] [--from YYYY-MM] [--to YYYY-MM] [--checkpoint <file>] \
 *     [--apply | --record-gate] [--confirm <tenant name>] [--production] [--max-writes-per-sec 10] [--diagnose]
 *
 * Output: counts only (no student, school or tenant ids), safe to paste into
 * an issue. --diagnose adds a breakdown of DRIFT and POLICY_HISTORY by stored
 * and projected status, mark count, day-state, whether the row is older than
 * its newest mark (a lost derive), school (by ordinal) and month. Exit 0 parity passed, 2 unexplained drift or stale day-states
 * left, 1 error.
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, DeleteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { markAttendanceDay } from './attendance-day-mark';
import type { AttendancePolicy } from '@aibrains/shared-types';
import {
  dayStateMatchesMarks,
  isAttending,
  seedDayState,
  type DayState,
} from '../../server/application/microservices/academics/src/attendance-day/day-state';
import { CUTOVER_GATE_KEY } from '../../server/application/microservices/academics/src/attendance-day/cutover-gate';

export const BUCKETS = ['MATCH', 'DAY_STATE_STALE', 'DRIFT', 'POLICY_HISTORY', 'DIRECT_ONLY', 'DIRECT_WITH_SECTIONS', 'RESOLVED', 'SECTIONS_NO_DAY', 'ORPHAN_DERIVED'] as const;
export type Bucket = (typeof BUCKETS)[number];
export const REDERIVE_BY = 'attendance-parity-repair';
export const UNEXPLAINED: readonly Bucket[] = ['DAY_STATE_STALE', 'DRIFT'];
export const LEGACY: readonly Bucket[] = ['POLICY_HISTORY', 'DIRECT_ONLY', 'DIRECT_WITH_SECTIONS', 'RESOLVED', 'SECTIONS_NO_DAY', 'ORPHAN_DERIVED'];

export interface Mark {
  studentId: string;
  schoolId?: string;
  sectionId: string;
  date: string;
  status: string;
  reason?: string | null;
  educationalEnvironment?: string;
  createdAt?: string;
  updatedAt?: string;
  version?: number;
  isActive?: unknown;
}

export interface SchoolDayRow {
  entityKey?: string;
  version?: number;
  studentId: string;
  schoolId?: string;
  date: string;
  status: string;
  derivedFrom?: string;
  derivedAt?: string;
  updatedAt?: string;
  resolution?: unknown;
  isActive?: unknown;
}

export type StoredDayState = DayState & { entityKey: string };

export interface StudentDay {
  marks: Mark[];
  day?: StoredDayState;
  school?: SchoolDayRow;
}

export interface Classified {
  bucket: Bucket;
  multiAttending: boolean;
  hasDayState: boolean;
  /** The day-state to drop in read repair. */
  stale?: StoredDayState;
  /** A DRIFT row to re-derive in read repair: both policies agree on `status`. */
  rederive?: { entityKey: string; version: number; from: string; status: string };
  /** DRIFT and POLICY_HISTORY only: what --diagnose counts (no ids). */
  detail?: { stored: string; projected: string; marks: number; rowOlderThanMarks: boolean; schoolId: string };
}

const live = (r: { isActive?: unknown }) => r.isActive !== false && r.isActive !== 'false';

export function classify(d: StudentDay, policy: AttendancePolicy): Classified {
  const marks = d.marks.filter(live);
  const school = d.school && live(d.school) ? d.school : undefined;
  const multiAttending = new Set(marks.filter((m) => isAttending(m.status)).map((m) => m.sectionId)).size >= 2;
  const hasDayState = !!d.day;
  const base = { multiAttending, hasDayState };
  const asMarks = marks.map((m) => ({ sectionId: m.sectionId, status: m.status, reason: m.reason ?? undefined }));

  if (d.day && !dayStateMatchesMarks(d.day, asMarks)) return { ...base, bucket: 'DAY_STATE_STALE', stale: d.day };
  if (!marks.length) {
    if (!school) return { ...base, bucket: 'MATCH' };
    if (school.resolution) return { ...base, bucket: 'RESOLVED' };
    return { ...base, bucket: school.derivedFrom === 'section_attendance' ? 'ORPHAN_DERIVED' : 'DIRECT_ONLY' };
  }
  if (!school) return { ...base, bucket: 'SECTIONS_NO_DAY' };
  if (school.resolution) return { ...base, bucket: 'RESOLVED' };
  if (school.derivedFrom !== 'section_attendance') return { ...base, bucket: 'DIRECT_WITH_SECTIONS' };

  const schoolId = marks[0].schoolId ?? school.schoolId ?? '';
  const project = (p: AttendancePolicy) => seedDayState(
    { schoolId, studentId: marks[0].studentId, date: marks[0].date },
    p,
    marks.map((m) => ({ sectionId: m.sectionId, status: m.status, reason: m.reason ?? undefined, environment: m.educationalEnvironment, createdAt: m.createdAt, version: m.version })),
  ).schoolDay;
  const projected = d.day?.schoolDay ?? project(policy);
  if (projected?.status === school.status) return { ...base, bucket: 'MATCH' };
  const newestMark = marks.map((m) => m.updatedAt ?? m.createdAt ?? '').sort().pop() ?? '';
  const rowAt = school.derivedAt ?? school.updatedAt ?? '';
  const detail = { stored: school.status, projected: projected?.status ?? 'none', marks: marks.length, rowOlderThanMarks: !!rowAt && rowAt < newestMark, schoolId };
  const other: AttendancePolicy = policy === 'daily_presence' ? 'per_section_granular' : 'daily_presence';
  const otherStatus = project(other)?.status;
  if (!d.day && otherStatus === school.status) return { ...base, bucket: 'POLICY_HISTORY', detail };
  const agreed = !d.day && projected?.status && otherStatus === projected.status ? projected.status : undefined;
  const rederive = agreed && school.entityKey && typeof school.version === 'number'
    ? { entityKey: school.entityKey, version: school.version, from: school.status, status: agreed }
    : undefined;
  return { ...base, bucket: 'DRIFT', detail, rederive };
}

export interface Counts {
  studentDays: number;
  buckets: Record<Bucket, number>;
  multiAttending: number;
  withDayState: number;
  repaired: number;
  repairLost: number;
  rederived: number;
  rederiveLost: number;
  /** --diagnose: DRIFT and POLICY_HISTORY counted by shape, ids left out. */
  diagnosis: Record<string, number>;
}

export function emptyCounts(): Counts {
  return { studentDays: 0, buckets: Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Record<Bucket, number>, multiAttending: 0, withDayState: 0, repaired: 0, repairLost: 0, rederived: 0, rederiveLost: 0, diagnosis: {} };
}

/** The --diagnose key of one DRIFT or POLICY_HISTORY day; the school is an ordinal, never its id. */
export function diagnosisKey(c: Classified, hasDayState: boolean, schoolOrdinal: number, month: string): string | undefined {
  if (!c.detail) return undefined;
  const d = c.detail;
  return `${c.bucket} stored=${d.stored} projected=${d.projected} marks=${Math.min(d.marks, 3)}${d.marks > 3 ? '+' : ''} day-state=${hasDayState ? 'yes' : 'no'} row-older-than-marks=${d.rowOlderThanMarks ? 'yes' : 'no'} school=#${schoolOrdinal} month=${month}${c.bucket === 'DRIFT' ? ` repairable=${c.rederive ? 'yes' : 'no'}` : ''}`;
}

export function addCounts(a: Counts, b: Counts): Counts {
  const out = emptyCounts();
  out.studentDays = a.studentDays + b.studentDays;
  for (const k of BUCKETS) out.buckets[k] = a.buckets[k] + b.buckets[k];
  out.multiAttending = a.multiAttending + b.multiAttending;
  out.withDayState = a.withDayState + b.withDayState;
  out.repaired = a.repaired + b.repaired;
  out.repairLost = a.repairLost + b.repairLost;
  out.rederived = (a.rederived ?? 0) + (b.rederived ?? 0);
  out.rederiveLost = (a.rederiveLost ?? 0) + (b.rederiveLost ?? 0);
  for (const src of [a.diagnosis ?? {}, b.diagnosis ?? {}]) for (const [k, n] of Object.entries(src)) out.diagnosis[k] = (out.diagnosis[k] ?? 0) + n;
  return out;
}

/** A repair run that dropped stale day-states still fails: run again to read the repaired days fresh. */
export function parityPassed(c: Counts): boolean {
  return c.buckets.DRIFT === 0 && c.buckets.DAY_STATE_STALE === 0;
}

export function render(c: Counts): string {
  return [
    `student-days ${c.studentDays}`,
    ...BUCKETS.map((b) => `${b} ${c.buckets[b]}${LEGACY.includes(b) ? ' (legacy, kept)' : UNEXPLAINED.includes(b) ? ' (unexplained)' : ''}`),
    `MULTI_ATTENDING ${c.multiAttending} (legacy, kept)`,
    `with-day-state ${c.withDayState} (the rest are seeded on their next save)`,
    `stale-day-states-dropped ${c.repaired}`,
    `stale-day-states-changed-meanwhile ${c.repairLost}`,
    `drift-rows-rederived ${c.rederived ?? 0}`,
    `drift-rows-changed-meanwhile ${c.rederiveLost ?? 0}`,
    `parity ${parityPassed(c) ? 'PASSED' : 'FAILED'}`,
    ...Object.entries(c.diagnosis ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `diagnose ${k}: ${n}`),
  ].join('\n');
}

/** Groups one month's rows into student-days (one student, one date: the day-state's own key). */
export function groupDays(marks: Mark[], days: StoredDayState[], schoolDays: SchoolDayRow[]): StudentDay[] {
  const by = new Map<string, StudentDay>();
  const slot = (date: string, studentId: string) => {
    const k = `${date}|${studentId}`;
    return by.get(k) ?? by.set(k, { marks: [] }).get(k)!;
  };
  for (const m of marks) slot(m.date, m.studentId).marks.push(m);
  for (const d of days) slot(d.date, d.studentId).day = d;
  for (const s of schoolDays) slot(s.date, s.studentId).school = s;
  return [...by.values()];
}

export function inSchool(d: StudentDay, school?: string): boolean {
  if (!school) return true;
  return [d.day?.schoolId, d.school?.schoolId, ...d.marks.map((m) => m.schoolId)].some((s) => s === school);
}

export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}

export interface Args {
  table: string;
  identityTable: string;
  region: string;
  tenant: string;
  policy: AttendancePolicy;
  school?: string;
  from?: string;
  to?: string;
  checkpoint?: string;
  apply: boolean;
  recordGate: boolean;
  confirm?: string;
  production: boolean;
  maxWritesPerSec: number;
  diagnose: boolean;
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
  const policy = get('--policy');
  if (!region) throw new Error('Missing required arg: --region');
  if (!tenant) throw new Error('Missing required arg: --tenant (one tenant per run)');
  if (policy !== 'daily_presence' && policy !== 'per_section_granular') throw new Error('--policy must be daily_presence or per_section_granular');
  const from = get('--from');
  const to = get('--to');
  for (const m of [from, to]) if (m && !/^\d{4}-\d{2}$/.test(m)) throw new Error('--from/--to must be YYYY-MM');
  const apply = argv.includes('--apply');
  const recordGate = argv.includes('--record-gate');
  if (apply && recordGate) throw new Error('--apply and --record-gate are separate runs: repair first, then record the gate on a clean pass');
  const school = get('--school');
  const checkpoint = get('--checkpoint');
  if (recordGate && (school || from || to)) throw new Error('--record-gate needs a full pass: drop --school, --from and --to');
  if (recordGate && checkpoint) throw new Error('--record-gate reads every month fresh: drop --checkpoint');
  const confirm = get('--confirm');
  if ((apply || recordGate) && !confirm) throw new Error('--apply and --record-gate need --confirm <tenant name>');
  const rate = Number(get('--max-writes-per-sec') ?? '10');
  if (!Number.isFinite(rate) || rate <= 0 || rate > 100) throw new Error('--max-writes-per-sec must be 1 to 100');
  return {
    table: get('--table') ?? 'edforge-academics-basic',
    identityTable: get('--identity-table') ?? 'edforge-identity-basic',
    region, tenant, policy, school, from, to, checkpoint, apply, recordGate, confirm,
    production: argv.includes('--production'),
    maxWritesPerSec: rate,
    diagnose: argv.includes('--diagnose'),
  };
}

export function assertTenant(metadata: { name?: string; tenantTag?: string } | undefined, args: Pick<Args, 'apply' | 'recordGate' | 'confirm' | 'production'>): void {
  if (!metadata) throw new Error('Refusing: the tenant has no identity METADATA row');
  if (!metadata.tenantTag) throw new Error('Refusing: the tenant has no tenantTag');
  if (!args.apply && !args.recordGate) return;
  if (args.confirm !== metadata.name) throw new Error('Refusing to write: --confirm must be the tenant name exactly');
  if (metadata.tenantTag === 'production' && !args.production) throw new Error('Refusing to write: a production tenant also needs --production');
}

interface Checkpoint {
  tenant: string;
  policy: AttendancePolicy;
  done: Record<string, Counts>;
}

export function loadCheckpoint(path: string | undefined, args: Pick<Args, 'tenant' | 'policy'>): Checkpoint {
  const fresh: Checkpoint = { tenant: args.tenant, policy: args.policy, done: {} };
  if (!path || !existsSync(path)) return fresh;
  const cp = JSON.parse(readFileSync(path, 'utf8')) as Checkpoint;
  if (cp.tenant !== args.tenant || cp.policy !== args.policy) throw new Error('The checkpoint belongs to another tenant or policy');
  return cp;
}

async function queryPrefix<T>(doc: DynamoDBDocumentClient, args: Args, prefix: string): Promise<T[]> {
  const out: T[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: args.table,
      KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
      ExpressionAttributeValues: { ':t': args.tenant, ':p': prefix },
      ConsistentRead: true,
      ExclusiveStartKey: startKey,
    }));
    out.push(...((page.Items ?? []) as T[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return out;
}

/** The earliest month with a mark, a day-state or a school-day row (keys sort by date). */
async function firstMonth(doc: DynamoDBDocumentClient, args: Args): Promise<string | undefined> {
  const firsts = await Promise.all(['SEC_ATTEND#', 'ATTEND_DAY#', 'SCH_ATTEND#'].map(async (p) => {
    const page = await doc.send(new QueryCommand({
      TableName: args.table,
      KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
      ExpressionAttributeValues: { ':t': args.tenant, ':p': p },
      ProjectionExpression: '#d', ExpressionAttributeNames: { '#d': 'date' },
      Limit: 1,
    }));
    return (page.Items?.[0] as { date?: string } | undefined)?.date?.slice(0, 7);
  }));
  return firsts.filter((m): m is string => !!m && /^\d{4}-\d{2}$/.test(m)).sort()[0];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const schoolOrdinals = new Map<string, number>();
const ordinalOf = (schoolId: string) => schoolOrdinals.get(schoolId) ?? schoolOrdinals.set(schoolId, schoolOrdinals.size + 1).get(schoolId)!;

async function runMonth(doc: DynamoDBDocumentClient, args: Args, month: string): Promise<Counts> {
  const [marks, days, schoolDays] = await Promise.all([
    queryPrefix<Mark>(doc, args, `SEC_ATTEND#${month}-`),
    queryPrefix<StoredDayState>(doc, args, `ATTEND_DAY#${month}-`),
    queryPrefix<SchoolDayRow>(doc, args, `SCH_ATTEND#${month}-`),
  ]);
  const counts = emptyCounts();
  for (const d of groupDays(marks, days, schoolDays)) {
    if (!inSchool(d, args.school)) continue;
    const c = classify(d, args.policy);
    counts.studentDays++;
    counts.buckets[c.bucket]++;
    if (c.multiAttending) counts.multiAttending++;
    if (c.hasDayState) counts.withDayState++;
    const key = args.diagnose && c.detail ? diagnosisKey(c, c.hasDayState, ordinalOf(c.detail.schoolId), month) : undefined;
    if (key) counts.diagnosis[key] = (counts.diagnosis[key] ?? 0) + 1;
    if (args.apply && c.stale) {
      try {
        await doc.send(new DeleteCommand({
          TableName: args.table, Key: { tenantId: args.tenant, entityKey: c.stale.entityKey },
          ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': c.stale.version },
        }));
        counts.repaired++;
      } catch (e) {
        if ((e as { name?: string })?.name !== 'ConditionalCheckFailedException') throw e;
        counts.repairLost++;
      }
      await sleep(1000 / args.maxWritesPerSec);
    }
    if (args.apply && c.rederive) {
      const now = new Date().toISOString();
      try {
        const date = /^SCH_ATTEND#(\d{4}-\d{2}-\d{2})#/.exec(c.rederive.entityKey)?.[1];
        if (date) await markAttendanceDay(doc, args.table, args.tenant, date);
        await doc.send(new UpdateCommand({
          TableName: args.table, Key: { tenantId: args.tenant, entityKey: c.rederive.entityKey },
          UpdateExpression: 'SET #s = :s, derivedAt = :now, updatedAt = :now, updatedBy = :by, #v = #v + :one',
          ConditionExpression: '#v = :v AND #s = :from AND derivedFrom = :derived',
          ExpressionAttributeNames: { '#s': 'status', '#v': 'version' },
          ExpressionAttributeValues: { ':s': c.rederive.status, ':now': now, ':by': REDERIVE_BY, ':one': 1, ':v': c.rederive.version, ':from': c.rederive.from, ':derived': 'section_attendance' },
        }));
        counts.rederived++;
      } catch (e) {
        if ((e as { name?: string })?.name !== 'ConditionalCheckFailedException') throw e;
        counts.rederiveLost++;
      }
      await sleep(1000 / args.maxWritesPerSec);
    }
  }
  return counts;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }), { marshallOptions: { removeUndefinedValues: true } });
  const meta = await doc.send(new GetCommand({ TableName: args.identityTable, Key: { tenantId: args.tenant, entityKey: 'METADATA' } }));
  assertTenant(meta.Item as { name?: string; tenantTag?: string } | undefined, args);

  const start = args.from ?? (await firstMonth(doc, args));
  const now = new Date().toISOString().slice(0, 7);
  const months = start ? monthsBetween(start, args.to ?? now) : [];
  const cp = loadCheckpoint(args.checkpoint, args);
  let total = emptyCounts();
  for (const month of months) {
    const done = cp.done[month];
    const counts = done ?? (await runMonth(doc, args, month));
    total = addCounts(total, counts);
    if (!done && args.checkpoint && month < now) {
      cp.done[month] = counts;
      writeFileSync(args.checkpoint, JSON.stringify(cp, null, 2));
    }
    process.stderr.write(`[attendance-parity] ${month} ${done ? 'from checkpoint' : 'read'}: ${counts.studentDays} student-days\n`);
  }
  console.log(render(total));

  const passed = parityPassed(total);
  if (args.recordGate) {
    if (!passed) {
      process.stderr.write('[attendance-parity] gate NOT recorded: run --apply to drop stale day-states and re-derive DRIFT first\n');
    } else {
      await doc.send(new PutCommand({
        TableName: args.table,
        Item: {
          tenantId: args.tenant, entityKey: CUTOVER_GATE_KEY, entityType: 'ATTEND_CUTOVER',
          parityAt: new Date().toISOString(), policy: args.policy, studentDays: total.studentDays,
          legacyBuckets: Object.fromEntries(LEGACY.map((b) => [b, total.buckets[b]])),
        },
      }));
      process.stderr.write('[attendance-parity] gate recorded: acadDayState now takes effect for this tenant when it is on\n');
    }
  } else if (!args.apply && (total.buckets.DAY_STATE_STALE || total.buckets.DRIFT)) {
    process.stderr.write('[attendance-parity] dry run: add --apply --confirm <tenant name> to drop the stale day-states and re-derive drift rows both policies agree on\n');
  }
  process.exit(passed ? 0 : 2);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[attendance-parity] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
