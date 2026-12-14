/** #1611 / #1612 — GET /students: several sections, several statuses, absent today, back today. */
import { describe, expect, it, jest } from '@jest/globals';
import { StudentsService } from './students.service';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt' } as any;

function service(rosters: Record<string, string[]>, today?: { absent: string[]; back: string[]; partial?: boolean }) {
  const svc: any = Object.create(StudentsService.prototype);
  svc.dynamoDBClient = {
    queryGSI: jest.fn<any>(async (_c: any, _i: string, _pk: string, sk: string) => {
      const sectionId = sk.split('#')[1];
      return { items: (rosters[sectionId] ?? []).map((studentId) => ({ studentId })), lastEvaluatedKey: undefined };
    }),
  };
  svc.attendanceService = {
    studentStatusToday: jest.fn<any>(async () => ({ absent: new Set(today?.absent), back: new Set(today?.back), partial: today?.partial ?? false })),
  };
  return svc as { narrowByRosterFilters: (...a: any[]) => Promise<{ ids: Set<string>; partial: boolean } | undefined>; attendanceService: any };
}

describe('StudentsService.narrowByRosterFilters', () => {
  it('leaves the list alone when no roster filter is set', async () => {
    expect(await service({}).narrowByRosterFilters({}, 's', undefined, ctx)).toBeUndefined();
  });

  it('several sections: the students of any of them', async () => {
    const out = await service({ a: ['1', '2'], b: ['2', '3'] }).narrowByRosterFilters({}, 's', { sectionId: 'a, b,a' }, ctx);
    expect([...out!.ids].sort()).toEqual(['1', '2', '3']);
  });

  it('absentToday and backToday intersect with the sections', async () => {
    const svc = service({ a: ['1', '2', '3'] }, { absent: ['2', '9'], back: ['1', '2'] });
    const absent = await svc.narrowByRosterFilters({}, 's', { sectionId: 'a', absentToday: true }, ctx);
    expect([...absent!.ids]).toEqual(['2']);
    const back = await svc.narrowByRosterFilters({}, 's', { absentToday: false, backToday: true }, ctx);
    expect([...back!.ids].sort()).toEqual(['1', '2']);
  });

  it('carries a partial attendance read through', async () => {
    const out = await service({}, { absent: [], back: [], partial: true }).narrowByRosterFilters({}, 's', { absentToday: true }, ctx);
    expect(out).toEqual({ ids: new Set(), partial: true });
  });
});
