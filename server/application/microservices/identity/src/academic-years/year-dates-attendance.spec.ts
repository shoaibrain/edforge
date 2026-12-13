import { ConflictException } from '@nestjs/common';
import { AcademicYearsService, datesLeftOutside } from './academic-years.service';

describe('#1719 a year never moves past its attendance', () => {
  it('lists the days a change takes out of the year, only up to today', () => {
    expect(datesLeftOutside('2026-04-14', '2027-04-13', '2026-04-16', '2027-04-13', '2026-12-13')).toEqual(['2026-04-14', '2026-04-15']);
    expect(datesLeftOutside('2026-04-14', '2027-04-13', '2026-04-14', '2026-12-10', '2026-12-13')).toEqual(['2026-12-11', '2026-12-12', '2026-12-13']);
    expect(datesLeftOutside('2026-04-14', '2027-04-13', '2026-04-01', '2027-05-01', '2026-12-13')).toEqual([]);
    expect(datesLeftOutside('2026-04-14', '2027-04-13', '2026-04-14', '2027-03-01', '2026-12-13')).toEqual([]);
  });

  function build(firstAttendance: string | undefined) {
    const year = { yearId: 'y1', schoolId: 's1', startDate: '2026-04-14', endDate: '2027-04-13', status: 'active', name: '2083' };
    const db: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(year),
      query: jest.fn().mockResolvedValue({ items: [year], hasMore: false }),
      updateItem: jest.fn().mockResolvedValue(year),
    };
    const reader: any = { firstAttendanceDate: jest.fn().mockResolvedValue(firstAttendance) };
    const audit: any = { emit: jest.fn(), write: jest.fn() };
    const svc = new AcademicYearsService(db, audit, undefined, reader);
    jest.spyOn(svc as any, 'validateNoDateRangeOverlap').mockResolvedValue(undefined);
    return { svc, db, reader };
  }
  const ctx: any = { tenantId: 't', userId: 'u', jwtToken: 'j' };

  it('refuses an end moved before recorded attendance, with no write', async () => {
    const { svc, db, reader } = build('2026-12-13');
    const err = await svc.updateAcademicYear('s1', 'y1', { endDate: '2026-12-01' } as any, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'ACADEMIC_YEAR_HAS_ATTENDANCE', meta: { date: '2026-12-13' } });
    expect(reader.firstAttendanceDate.mock.calls[0][2][0]).toBe('2026-12-02');
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it('a widening change never reads attendance', async () => {
    const { svc, reader } = build(undefined);
    await svc.updateAcademicYear('s1', 'y1', { endDate: '2027-04-30' } as any, ctx).catch(() => undefined);
    expect(reader.firstAttendanceDate).not.toHaveBeenCalled();
  });
});
