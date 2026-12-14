/**
 * ATT-S0.04 (#1656) — disposable attendance fixtures for a test tenant.
 *
 * Every row carries `fixtureNamespace` and every id is derived from the
 * namespace, so seeding twice writes the same keys (`attribute_not_exists`
 * skips them) and cleanup deletes only rows whose `fixtureNamespace` matches.
 * It never needs pilot data or a hand edit of DynamoDB.
 *
 * Categories (docs/decisions/attendance-metric-contract.md, F1 and F6):
 * five students over five days, every enrollment status and span, a
 * canonical-only test flag, an orphan record, an out-of-span record, a
 * 120-student classroom over every day (>100 per date, >1,000 rows), two
 * classrooms sharing students with multi-attending history, and a direct
 * school-day row.
 *
 * Dry run is the default:
 *   cd server/application && TENANT_ID=… SCHOOL_ID=… ACADEMIC_YEAR_ID=… FIXTURE_NS=att-qa \
 *     FROM=2026-04-12 TO=2026-04-16 npx ts-node -r tsconfig-paths/register test/fixtures/attendance-fixtures.ts [--apply | --cleanup]
 * The tenant must carry an internal-dev tenantTag; anything else is refused.
 */
import { createHash } from 'crypto';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { createSchoolAttendanceEntity } from '../../microservices/academics/src/common/entities/school-attendance.entity';
import { EntityKeyBuilder, GSIKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';

export const FIXTURE_TENANT_TAGS: ReadonlySet<string> = new Set(['internal-dev', 'internal-dev-rehearsal']);

/** Refuses a tenant that cannot be shown to be a test tenant. */
export function assertFixtureTenant(metadata: { tenantTag?: string } | undefined): void {
  if (!metadata) throw new Error('Refusing: the tenant has no identity METADATA row');
  if (!metadata.tenantTag) throw new Error('Refusing: the tenant has no tenantTag, so it cannot be shown not to be production');
  if (!FIXTURE_TENANT_TAGS.has(metadata.tenantTag)) throw new Error(`Refusing: tenantTag '${metadata.tenantTag}' is not a test tenant`);
}

export function assertNamespace(ns: string | undefined): string {
  if (!ns || !/^[a-z0-9-]{3,32}$/.test(ns)) throw new Error('FIXTURE_NS must be 3-32 characters of a-z, 0-9 and -');
  return ns;
}

/** A uuid-shaped id that depends only on the namespace and the role of the row. */
export function fixtureId(ns: string, ...parts: Array<string | number>): string {
  const h = createHash('sha1').update([ns, ...parts].join('#')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface FixtureInput {
  tenantId: string;
  schoolId: string;
  academicYearId: string;
  namespace: string;
  /** The school days to mark, ascending. */
  days: string[];
}

type Row = Record<string, unknown> & { tenantId: string; entityKey: string };

const AUDIT = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdBy: 'fixture', updatedBy: 'fixture', version: 1 };

export function buildAttendanceFixtures(input: FixtureInput): { rows: Row[]; counts: Record<string, number> } {
  const { tenantId, schoolId, academicYearId, namespace: ns, days } = input;
  if (days.length < 3) throw new Error('Fixtures need at least three school days');
  const tag = { fixtureNamespace: ns };
  const rows: Row[] = [];
  const student = (key: string, extra: Record<string, unknown> = {}) => {
    const studentId = fixtureId(ns, 'student', key);
    rows.push({ tenantId, entityKey: EntityKeyBuilder.student(studentId), entityType: 'STUDENT', studentId, firstName: 'FX', lastName: `${ns} ${key}`, ...extra, ...tag });
    return studentId;
  };
  const enroll = (studentId: string, key: string, data: Record<string, unknown>) => {
    const entry = (data.entryDate as string) ?? days[0];
    rows.push({ ...createEnrollmentEntity(tenantId, fixtureId(ns, 'enrollment', key), studentId, schoolId, academicYearId, {
      gradeLevel: '1', status: 'enrolled', enrollmentType: 'new', entryDate: entry, enrollmentDate: entry, startDate: entry, ...AUDIT, ...data,
    } as never), ...tag } as unknown as Row);
  };
  const mark = (studentId: string, date: string, status: string, extra: Record<string, unknown> = {}) => {
    rows.push({ ...createSchoolAttendanceEntity(tenantId, fixtureId(ns, 'sch', studentId, date), studentId, schoolId, date, {
      status, academicYearId, ...AUDIT, ...extra,
    } as never), ...tag } as unknown as Row);
  };
  const sectionMark = (sectionId: string, studentId: string, date: string, status: string, at: string) => {
    rows.push({
      tenantId, entityKey: EntityKeyBuilder.sectionAttendance(date, sectionId, studentId), entityType: 'SECTION_ATTENDANCE',
      sectionAttendanceId: fixtureId(ns, 'sec', sectionId, studentId, date), sectionId, studentId, schoolId, date, status, academicYearId,
      gsi3pk: GSIKeyBuilder.attendanceDate(tenantId, schoolId, date), gsi3sk: `SEC_ATTEND#${sectionId}#${studentId}`,
      ...AUDIT, createdAt: at, ...tag,
    });
  };

  // F1: five students over the first five days (fewer days: as many as given).
  const f1 = [
    ['present', 'present', 'present', 'present', 'present'],
    ['present', 'absent', 'present', 'absent', 'present'],
    ['present', 'half_day', 'half_day', 'present', 'excused'],
    ['present', 'tardy', 'early_departure', null, null],
    [null, null, null, null, null],
  ];
  f1.forEach((marks, i) => {
    const id = student(`f1-${i + 1}`);
    enroll(id, `f1-${i + 1}`, {});
    marks.forEach((status, d) => { if (status && days[d]) mark(id, days[d], status); });
  });

  // F6: every enrollment status and span.
  const mid = days[Math.floor(days.length / 2)];
  const last = days[days.length - 1];
  const f6: Array<[string, Record<string, unknown>, Record<string, unknown>?]> = [
    ['withdrawn', { status: 'withdrawn', exitWithdrawDate: days[1] }],
    ['pending', { status: 'pending' }],
    ['provisional', { status: 'provisional' }],
    ['suspended', { status: 'suspended' }],
    ['expelled', { status: 'expelled', exitWithdrawDate: days[0] }],
    ['transferred-in', { status: 'transferred', entryDate: mid, exitWithdrawDate: last }],
    ['graduated', { status: 'graduated', exitWithdrawDate: last }],
    ['undated-exit', { status: 'withdrawn' }],
    ['assoc-test', { isTestRecord: true }],
    ['canonical-test', {}, { isTestRecord: true }],
  ];
  for (const [key, data, studentExtra] of f6) {
    const id = student(`f6-${key}`, studentExtra);
    enroll(id, `f6-${key}`, data);
    for (const d of days) mark(id, d, 'present');
  }
  // An orphan: a record for a student with no association this year.
  mark(student('orphan'), days[0], 'present');
  // A direct school-day row with no section mark.
  const direct = student('direct');
  enroll(direct, 'direct', {});
  mark(direct, days[0], 'present', { derivedFrom: 'direct' });

  // A 120-student classroom, every day; two classrooms share five students (both attending: multi-attending history).
  const big = fixtureId(ns, 'section', 'big');
  const shared = fixtureId(ns, 'section', 'shared');
  for (const [sectionId, key] of [[big, 'big'], [shared, 'shared']] as const) {
    rows.push({
      tenantId, entityKey: EntityKeyBuilder.section(schoolId, sectionId), entityType: 'SECTION', sectionId, schoolId, academicYearId,
      courseId: fixtureId(ns, 'course'), sectionName: `FX ${ns} ${key}`, isActive: true, status: 'open', currentEnrollment: key === 'big' ? 120 : 5,
      gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId), gsi1sk: `SECTION#${sectionId}`, ...AUDIT, ...tag,
    });
  }
  for (let n = 0; n < 120; n++) {
    const id = student(`big-${n}`);
    enroll(id, `big-${n}`, {});
    rows.push({
      tenantId, entityKey: `SEC_ENROLL#${big}#${id}`, entityType: 'SECTION_ENROLLMENT', sectionId: big, studentId: id, isActive: true,
      gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId), gsi1sk: `SEC_ENROLL#${big}#${id}`, ...tag,
    });
    for (const d of days) {
      const status = n % 10 === 0 ? 'absent' : 'present';
      sectionMark(big, id, d, status, `${d}T03:00:00.000Z`);
      mark(id, d, status, { derivedFrom: 'section_attendance' });
      if (n >= 1 && n <= 5) sectionMark(shared, id, d, 'present', `${d}T05:00:00.000Z`);
    }
  }

  const counts: Record<string, number> = {};
  for (const r of rows) counts[String(r.entityType)] = (counts[String(r.entityType)] ?? 0) + 1;
  return { rows, counts };
}

async function main(): Promise<void> {
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand } = await import('@aws-sdk/lib-dynamodb');
  const env = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
  const apply = process.argv.includes('--apply');
  const cleanup = process.argv.includes('--cleanup');
  const tenantId = env('TENANT_ID');
  const ns = assertNamespace(process.env.FIXTURE_NS);
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const metadata = (await doc.send(new GetCommand({
    TableName: process.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic', Key: { tenantId, entityKey: 'METADATA' }, ConsistentRead: true,
  }))).Item as { tenantTag?: string } | undefined;
  assertFixtureTenant(metadata);
  const from = env('FROM');
  const to = env('TO');
  const days: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() !== 6) days.push(d.toISOString().slice(0, 10));
  }
  const { rows, counts } = buildAttendanceFixtures({ tenantId, schoolId: env('SCHOOL_ID'), academicYearId: env('ACADEMIC_YEAR_ID'), namespace: ns, days });
  console.log(JSON.stringify({ namespace: ns, mode: apply ? 'apply' : cleanup ? 'cleanup' : 'dry-run', rows: rows.length, counts }));
  if (!apply && !cleanup) return;
  const table = process.env.TABLE_NAME || 'edforge-academics-basic';
  let done = 0;
  let skipped = 0;
  for (const r of rows) {
    try {
      if (apply) await doc.send(new PutCommand({ TableName: table, Item: r, ConditionExpression: 'attribute_not_exists(entityKey)' }));
      else await doc.send(new DeleteCommand({
        TableName: table, Key: { tenantId: r.tenantId, entityKey: r.entityKey },
        ConditionExpression: 'fixtureNamespace = :ns', ExpressionAttributeValues: { ':ns': ns },
      }));
      done++;
    } catch (e) {
      if ((e as { name?: string }).name !== 'ConditionalCheckFailedException') throw e;
      skipped++;
    }
  }
  console.log(JSON.stringify({ done, skipped }));
}

if (require.main === module) {
  main().catch((e) => { console.error((e as Error).message); process.exit(1); });
}
