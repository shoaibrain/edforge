import { assertFeesBillable, notBillableReason } from './fee-billable';

const fee = (over: Record<string, unknown> = {}) => ({
  feeStructureId: 'fs-1',
  name: 'Tuition',
  academicYear: '2083',
  isActive: true,
  ...over,
});

describe('fee structures that cannot be billed (FIN-2.10)', () => {
  it.each([
    ['a live fee of the year', fee(), null],
    ['a deleted fee', fee({ isActive: false, deletedAt: '2026-11-01T00:00:00.000Z' }), 'deleted'],
    ['an inactive or superseded version', fee({ isActive: false }), 'inactive'],
    ['another year\'s fee', fee({ academicYear: '2082' }), 'other_year'],
    ['a row with no isActive (legacy), read as live', fee({ isActive: undefined }), null],
  ])('%s → %s', (_label, row, reason) => {
    expect(notBillableReason(row as any, '2083')).toBe(reason);
  });

  it('compares years ignoring case and surrounding space, and skips the check with no year on either side', () => {
    expect(notBillableReason(fee({ academicYear: ' 2083-84 ' }) as any, '2083-84')).toBeNull();
    expect(notBillableReason(fee({ academicYear: 'AY2083' }) as any, 'ay2083')).toBeNull();
    expect(notBillableReason(fee() as any, undefined)).toBeNull();
    expect(notBillableReason(fee({ academicYear: undefined }) as any, '2083')).toBeNull();
  });

  it('refuses with 400 FEE_STRUCTURE_NOT_BILLABLE naming every refused fee and its reason', () => {
    expect.assertions(3);
    try {
      assertFeesBillable(
        [
          fee({ feeStructureId: 'ok' }),
          fee({ feeStructureId: 'old', name: 'Lab', isActive: false }),
          fee({ feeStructureId: 'prev', name: 'Exam', academicYear: '2082' }),
        ] as any,
        '2083',
      );
    } catch (e: any) {
      expect(e.getStatus()).toBe(400);
      expect(e.getResponse()).toMatchObject({
        code: 'FEE_STRUCTURE_NOT_BILLABLE',
        params: { fees: [{ feeStructureId: 'old', reason: 'inactive' }, { feeStructureId: 'prev', reason: 'other_year' }] },
      });
      expect(e.getResponse().message).toBe(
        'Lab is inactive or has been replaced by a newer version; bill the current version; Exam belongs to another academic year (2082, not 2083)',
      );
    }
  });

  it('passes silently when every fee can be billed', () => {
    expect(() => assertFeesBillable([fee(), fee({ feeStructureId: 'fs-2' })] as any, '2083')).not.toThrow();
  });
});
