/**
 * ACAD-1.B10 (#1247.4/.5): attendance rates follow the school's counting
 * policy, and the chronic-absence list judges every enrolled student (no
 * 500-enrollment cap) against chronicThresholdPct over recorded school days,
 * paged, with the full total. AttendanceService over DynamoDB Local.
 */
import { randomUUID } from 'crypto';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { attendanceAlertsResponseSchema, attendanceCountingPolicySchema, chronicAbsenceResponseSchema } from '@aibrains/shared-types';
import { decodeOffset } from '@app/common-utils';
import { AttendanceService } from '../../microservices/academics/src/attendance/attendance.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { GSIKeyBuilder } from '../../microservices/academics/src/common/entities/base.entity';
import { createCoreTable, deleteCoreTable, documentClient, localDynamoDB, uniqueTableName } from './core/tables';

describe('attendance policy rates and the chronic list (DynamoDB Local, ACAD-1.B10)', () => {
  const table = uniqueTableName('attendance-chronic');
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const year = randomUUID();
  const oldTable = process.env.TABLE_NAME;
  const dates = Array.from({ length: 12 }, (_, i) => `2026-11-${String(i + 2).padStart(2, '0')}`);
  const student = (i: number) => `student-${String(i).padStart(3, '0')}`;

  /** Per-student statuses over the 12 days; everyone else is present every day. */
  const patterns: Record<number, string[]> = {
    510: [...Array(10).fill('present'), 'absent', 'absent'],
    511: [...Array(10).fill('present'), 'excused', 'excused'],
    512: [...Array(9).fill('present'), 'half_day', 'half_day', 'half_day'],
    513: [...Array(11).fill('present'), 'absent'],
    514: Array(5).fill('absent'),
    519: [...Array(6).fill('present'), ...Array(6).fill('absent')],
  };

  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < 520; i++) {
    rows.push({
      tenantId, entityKey: `ENROLLMENT#${student(i)}#${year}`, entityType: 'ENROLLMENT', studentId: student(i), schoolId,
      academicYearId: year, status: 'enrolled', gradeLevel: '5',
      gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId), gsi1sk: `ENROLLMENT#${year}#${student(i)}`,
    });
    const statuses = patterns[i] ?? Array(12).fill('present');
    statuses.forEach((status, d) => rows.push({
      tenantId, entityKey: `SCH_ATTEND#${dates[d]}#${student(i)}`, studentId: student(i), schoolId, date: dates[d], status,
      gsi3pk: GSIKeyBuilder.attendanceDate(tenantId, schoolId, dates[d]), gsi3sk: `SCH_ATTEND#${student(i)}`,
    }));
  }

  function service(policy = attendanceCountingPolicySchema.parse({})) {
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope = {
      resolveScope: async () => ({ type: 'school', schoolId }),
      filterByStudentScope: (_s: unknown, items: unknown[]) => items,
    };
    const resolver = { resolveEffectivePolicy: async () => ({ countingPolicy: policy }) };
    return new AttendanceService(ddb, {} as never, {} as never, dataScope as never, resolver as never);
  }
  const ctx = (userId: string) => ({ tenantId, userId, email: '', role: 'TenantAdmin', jwtToken: '' });
  const first = dates[0];
  const last = dates[dates.length - 1];

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map(Item => ({ PutRequest: { Item } })) } }));
    }
  }, 120_000);

  afterAll(async () => {
    process.env.TABLE_NAME = oldTable;
    await deleteCoreTable(raw, table);
    raw.destroy();
  });

  it('lists every chronically absent student, worst first, with the full total and the too-new count', async () => {
    const svc = service();
    const page1 = await svc.getChronicAbsence(schoolId, year, first, last, ctx('chronic-1'), { limit: 3, offset: 0 });
    expect(page1).toMatchObject({ total: 4, tooNewCount: 1, chronicThresholdPct: 10, minimumRecordedDays: 10, hasMore: true });
    expect(page1.items.map(i => i.studentId)).toEqual([student(519), student(510), student(511)]);
    expect(page1.items[0]).toMatchObject({ attendanceRate: 50, recordedDays: 12, absentDays: 6, gradeLevel: '5' });

    const page2 = await svc.getChronicAbsence(schoolId, year, first, last, ctx('chronic-1'),
      { limit: 3, offset: decodeOffset(page1.lastEvaluatedKey, 'offset') });
    expect(page2).toMatchObject({ total: 4, hasMore: false });
    expect(page2.items.map(i => i.studentId)).toEqual([student(512)]);
    expect(page2.lastEvaluatedKey).toBeUndefined();
  });

  it('a page past the end is empty and keeps the total', async () => {
    const page = await service().getChronicAbsence(schoolId, year, first, last, ctx('chronic-2'), { limit: 10, offset: 40 });
    expect(page).toMatchObject({ items: [], total: 4, hasMore: false });
  });

  it('uses the school policy threshold', async () => {
    const page = await service(attendanceCountingPolicySchema.parse({ chronicThresholdPct: 20 }))
      .getChronicAbsence(schoolId, year, first, last, ctx('chronic-3'), { limit: 10, offset: 0 });
    expect(page.items.map(i => i.studentId)).toEqual([student(519)]);
    expect(page.total).toBe(1);
  });

  it('alerts weigh a half day as half, read past 500 enrollments, and default to the policy threshold', async () => {
    const { alerts, totalAtRiskCount } = await service().getAttendanceAlerts(schoolId, year, undefined, first, last, ctx('alerts-1'));
    expect(totalAtRiskCount).toBe(5);
    expect(alerts.map(a => [a.studentId, a.attendanceRate])).toEqual([
      [student(514), 0], [student(519), 50], [student(510), 83.3], [student(511), 83.3], [student(512), 87.5],
    ]);
  });

  it('alerts count excused as present when the school policy says so', async () => {
    const { alerts } = await service(attendanceCountingPolicySchema.parse({ excusedTreatment: 'present_for_rate' }))
      .getAttendanceAlerts(schoolId, year, undefined, first, last, ctx('alerts-2'));
    expect(alerts.map(a => a.studentId)).not.toContain(student(511));
  });

  it('the chronic list and the alerts match their shared-types contracts', async () => {
    const svc = service();
    const page = await svc.getChronicAbsence(schoolId, year, first, last, ctx('contract'), { limit: 3, offset: 0 });
    expect(page.hasMore).toBe(true);
    expect(chronicAbsenceResponseSchema.strict().parse(page)).toEqual(page);
    const alerts = await svc.getAttendanceAlerts(schoolId, year, undefined, first, last, ctx('contract'));
    expect(attendanceAlertsResponseSchema.strict().parse(alerts)).toEqual(alerts);
  });
});

describe('attendance alerts return every student under the threshold (DynamoDB Local, ACAD-1.B11)', () => {
  const table = uniqueTableName('attendance-alerts');
  const raw = localDynamoDB();
  const client = documentClient(raw);
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const year = randomUUID();
  const oldTable = process.env.TABLE_NAME;
  const dates = Array.from({ length: 10 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`);
  const student = (i: number) => `pupil-${String(i).padStart(3, '0')}`;
  const ctx = (userId: string) => ({ tenantId, userId, email: '', role: 'TenantAdmin', jwtToken: '' });

  // 30 students under 90% (absent on 2–6 of 10 days; 6 at each level), 20 at 100%.
  const absences = (i: number) => (i < 30 ? 2 + (i % 5) : 0);
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < 50; i++) {
    rows.push({
      tenantId, entityKey: `ENROLLMENT#${student(i)}#${year}`, entityType: 'ENROLLMENT', studentId: student(i), schoolId,
      academicYearId: year, status: 'enrolled', gradeLevel: i < 25 ? '6' : '7',
      gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId), gsi1sk: `ENROLLMENT#${year}#${student(i)}`,
    });
    dates.forEach((date, d) => rows.push({
      tenantId, entityKey: `SCH_ATTEND#${date}#${student(i)}`, studentId: student(i), schoolId, date,
      status: d < absences(i) ? 'absent' : 'present',
      gsi3pk: GSIKeyBuilder.attendanceDate(tenantId, schoolId, date), gsi3sk: `SCH_ATTEND#${student(i)}`,
    }));
  }
  // A second enrollment row for the same student must not count them twice.
  rows.push({ ...rows[0], entityKey: `ENROLLMENT#${student(0)}#${year}#again`, gsi1sk: `ENROLLMENT#${year}#${student(0)}#again` });

  function service(scope: { type: string; studentIds?: string[] }) {
    const ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(client);
    const dataScope = {
      resolveScope: async () => ({ schoolId, ...scope }),
      filterByStudentScope: (s: typeof scope, items: Array<{ studentId: string }>) =>
        s.type === 'school' ? items : items.filter(e => s.studentIds?.includes(e.studentId)),
    };
    return new AttendanceService(ddb, {} as never, {} as never, dataScope as never);
  }

  beforeAll(async () => {
    await createCoreTable(raw, table);
    process.env.TABLE_NAME = table;
    for (let i = 0; i < rows.length; i += 25) {
      await client.send(new BatchWriteCommand({ RequestItems: { [table]: rows.slice(i, i + 25).map(Item => ({ PutRequest: { Item } })) } }));
    }
  }, 120_000);

  afterAll(async () => {
    process.env.TABLE_NAME = oldTable;
    await deleteCoreTable(raw, table);
    raw.destroy();
  });

  async function everyPage(svc: AttendanceService, limit: number, userId: string) {
    const pages = [];
    let offset = 0;
    for (;;) {
      const page = await svc.getAttendanceAlerts(schoolId, year, undefined, dates[0], dates[9], ctx(userId), { limit, offset });
      pages.push(page);
      if (!page.hasMore) break;
      offset = decodeOffset(page.lastEvaluatedKey, 'offset');
    }
    return pages;
  }

  it('the default page is the worst 20 with the full total, and later pages reach everyone once', async () => {
    const pages = await everyPage(service({ type: 'school' }), 20, 'alerts-paged');
    expect(pages.map(p => p.alerts.length)).toEqual([20, 10]);
    expect(pages.every(p => p.totalAtRiskCount === 30)).toBe(true);
    const ids = pages.flatMap(p => p.alerts.map(a => a.studentId));
    expect(new Set(ids).size).toBe(30);
    const rates = pages.flatMap(p => p.alerts.map(a => a.attendanceRate));
    expect(rates).toEqual([...rates].sort((a, b) => a - b));
    expect(pages[1].lastEvaluatedKey).toBeUndefined();
    for (const page of pages) expect(attendanceAlertsResponseSchema.strict().parse(page)).toEqual(page);
  });

  it('small pages walk the same list in the same order', async () => {
    const svc = service({ type: 'school' });
    const big = (await everyPage(svc, 200, 'alerts-big')).flatMap(p => p.alerts.map(a => a.studentId));
    const small = (await everyPage(svc, 7, 'alerts-small')).flatMap(p => p.alerts.map(a => a.studentId));
    expect(small).toEqual(big);
  });

  it('a page past the end is empty and keeps the total', async () => {
    const page = await service({ type: 'school' }).getAttendanceAlerts(schoolId, year, undefined, dates[0], dates[9], ctx('alerts-end'), { limit: 20, offset: 60 });
    expect(page).toMatchObject({ alerts: [], totalAtRiskCount: 30, hasMore: false });
  });

  it('a teacher pages only the students in their classrooms', async () => {
    const studentIds = [student(1), student(2), student(40)];
    const pages = await everyPage(service({ type: 'section', studentIds }), 1, 'alerts-teacher');
    expect(pages.flatMap(p => p.alerts.map(a => a.studentId)).sort()).toEqual([student(1), student(2)]);
    expect(pages[0].totalAtRiskCount).toBe(2);
  });
});
