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
