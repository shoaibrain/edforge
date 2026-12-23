import { saveResidenceRoomSchema } from '@aibrains/shared-types';
import { build, code, ctx, flags, setUp, ROOM_A, ROOM_B, S1, S2, SCHOOL } from './residential.test-kit';
import { roomRuleWarnings } from './residential.service';

const ON = { acadResidential: 'on', acadResidenceRoomRules: 'on' };
const room = (extra: Record<string, unknown>, name = '101', beds = ['A', 'B']) => saveResidenceRoomSchema.parse({ name, beds, ...extra });

describe('#2440 residence room rules', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('saves floor, corridor place, who the room suits and an out-of-use note, and occupancy returns them', async () => {
    flags(ON);
    const { svc } = build();
    const res = await setUp(svc);
    await svc.saveRoom(SCHOOL, res, ROOM_A, room({ floor: '2', position: { side: 'left', order: 3 }, suits: { sex: 'female', gradeLevels: ['8', '9', '10'] } }), ctx);
    const saved = await svc.saveRoom(SCHOOL, res, ROOM_B, room({ outOfUse: { reason: 'Ceiling repair', until: '2027-01-15' } }, '102', ['A']), ctx);
    expect(saved).toMatchObject({ status: 'maintenance', outOfUse: { reason: 'Ceiling repair', until: '2027-01-15' } });
    const occ = await svc.occupancy(SCHOOL, res, ctx);
    expect(occ.rooms.find((r) => r.roomId === ROOM_A)).toMatchObject({ floor: '2', position: { side: 'left', order: 3 }, suits: { sex: 'female', gradeLevels: ['8', '9', '10'] } });
  });

  it('gives the bed with no warning when the student meets the rule', async () => {
    flags(ON);
    const { svc, student } = build();
    student(S1, 'female', SCHOOL, { currentGradeLevel: '9' });
    const res = await setUp(svc);
    await svc.saveRoom(SCHOOL, res, ROOM_A, room({ suits: { sex: 'female', gradeLevels: ['8', '9', '10'] } }), ctx);
    const stay = await svc.start(SCHOOL, { studentId: S1, residenceId: res, roomId: ROOM_A, bed: 'A', startDate: '2027-01-04' }, ctx);
    expect(stay.warnings).toBeUndefined();
  });

  it('warns, never refuses, when a start or a move goes against the rule', async () => {
    flags(ON);
    const { svc, student } = build();
    student(S2, 'male', SCHOOL, { currentGradeLevel: '6' });
    const res = await setUp(svc);
    await svc.saveRoom(SCHOOL, res, ROOM_A, room({ suits: { sex: 'female', gradeLevels: ['8', '9', '10'] } }), ctx);
    await svc.saveRoom(SCHOOL, res, ROOM_B, room({ suits: { gradeLevels: ['10'] } }, '102', ['A']), ctx);
    const stay = await svc.start(SCHOOL, { studentId: S2, residenceId: res, roomId: ROOM_A, bed: 'A', startDate: '2027-01-04' }, ctx);
    expect(stay.status).toBe('active');
    expect(stay.warnings).toEqual([
      { code: 'ROOM_RULE_MISMATCH', meta: { rule: 'sex' } },
      { code: 'ROOM_RULE_MISMATCH', meta: { rule: 'gradeLevel' } },
    ]);
    const moved = await svc.move(SCHOOL, stay.residencyId, { residenceId: res, roomId: ROOM_B, bed: 'A', date: '2027-01-10' }, ctx);
    expect(moved.warnings).toEqual([{ code: 'ROOM_RULE_MISMATCH', meta: { rule: 'gradeLevel' } }]);
  });

  it('refuses a bed in an out-of-use room with its reason', async () => {
    flags(ON);
    const { svc } = build();
    const res = await setUp(svc);
    await svc.saveRoom(SCHOOL, res, ROOM_A, room({ outOfUse: { reason: 'Ceiling repair' } }), ctx);
    await expect(svc.start(SCHOOL, { studentId: S1, residenceId: res, roomId: ROOM_A, bed: 'A', startDate: '2027-01-04' }, ctx))
      .rejects.toMatchObject({ response: { code: 'ROOM_OUT_OF_USE', meta: { reason: 'Ceiling repair' } } });
  });

  it('with the switch off: refuses the new fields, computes no warnings, hides the fields and keeps them on a later save', async () => {
    flags(ON);
    const { svc, student } = build();
    student(S2, 'male', SCHOOL, { currentGradeLevel: '6' });
    const res = await setUp(svc);
    await svc.saveRoom(SCHOOL, res, ROOM_A, room({ floor: '2', suits: { sex: 'female' } }), ctx);
    flags({ acadResidential: 'on' });
    expect(await code(svc.saveRoom(SCHOOL, res, ROOM_B, room({ floor: '1' }, '102', ['A']), ctx))).toBe('RESIDENCE_ROOM_RULES_DISABLED');
    const resaved = await svc.saveRoom(SCHOOL, res, ROOM_A, room({}, '101', ['A', 'B', 'C']), ctx);
    expect(resaved).not.toHaveProperty('floor');
    const occ = await svc.occupancy(SCHOOL, res, ctx);
    expect(occ.rooms.find((r) => r.roomId === ROOM_A)).not.toHaveProperty('suits');
    const stay = await svc.start(SCHOOL, { studentId: S2, residenceId: res, roomId: ROOM_A, bed: 'C', startDate: '2027-01-04' }, ctx);
    expect(stay.warnings).toBeUndefined();
    flags(ON);
    expect((await svc.occupancy(SCHOOL, res, ctx)).rooms.find((r) => r.roomId === ROOM_A)).toMatchObject({ floor: '2', suits: { sex: 'female' } });
  });

  it('a room with no rule warns nobody, and a student with no grade fails a grade rule', () => {
    expect(roomRuleWarnings({}, { gender: 'male', currentGradeLevel: '6' } as any)).toEqual([]);
    expect(roomRuleWarnings({ suits: { gradeLevels: ['ukg'] } }, { gender: 'male', currentGradeLevel: 'UKG' } as any)).toEqual([]);
    expect(roomRuleWarnings({ suits: { gradeLevels: ['8'] } }, { gender: 'male' } as any)).toEqual([{ code: 'ROOM_RULE_MISMATCH', meta: { rule: 'gradeLevel' } }]);
  });
});
