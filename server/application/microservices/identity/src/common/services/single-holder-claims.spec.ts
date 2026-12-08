import { BellScheduleService } from '../../schools/bell-schedule.service';
import { CalendarService } from '../../schools/calendar.service';
import { AcademicYearsService } from '../../academic-years/academic-years.service';
import { BellScheduleKeyBuilder } from '../entities/bell-schedule.entity';
import { CalendarKeyBuilder } from '../entities/calendar.entity';
import { EntityKeyBuilder } from '../entities/base.entity';

/**
 * ACAD-QA-2 — every single-holder claim answers a lost race with 409
 * SINGLE_HOLDER_CONTENDED, whichever item of its transaction (lock, target,
 * previous holder) the conflict lands on, and passes any other failure through.
 */
const ctx = { tenantId: 't', userId: 'op', jwtToken: 'jwt' } as never;
const school = 's';

type Row = Record<string, unknown> & { entityKey: string };

function fakeDdb(rows: Row[], flagged: Row[]) {
  const byKey = new Map(rows.map((r) => [r.entityKey, r]));
  return {
    getClient: jest.fn(async () => ({})),
    getTableName: () => 'table',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => byKey.get(key) ?? null),
    query: jest.fn(async () => ({ items: flagged, lastEvaluatedKey: undefined })),
    transactWrite: jest.fn(),
  };
}

const claims = [
  {
    name: 'bell schedule set-default',
    setup: () => {
      const target = { entityKey: BellScheduleKeyBuilder.bellSchedule(school, 'b2'), entityType: 'BELLSCHEDULE', bellScheduleId: 'b2', isDefault: false };
      const holder = { entityKey: BellScheduleKeyBuilder.bellSchedule(school, 'b1'), entityType: 'BELLSCHEDULE', bellScheduleId: 'b1', isDefault: true };
      const ddb = fakeDdb([target, holder], [holder]);
      return { ddb, run: () => new BellScheduleService(ddb as never, { emit: jest.fn() } as never).setDefaultSchedule(school, 'b2', ctx) };
    },
  },
  {
    name: 'academic year set-current',
    setup: () => {
      const target = { entityKey: EntityKeyBuilder.academicYear(school, 'y2'), entityType: 'ACADEMIC_YEAR', yearId: 'y2', isCurrent: false, version: 1 };
      const holder = { entityKey: EntityKeyBuilder.academicYear(school, 'y1'), entityType: 'ACADEMIC_YEAR', yearId: 'y1', isCurrent: true, version: 1 };
      const ddb = fakeDdb([target, holder], [holder]);
      return { ddb, run: () => new AcademicYearsService(ddb as never, {} as never).setCurrentAcademicYear(school, 'y2', ctx) };
    },
  },
  {
    name: 'calendar default',
    setup: () => {
      const target = { entityKey: CalendarKeyBuilder.calendar(school, 'c2'), entityType: 'CALENDAR', calendarId: 'c2', academicYearId: 'y', isDefault: false };
      const holder = { entityKey: CalendarKeyBuilder.calendar(school, 'c1'), entityType: 'CALENDAR', calendarId: 'c1', academicYearId: 'y', isDefault: true };
      const ddb = fakeDdb([target, holder], [holder]);
      return { ddb, run: () => new CalendarService(ddb as never).updateCalendar(school, 'c2', { isDefault: true } as never, ctx) };
    },
  },
];

const cancelled = (index: number, code: string) => Object.assign(new Error('Transaction cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: [0, 1, 2].map((i) => ({ Code: i === index ? code : 'None' })),
});

describe.each(claims)('$name (ACAD-QA-2)', ({ setup }) => {
  it.each([
    ['ConditionalCheckFailed', 0], ['ConditionalCheckFailed', 1], ['ConditionalCheckFailed', 2],
    ['TransactionConflict', 0], ['TransactionConflict', 1], ['TransactionConflict', 2],
  ])('%s at item %i of lock, target, previous holder: 409 SINGLE_HOLDER_CONTENDED', async (code, index) => {
    const { ddb, run } = setup();
    ddb.transactWrite.mockRejectedValue(cancelled(index as number, code as string));
    await expect(run()).rejects.toMatchObject({ status: 409, response: { code: 'SINGLE_HOLDER_CONTENDED' } });
    const items = ddb.transactWrite.mock.calls[0][1] as unknown[];
    expect(items).toHaveLength(3);
  });

  it('an unrelated failure is rethrown, not turned into 409', async () => {
    const { ddb, run } = setup();
    const err = cancelled(1, 'ValidationError');
    ddb.transactWrite.mockRejectedValue(err);
    await expect(run()).rejects.toBe(err);
    expect(ddb.transactWrite).toHaveBeenCalledTimes(1);
  });
});
