/**
 * ACAD-7.B09 (#1297) — the Flash I/II year resolver reads every GSI2 page and
 * only takes an academic-year row, never a term that shares the YEAR# prefix.
 */
import { marshall } from '@aws-sdk/util-dynamodb';
import { resolveAcademicYearId } from './reader';

const year = (yearId: string, name: string, extra: Record<string, unknown> = {}) =>
  marshall({ yearId, name, entityType: 'ACADEMIC_YEAR', ...extra });
const term = (termId: string, name: string) => marshall({ termId, yearId: 'y-term-owner', name, entityType: 'GRADING_PERIOD' });

describe('resolveAcademicYearId', () => {
  it('finds the year after a term-only first page and ignores a term named for the year', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [term('t1', 'First Terminal 2083'), term('t2', '2083 Final')], LastEvaluatedKey: { k: { S: '1' } } })
      .mockResolvedValueOnce({ Items: [year('y-2083', '2083', { startDate: '2026-04-14', endDate: '2027-04-13' })] });
    const out = await resolveAcademicYearId({ send } as never, 'identity', 't', 's', '2083');
    expect(out).toEqual({ yearId: 'y-2083', name: '2083', startDate: '2026-04-14', endDate: '2027-04-13' });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({ k: { S: '1' } });
  });

  it('prefers the year that starts with the BS year over one that only contains it', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Items: [year('y-82', '2082-2083'), year('y-83', '2083-2084')] });
    expect((await resolveAcademicYearId({ send } as never, 'identity', 't', 's', '2083')).yearId).toBe('y-83');
  });

  it('prefers the stored BS start date', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Items: [year('y-name', '2083 batch'), year('y-bs', 'Session A', { startDateBS: '2083-01-01' })] });
    expect((await resolveAcademicYearId({ send } as never, 'identity', 't', 's', '2083')).yearId).toBe('y-bs');
  });

  it('fails when only terms match', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Items: [term('t1', '2083 First Terminal')] });
    await expect(resolveAcademicYearId({ send } as never, 'identity', 't', 's', '2083')).rejects.toThrow('ACADEMIC_YEAR_NOT_FOUND');
  });
});
