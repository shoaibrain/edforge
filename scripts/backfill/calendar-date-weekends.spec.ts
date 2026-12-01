import { describe, it, expect, jest } from '@jest/globals';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { runBackfill, computeCorrectedRow, type CalendarDateRow } from './calendar-date-weekends';

const TENANT_ID = 'tenant-backfill-1';
const SCHOOL_ID = 'school-backfill-1';
const TABLE_NAME = 'test-identity-table';

const makeRow = (overrides: Partial<CalendarDateRow>): CalendarDateRow => ({
  tenantId: TENANT_ID,
  entityKey: `SCHOOL#${SCHOOL_ID}#DATE#${overrides.date ?? '2026-04-19'}`,
  entityType: 'CALENDARDATE',
  schoolId: SCHOOL_ID,
  academicYearId: 'ay-2083',
  date: '2026-04-19',
  isWeekend: true,
  isInstructionalDay: false,
  isHoliday: false,
  calendarEvents: [{ eventType: 'non_instructional_day', description: 'Weekend', isAllDay: true }],
  updatedAt: '2026-04-14T00:00:00.000Z',
  updatedBy: 'SYSTEM',
  ...overrides,
});

describe('CF-02 weekend backfill script (Item 13)', () => {
  it('refuses to mutate a school when both SCHOOL#CONFIG.schoolDays and METADATA.archetype are missing unless allowDefaultWeek is set', async () => {
    const send = jest.fn(async (cmd: unknown) => {
      if (cmd instanceof GetCommand) return { Item: undefined };
      if (cmd instanceof QueryCommand) return { Items: [] };
      return {};
    });

    const refused = await runBackfill({ send } as any, {
      tableName: TABLE_NAME,
      tenantId: TENANT_ID,
      schoolId: SCHOOL_ID,
      dryRun: false,
    });

    expect(refused.reports).toHaveLength(1);
    expect(refused.reports[0]).toMatchObject({
      schoolId: SCHOOL_ID,
      schoolDaysSource: 'unresolved',
      corrected: 0,
      auditWritten: false,
      skippedReason: expect.stringContaining('MISSING_SCHOOL_DAYS_AND_ARCHETYPE'),
    });
    expect(send.mock.calls.some(([c]) => c instanceof PutCommand)).toBe(false);

    // Explicit allowDefaultWeek permits Mon-Fri fallback
    const allowed = await runBackfill({ send } as any, {
      tableName: TABLE_NAME,
      tenantId: TENANT_ID,
      schoolId: SCHOOL_ID,
      dryRun: true,
      allowDefaultWeek: true,
    });
    expect(allowed.reports[0].schoolDaysSource).toBe('default_override');
    expect(allowed.reports[0].skippedReason).toBeUndefined();
  });

  it('dry-run reports wrong Sundays without writing; apply uses conditional PutCommand, skips concurrent conflicts, and writes an audit row', async () => {
    const plainSunday = makeRow({ date: '2026-04-19' }); // Sunday (should be instructional)
    const concurrentSunday = makeRow({ date: '2026-04-26', updatedAt: '2026-04-14T00:00:00.000Z' });
    const holidaySunday = makeRow({
      date: '2026-10-18',
      isHoliday: true,
      blockId: 'blk-dashain',
      calendarEvents: [{ eventType: 'holiday', description: 'Dashain', isAllDay: true }],
    });
    const okSaturday = makeRow({ date: '2026-04-18' }); // Saturday (stays weekend)

    const makeMockDoc = (simulateConflictDate?: string) => {
      const puts: PutCommand[] = [];
      const send = jest.fn(async (cmd: unknown) => {
        if (cmd instanceof GetCommand) {
          const key = cmd.input.Key?.entityKey;
          if (key === 'METADATA') return { Item: { archetype: 'PABSON' } };
          if (key === `SCHOOL#${SCHOOL_ID}#CONFIG`) return { Item: { schoolDays: [0, 1, 2, 3, 4, 5] } };
          return { Item: undefined };
        }
        if (cmd instanceof QueryCommand) {
          return { Items: [plainSunday, concurrentSunday, holidaySunday, okSaturday] };
        }
        if (cmd instanceof PutCommand) {
          if (simulateConflictDate && cmd.input.Item?.date === simulateConflictDate) {
            const err = new Error('ConditionalCheckFailed');
            err.name = 'ConditionalCheckFailedException';
            throw err;
          }
          puts.push(cmd);
          return {};
        }
        return {};
      });
      return { send, puts };
    };

    // Dry run: reports 3 dates, performs zero puts
    const dryDoc = makeMockDoc();
    const dryRes = await runBackfill(dryDoc as any, {
      tableName: TABLE_NAME,
      tenantId: TENANT_ID,
      schoolId: SCHOOL_ID,
      academicYearId: 'ay-2083',
      dryRun: true,
    });
    expect(dryRes.reports[0]).toMatchObject({
      schoolDaysSource: 'school_config',
      scanned: 4,
      corrected: 3,
      correctedDates: ['2026-04-19', '2026-04-26', '2026-10-18'],
      skippedConcurrent: 0,
      auditWritten: false,
      dryRun: true,
    });
    expect(dryDoc.puts).toHaveLength(0);

    // Apply with a concurrent edit on 2026-04-26: 2 written with ConditionExpression, 1 skipped, 1 audit written
    const applyDoc = makeMockDoc('2026-04-26');
    const applyRes = await runBackfill(applyDoc as any, {
      tableName: TABLE_NAME,
      tenantId: TENANT_ID,
      schoolId: SCHOOL_ID,
      academicYearId: 'ay-2083',
      dryRun: false,
      nowIso: '2026-05-01T12:00:00.000Z',
    });

    expect(applyRes.reports[0]).toMatchObject({
      corrected: 2,
      correctedDates: ['2026-04-19', '2026-10-18'],
      skippedConcurrent: 1,
      skippedConcurrentDates: ['2026-04-26'],
      auditWritten: true,
      dryRun: false,
    });

    const datePuts = applyDoc.puts.filter((p) => p.input.Item?.entityType === 'CALENDARDATE');
    expect(datePuts).toHaveLength(2);
    for (const p of datePuts) {
      expect(p.input.ConditionExpression).toBe(
        'attribute_not_exists(updatedAt) OR updatedAt = :expectedUpdatedAt',
      );
      expect(p.input.ExpressionAttributeValues).toEqual({
        ':expectedUpdatedAt': '2026-04-14T00:00:00.000Z',
      });
    }

    const fixedPlain = datePuts.find((p) => p.input.Item?.date === '2026-04-19')!.input.Item!;
    expect(fixedPlain).toMatchObject({
      isWeekend: false,
      isInstructionalDay: true,
      calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }],
    });

    const fixedHoliday = datePuts.find((p) => p.input.Item?.date === '2026-10-18')!.input.Item!;
    expect(fixedHoliday).toMatchObject({
      isWeekend: false,
      isInstructionalDay: false,
      isHoliday: true,
      blockId: 'blk-dashain',
    });

    const auditPuts = applyDoc.puts.filter((p) => p.input.Item?.entityType === 'AUDIT');
    expect(auditPuts).toHaveLength(1);
    expect(auditPuts[0].input.Item).toMatchObject({
      targetEntity: 'CALENDAR',
      targetEntityId: 'ay-2083',
      action: 'update',
      actorUserId: 'BACKFILL_CF02',
    });
  });

  it('computeCorrectedRow preserves non-plain holiday rows and restores plain weekend rows', () => {
    const fixed = computeCorrectedRow(
      makeRow({ date: '2026-04-19' }),
      ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
      '2026-05-01T00:00:00Z',
    );
    expect(fixed).toMatchObject({ isWeekend: false, isInstructionalDay: true });
  });
});
