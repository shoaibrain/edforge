/**
 * #1947 — hostel fees: a residence links a hostel fee, and each stay sends
 * its billing period to finance, pending until finance has it.
 */
import 'reflect-metadata';
import { listResidenciesQuerySchema, updateResidenceSchema } from '@aibrains/shared-types';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { ResidentialController } from './residential.controller';
import { ResidentialKeys } from './residential.service';
import { ResidentialFeesService, dayBefore, feePeriods } from './residential-fees.service';
import { ROOM_A, ROOM_B, S1, SCHOOL, build, code, ctx, flags, setUp } from './residential.test-kit';

const FEE = 'ffffffff-0000-4000-8000-000000000001';
const FEE_2 = 'ffffffff-0000-4000-8000-000000000002';

afterEach(() => { delete process.env.CORE_FLAGS_JSON; delete process.env.INTERNAL_API_KEY; });

async function hostel(t: ReturnType<typeof build>, fee?: string) {
  const residenceId = await setUp(t.svc);
  if (fee) await t.svc.updateResidence(SCHOOL, residenceId, updateResidenceSchema.parse({ hostelFeeStructureId: fee }), ctx);
  return residenceId;
}

describe('hostel fee helpers', () => {
  it('dayBefore crosses month and year ends', () => {
    expect(dayBefore('2026-03-01')).toBe('2026-02-28');
    expect(dayBefore('2027-01-01')).toBe('2026-12-31');
  });

  it('a live stay has an open period, an ended one a closed period, a handed-on one none', () => {
    const base = { residencyId: 'r', studentId: S1 };
    expect(feePeriods({ ...base, status: 'active' })).toEqual([]);
    expect(feePeriods({ ...base, status: 'active', fee: { feeStructureId: FEE, from: '2026-04-01' } })).toEqual([{ ...base, feeStructureId: FEE, effectiveFrom: '2026-04-01' }]);
    expect(feePeriods({ ...base, status: 'ended', fee: { feeStructureId: FEE, from: '2026-04-01', to: '2026-06-30' } })[0].effectiveTo).toBe('2026-06-30');
    expect(feePeriods({ ...base, status: 'ended', fee: { feeStructureId: FEE, from: '2026-04-01', handedOn: true } })).toEqual([]);
  });

  it('the resend route asks for students:edit and the list filter takes only pending', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, ResidentialController.prototype.resendFee)).toEqual({ resource: 'students', action: 'edit' });
    expect(listResidenciesQuerySchema.safeParse({ feeSync: 'done' }).success).toBe(false);
    expect(updateResidenceSchema.parse({ hostelFeeStructureId: null }).hostelFeeStructureId).toBeNull();
  });
});

describe('ResidentialFeesService', () => {
  const svc = (post: jest.Mock) => {
    const s = new ResidentialFeesService({} as any);
    (s as any).webhooks = { post };
    return s;
  };

  it('a fee check needs the internal key, maps finance refusals to HOSTEL_FEE_INVALID and other failures to 503', async () => {
    expect(await code(svc(jest.fn()).check(SCHOOL, FEE, ctx))).toBe('HOSTEL_FEE_CHECK_UNAVAILABLE');
    process.env.INTERNAL_API_KEY = 'k';
    const ok = jest.fn().mockResolvedValue({ data: { changed: 0 } });
    expect(await code(svc(ok).check(SCHOOL, FEE, ctx))).toBe('ok');
    expect(ok).toHaveBeenCalledWith('residential-fees', { schoolId: SCHOOL, checkFeeStructureIds: [FEE] }, ctx);
    expect(await code(svc(jest.fn().mockRejectedValue({ response: { status: 400, data: { reason: 'not_hostel' } } })).check(SCHOOL, FEE, ctx))).toBe('HOSTEL_FEE_INVALID');
    expect(await code(svc(jest.fn().mockRejectedValue({ response: { status: 502 } })).check(SCHOOL, FEE, ctx))).toBe('HOSTEL_FEE_CHECK_UNAVAILABLE');
  });

  it('a send never throws: false without the key or when finance fails', async () => {
    const period = { residencyId: 'r', studentId: S1, feeStructureId: FEE, effectiveFrom: '2026-04-01' };
    expect(await svc(jest.fn()).send(SCHOOL, [period], ctx)).toBe(false);
    process.env.INTERNAL_API_KEY = 'k';
    expect(await svc(jest.fn().mockRejectedValue(new Error('down'))).send(SCHOOL, [period], ctx)).toBe(false);
    expect(await svc(jest.fn().mockResolvedValue({})).send(SCHOOL, [period], ctx)).toBe(true);
    expect(await svc(jest.fn()).send(SCHOOL, [], ctx)).toBe(true);
  });
});

describe('stays and their hostel fee', () => {
  it('a fee link needs acadHostelFees and finance\'s confirmation; null unlinks', async () => {
    flags({ acadResidential: 'on' });
    const t = build();
    const residenceId = await setUp(t.svc);
    expect(await code(t.svc.updateResidence(SCHOOL, residenceId, updateResidenceSchema.parse({ hostelFeeStructureId: FEE }), ctx))).toBe('HOSTEL_FEES_DISABLED');
    flags({ acadResidential: 'on', acadHostelFees: 'on' });
    const linked = await t.svc.updateResidence(SCHOOL, residenceId, updateResidenceSchema.parse({ hostelFeeStructureId: FEE }), ctx);
    expect(linked.hostelFeeStructureId).toBe(FEE);
    expect(t.fees.check).toHaveBeenCalledWith(SCHOOL, FEE, ctx);
    t.fees.check.mockRejectedValueOnce(Object.assign(new Error('bad'), { response: { code: 'HOSTEL_FEE_INVALID' } }));
    expect(await code(t.svc.createResidence(SCHOOL, { name: 'Boys', hostelFeeStructureId: FEE_2 }, ctx))).toBe('HOSTEL_FEE_INVALID');
    expect((await t.svc.updateResidence(SCHOOL, residenceId, updateResidenceSchema.parse({ hostelFeeStructureId: null }), ctx)).hostelFeeStructureId).toBeUndefined();
  });

  it('a stay in a residence without a fee sends nothing', async () => {
    flags({ acadResidential: 'on' });
    const t = build();
    const residenceId = await hostel(t);
    const stay = await t.svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-04-01' }, ctx);
    expect(stay.fee).toBeUndefined();
    expect(t.fees.send).not.toHaveBeenCalled();
  });

  it('start sends the open period and marks it done; a failed send stays pending until resent', async () => {
    flags({ acadResidential: 'on', acadHostelFees: 'on' });
    const t = build();
    const residenceId = await hostel(t, FEE);
    const stay = await t.svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-04-01' }, ctx);
    expect(stay.fee).toEqual({ feeStructureId: FEE, from: '2026-04-01', sync: 'done' });
    expect(t.fees.sent).toEqual([[{ residencyId: stay.residencyId, studentId: S1, feeStructureId: FEE, effectiveFrom: '2026-04-01' }]]);

    t.fees.ok = false;
    const ended = await t.svc.end(SCHOOL, stay.residencyId, { endDate: '2026-06-30' }, ctx);
    expect(ended.fee).toEqual({ feeStructureId: FEE, from: '2026-04-01', to: '2026-06-30', sync: 'pending' });
    expect((await t.svc.listResidencies(SCHOOL, listResidenciesQuerySchema.parse({ status: 'all', feeSync: 'pending' }), ctx)).map((r) => r.residencyId)).toEqual([stay.residencyId]);

    t.fees.ok = true;
    const resent = await t.svc.resendFee(SCHOOL, stay.residencyId, ctx);
    expect(resent.fee?.sync).toBe('done');
    expect(t.fees.sent.at(-1)).toEqual([{ residencyId: stay.residencyId, studentId: S1, feeStructureId: FEE, effectiveFrom: '2026-04-01', effectiveTo: '2026-06-30' }]);
    expect(await t.svc.listResidencies(SCHOOL, listResidenciesQuerySchema.parse({ status: 'all', feeSync: 'pending' }), ctx)).toEqual([]);
  });

  it('a move to a residence with the same fee hands the period on and sends nothing new', async () => {
    flags({ acadResidential: 'on', acadHostelFees: 'on' });
    const t = build();
    const residenceId = await hostel(t, FEE);
    const stay = await t.svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-04-01' }, ctx);
    const sends = t.fees.sent.length;
    const moved = await t.svc.move(SCHOOL, stay.residencyId, { residenceId, roomId: ROOM_B, bed: 'A', date: '2026-05-10' }, ctx);
    expect(moved.fee).toEqual({ feeStructureId: FEE, from: '2026-04-01', sync: 'done' });
    expect(t.fees.sent.length).toBe(sends);
    expect(t.ddb.rows.get(ResidentialKeys.residency(SCHOOL, stay.residencyId)).fee).toEqual({ feeStructureId: FEE, from: '2026-04-01', handedOn: true });
  });

  it('a move to a residence with another fee closes the old period the day before and opens the new one', async () => {
    flags({ acadResidential: 'on', acadHostelFees: 'on' });
    const t = build();
    const first = await hostel(t, FEE);
    const second = (await t.svc.createResidence(SCHOOL, { name: 'Annexe', hostelFeeStructureId: FEE_2 }, ctx)).residenceId;
    await t.svc.saveRoom(SCHOOL, second, ROOM_B, { name: '1', beds: ['A'], status: 'available' }, ctx);
    const stay = await t.svc.start(SCHOOL, { studentId: S1, residenceId: first, roomId: ROOM_A, bed: 'A', startDate: '2026-04-01' }, ctx);
    const moved = await t.svc.move(SCHOOL, stay.residencyId, { residenceId: second, roomId: ROOM_B, bed: 'A', date: '2026-05-10' }, ctx);
    expect(t.fees.sent.at(-1)).toEqual([
      { residencyId: stay.residencyId, studentId: S1, feeStructureId: FEE, effectiveFrom: '2026-04-01', effectiveTo: '2026-05-09' },
      { residencyId: moved.residencyId, studentId: S1, feeStructureId: FEE_2, effectiveFrom: '2026-05-10' },
    ]);
    expect(moved.fee?.sync).toBe('done');
    expect(t.ddb.rows.get(ResidentialKeys.residency(SCHOOL, stay.residencyId)).feeSync).toBe('done');
  });

  it('a stay changed while its period was being sent stays pending', async () => {
    flags({ acadResidential: 'on', acadHostelFees: 'on' });
    const t = build();
    const residenceId = await hostel(t, FEE);
    t.fees.send.mockImplementationOnce(async () => {
      const key = [...t.ddb.rows.keys()].find((k) => k.startsWith(ResidentialKeys.residencyPrefix(SCHOOL)))!;
      t.ddb.rows.set(key, { ...t.ddb.rows.get(key), updatedAt: 'later' });
      return true;
    });
    const stay = await t.svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-04-01' }, ctx);
    expect(stay.fee?.sync).toBe('pending');
    expect(t.ddb.rows.get(ResidentialKeys.residency(SCHOOL, stay.residencyId)).feeSync).toBe('pending');
  });
});
