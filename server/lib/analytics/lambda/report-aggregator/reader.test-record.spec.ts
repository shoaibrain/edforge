/**
 * ACAD-5.B07 (#1258.5, POL-A6) — an association marked as a test record never
 * reaches the Flash I/II rows, on any page of the school-year read.
 */
import { marshall } from '@aws-sdk/util-dynamodb';
import { listEnrollmentsForSchoolYear } from './reader';

const row = (studentId: string, extra: Record<string, unknown> = {}) =>
  marshall({ tenantId: 't', entityKey: `ENROLLMENT#s#y#${studentId}`, enrollmentId: `e-${studentId}`, studentId, gradeLevel: '5', status: 'enrolled', ...extra });

describe('listEnrollmentsForSchoolYear test records', () => {
  it('skips marked associations across pages and keeps the rest', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [row('a'), row('test-1', { isTestRecord: true })], LastEvaluatedKey: { k: { S: '1' } } })
      .mockResolvedValueOnce({ Items: [row('b'), row('test-2', { isTestRecord: true })] });
    const out = await listEnrollmentsForSchoolYear({ send } as never, 'academics', 't', 's', 'y');
    expect(out.map((e) => e.studentId)).toEqual(['a', 'b']);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
