import { FeeAssignmentResolver } from './fee-assignment.resolver';
import { isStayProRatedFee, settleStays, type StayFee } from './hostel-stay-billing';
import { createFeeAssignmentPeriodEntity, createStudentFeeAssignmentEntity } from '../common/entities/student-fee-assignment.entity';

const T = 'tenant-a';
const S = 'school-a';
const JAN = { start: '2027-01-01', end: '2027-01-31' };
const hostel = (o: Partial<StayFee> = {}): StayFee => ({ feeStructureId: 'fs-hostel', feeType: 'hostel', assignmentMode: 'opt_in', frequency: 'monthly', amount: 3100, ...o });

describe('settleStays', () => {
  it('touches a fee the stay covers in part and discounts the unused days', () => {
    const out = settleStays([hostel()], new Map([['fs-hostel', [{ from: '2027-01-22' }]]]), JAN);
    expect([...out.touched]).toEqual(['fs-hostel']);
    expect(out.discounts).toEqual([{ feeStructureId: 'fs-hostel', amount: 2100, reason: 'Hostel stay: 10 of 31 days' }]);
  });

  it('a full period has no discount; a missed one is not billed', () => {
    const full = settleStays([hostel()], new Map([['fs-hostel', [{ from: '2026-01-01' }]]]), JAN);
    expect(full.discounts).toEqual([]);
    expect(full.touched.has('fs-hostel')).toBe(true);
    const missed = settleStays([hostel()], new Map([['fs-hostel', [{ from: '2026-01-01', to: '2026-12-31' }]]]), JAN);
    expect([...missed.missed]).toEqual(['fs-hostel']);
    expect(missed.touched.size).toBe(0);
  });

  it('a price version settles on its chain root and its own amount', () => {
    const v2 = hostel({ feeStructureId: 'fs-hostel-v2', versionParentId: 'fs-hostel', amount: 6200 });
    const out = settleStays([v2], new Map([['fs-hostel', [{ from: '2027-01-17' }]]]), JAN);
    expect(out.discounts[0]).toMatchObject({ feeStructureId: 'fs-hostel-v2', amount: 3200 });
  });

  it('leaves alone a fee with no stay windows, a non-hostel fee and a yearly one', () => {
    expect(isStayProRatedFee(hostel({ frequency: 'annual' }))).toBe(false);
    expect(isStayProRatedFee(hostel({ feeType: 'transport' }))).toBe(false);
    expect(isStayProRatedFee(hostel({ assignmentMode: 'grade' }))).toBe(false);
    const out = settleStays([hostel()], new Map(), JAN);
    expect(out.touched.size + out.missed.size + out.discounts.length).toBe(0);
  });

  it('the discount plus the billed share is the fee to the paisa, for odd prices', () => {
    for (const amount of [0.01, 1, 33.33, 1234.57, 99999.99]) {
      for (let day = 1; day <= 31; day++) {
        const out = settleStays([hostel({ amount })], new Map([['fs-hostel', [{ from: `2027-01-${String(day).padStart(2, '0')}` }]]]), JAN);
        const discount = out.discounts[0]?.amount ?? 0;
        const billed = Math.round(amount * 100) - Math.round(discount * 100);
        expect(billed).toBeGreaterThanOrEqual(0);
        expect(billed).toBeLessThanOrEqual(Math.round(amount * 100));
        if (day === 1) expect(billed).toBe(Math.round(amount * 100));
      }
    }
  });
});

describe('resolver stay windows', () => {
  const mk = (chain: string, student: string, from: string, to?: string, extra: Record<string, unknown> = {}) => ({
    ...createStudentFeeAssignmentEntity(T, S, chain, student, { effectiveFrom: from, effectiveTo: to }, 'u', '2027-01-01T00:00:00.000Z'),
    ...extra,
  });
  const period = (chain: string, student: string, from: string, to: string, residencyId?: string) =>
    createFeeAssignmentPeriodEntity(T, S, chain, student, { effectiveFrom: from, effectiveTo: to, residencyId }, 'u', '2027-01-01T00:00:00.000Z');
  const fees = [{ feeStructureId: 'fs-hostel', assignmentMode: 'opt_in' as const }];
  const ctx = { tenantId: T, jwtToken: 'j' } as any;

  function resolverOver(rows: any[]) {
    const dynamo = {
      getClient: jest.fn().mockResolvedValue({}),
      batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => rows.filter(r => r.entityType === 'FEE_ASSIGNMENT' && keys.some(k => k.entityKey === r.entityKey))),
      query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: rows.filter(r => r.entityKey.startsWith(prefix)), hasMore: false })),
    };
    return new FeeAssignmentResolver(dynamo as any);
  }

  it('one student: the live row and the kept earlier stay', async () => {
    const r = resolverOver([
      mk('fs-hostel', 'st1', '2027-02-01', undefined, { residencyId: 'res-2', earlierPeriods: true }),
      period('fs-hostel', 'st1', '2026-06-01', '2026-12-31', 'res-1'),
    ]);
    const out = await r.stayWindowsForStudent(S, 'st1', fees, ctx);
    expect(out.get('fs-hostel')).toEqual([{ from: '2027-02-01' }, { from: '2026-06-01', to: '2026-12-31' }]);
  });

  it('a hand-made row (no stay) is left out, so it keeps billing by date', async () => {
    const r = resolverOver([mk('fs-hostel', 'st1', '2026-01-01'), period('fs-hostel', 'st1', '2025-01-01', '2025-12-31', 'res-0')]);
    expect((await r.stayWindowsForStudent(S, 'st1', fees, ctx)).size).toBe(0);
    expect((await r.stayWindowsForFees(S, fees, ctx)).size).toBe(0);
  });

  it('a hand-made earlier period beside a live stay still counts its days', async () => {
    const r = resolverOver([
      mk('fs-hostel', 'st1', '2027-01-15', undefined, { residencyId: 'res-2', earlierPeriods: true }),
      period('fs-hostel', 'st1', '2026-06-01', '2027-01-14'),
    ]);
    expect((await r.stayWindowsForStudent(S, 'st1', fees, ctx)).get('fs-hostel')).toEqual([{ from: '2027-01-15' }, { from: '2026-06-01', to: '2027-01-14' }]);
    expect((await r.stayWindowsForFees(S, fees, ctx)).get('st1')?.get('fs-hostel')).toHaveLength(2);
  });

  it('a soft-deleted row and a row of another student count for nothing', async () => {
    const r = resolverOver([mk('fs-hostel', 'st1', '2027-01-01', undefined, { residencyId: 'x', isActive: false })]);
    expect((await r.stayWindowsForStudent(S, 'st1', fees, ctx)).size).toBe(0);
    expect((await r.stayWindowsForStudent(S, 'st2', fees, ctx)).size).toBe(0);
  });

  it('a bulk run reads each student once, ended stays and kept periods included', async () => {
    const r = resolverOver([
      mk('fs-hostel', 'st1', '2027-01-10', '2027-01-20', { residencyId: 'res-1', status: 'ended' }),
      mk('fs-hostel', 'st2', '2027-01-05', undefined, { residencyId: 'res-2' }),
      period('fs-hostel', 'st2', '2026-09-01', '2026-12-31', 'res-1'),
    ]);
    const memo = await r.stayWindowsForFees(S, fees, ctx);
    expect(memo.get('st1')?.get('fs-hostel')).toEqual([{ from: '2027-01-10', to: '2027-01-20' }]);
    expect(memo.get('st2')?.get('fs-hostel')).toHaveLength(2);
  });

  it('no hostel fee requested reads nothing', async () => {
    const r = resolverOver([]);
    expect((await r.stayWindowsForStudent(S, 'st1', [{ feeStructureId: 'fs-grade' }], ctx)).size).toBe(0);
  });
});
