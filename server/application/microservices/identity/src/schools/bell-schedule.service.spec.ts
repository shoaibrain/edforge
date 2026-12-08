import { periodTypeSchema } from '@aibrains/shared-types';
import {
  BellScheduleService,
  PERIOD_TYPE_KIND,
  toSchoolHoursPeriodKind,
} from './bell-schedule.service';
import type { RequestContext } from '../common/entities/base.entity';

const ctx: RequestContext = {
  tenantId: 'ten-1',
  userId: 'u-1',
  email: 'admin@example.com',
  globalRole: 'TenantAdmin',
  jwtToken: 'jwt',
};

function makeHarness(
  archetype: 'GENERIC' | 'PABSON',
  schoolConfig: {
    startTime: string;
    endTime: string;
    schoolDays: number[];
    periodDuration: number;
  },
) {
  const putItem = jest.fn().mockResolvedValue(undefined);
  const transactWrite = jest.fn().mockResolvedValue(undefined);
  const query = jest.fn().mockResolvedValue({ items: [], hasMore: false });
  const getItem = jest.fn(async (_client: unknown, _tenantId: string, entityKey: string) => {
    if (entityKey === 'METADATA') {
      return { tenantId: 'ten-1', entityKey: 'METADATA', archetype };
    }
    if (entityKey.endsWith('#CONFIG')) {
      return schoolConfig;
    }
    return null;
  });
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-identity-basic',
    getItem,
    putItem,
    transactWrite,
    query,
  };
  const service = new BellScheduleService(ddb as never, { emit: jest.fn() } as never);
  return { service, ddb, putItem };
}

describe('BellScheduleService preset seeding (#461)', () => {
  const GENERIC_HOURS = {
    startTime: '08:00',
    endTime: '15:00',
    schoolDays: [1, 2, 3, 4, 5],
    periodDuration: 50,
  };

  const PABSON_HOURS = {
    startTime: '10:00',
    endTime: '16:00',
    schoolDays: [0, 1, 2, 3, 4, 5],
    periodDuration: 45,
  };

  it('seeds GENERIC academic preset without rejecting 5-minute passing periods', async () => {
    const { service, putItem } = makeHarness('GENERIC', GENERIC_HOURS);
    const created = await service.applyPreset(
      'school-1',
      { type: 'academic', effectiveDate: '2026-09-01', isDefault: false },
      ctx,
    );

    expect(created.bellScheduleName).toBe('Generic Academic Day');
    expect(created.dayType).toBe('regular');
    expect(created.classPeriods.some((p) => p.periodType === 'passing')).toBe(true);
    expect(putItem).toHaveBeenCalledTimes(1);
  });

  it('seeds GENERIC exam_day preset cleanly', async () => {
    const { service, putItem } = makeHarness('GENERIC', GENERIC_HOURS);
    const created = await service.applyPreset(
      'school-1',
      { type: 'exam_day', effectiveDate: '2026-09-01', isDefault: false },
      ctx,
    );

    expect(created.bellScheduleName).toBe('Generic Exam Day');
    expect(created.dayType).toBe('testing');
    expect(putItem).toHaveBeenCalledTimes(1);
  });

  it('keeps PABSON academic and exam_day presets passing unchanged', async () => {
    const { service: s1 } = makeHarness('PABSON', PABSON_HOURS);
    const academic = await s1.applyPreset(
      'school-2',
      { type: 'academic', effectiveDate: '2026-09-01', isDefault: false },
      ctx,
    );
    expect(academic.bellScheduleName).toBe('PABSON Standard Day');

    const { service: s2 } = makeHarness('PABSON', PABSON_HOURS);
    const exam = await s2.applyPreset(
      'school-2',
      { type: 'exam_day', effectiveDate: '2026-09-01', isDefault: false },
      ctx,
    );
    expect(exam.bellScheduleName).toBe('PABSON Exam Day');
  });

  it('accepts study_hall and extracurricular non-instructional periods with non-standard durations', async () => {
    const { service, putItem } = makeHarness('GENERIC', GENERIC_HOURS);
    const created = await service.createBellSchedule(
      'school-1',
      {
        bellScheduleName: 'Custom Regular',
        dayType: 'regular',
        effectiveDate: '2026-09-01',
        classPeriods: [
          { classPeriodName: 'Period 1', periodNumber: 1, periodType: 'instructional', startTime: '08:00', endTime: '08:50', durationMinutes: 50, isAcademic: true },
          { classPeriodName: 'Passing', periodNumber: 2, periodType: 'passing', startTime: '08:50', endTime: '08:55', durationMinutes: 5, isAcademic: false },
          { classPeriodName: 'Study Hall', periodNumber: 3, periodType: 'study_hall', startTime: '08:55', endTime: '09:25', durationMinutes: 30, isAcademic: false },
          { classPeriodName: 'Club', periodNumber: 4, periodType: 'extracurricular', startTime: '09:25', endTime: '09:50', durationMinutes: 25, isAcademic: false },
        ],
        isDefault: false,
        isActive: true,
      },
      ctx,
    );

    expect(created.classPeriods).toHaveLength(4);
    expect(putItem).toHaveBeenCalledTimes(1);
  });

  it('classifies every PeriodType in periodTypeSchema exhaustively (only instructional is class)', () => {
    expect(Object.keys(PERIOD_TYPE_KIND).sort()).toEqual([...periodTypeSchema.options].sort());
    for (const periodType of periodTypeSchema.options) {
      const expected = periodType === 'instructional' ? 'class' : 'break';
      expect(toSchoolHoursPeriodKind(periodType)).toBe(expected);
    }
  });
});
