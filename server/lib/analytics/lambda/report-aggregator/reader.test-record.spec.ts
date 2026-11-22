/**
 * ACAD-5.B07 (#1258.5, POL-A6) — an association marked as a test record never
 * reaches the Flash I/II rows, on any page of the school-year read.
 */
import { marshall } from '@aws-sdk/util-dynamodb';
import { listEnrollmentsForSchoolYear } from './reader';
import { computeAcademicStatus } from './transforms';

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

  it('maps an exit stored as a catalog URI to its IEMIS status, not Dropout', async () => {
    const send = jest.fn().mockResolvedValueOnce({
      Items: [
        row('moved', { status: 'transferred', exitWithdrawTypeDescriptor: 'uri://ed-fi.org/ExitWithdrawTypeDescriptor#TransferredToOtherSchool' }),
        row('left', { status: 'withdrawn', exitWithdrawTypeDescriptor: 'uri://ed-fi.org/ExitWithdrawTypeDescriptor#DroppedOut' }),
      ],
    });
    const out = await listEnrollmentsForSchoolYear({ send } as never, 'academics', 't', 's', 'y');
    expect(out.map((e) => computeAcademicStatus(e.endStatus))).toEqual(['Passed & Transfer', 'Dropout']);
  });
});
