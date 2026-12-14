import { ConflictException, NotFoundException } from '@nestjs/common';
import { createDayRoutineSchema } from '@aibrains/shared-types';
import { findOverlappingBlocks, routineAppliesOn } from './day-routine.rules';
import { DayRoutineService } from './day-routine.service';

const b = (name: string, startTime: string, endTime: string) => ({ name, startTime, endTime, kind: 'other' });

describe('day routine rules (#1692)', () => {
  it('accepts a block that crosses midnight and refuses a zero-length one', () => {
    const ok = createDayRoutineSchema.safeParse({ name: 'Night', scope: 'hostel', effectiveDate: '2026-12-01', blocks: [b('Sleep', '21:30', '04:00')] });
    expect(ok.success).toBe(true);
    const bad = createDayRoutineSchema.safeParse({ name: 'x', effectiveDate: '2026-12-01', blocks: [b('Zero', '10:00', '10:00')] });
    expect(bad.success).toBe(false);
  });

  it('finds overlaps across midnight but allows back-to-back blocks', () => {
    expect(findOverlappingBlocks([b('Sleep', '21:30', '04:00'), b('Wake', '04:00', '05:30')])).toBeUndefined();
    expect(findOverlappingBlocks([b('Sleep', '21:30', '04:30'), b('Wake', '04:00', '05:30')])).toBeDefined();
    expect(findOverlappingBlocks([b('Study', '19:00', '21:00'), b('Late', '20:00', '22:00')])).toBeDefined();
  });

  it('scopes by date window, weekday and grade', () => {
    const r = { isActive: true, effectiveDate: '2026-12-01', endDate: '2026-12-31', weekdays: [6], gradeLevels: ['5'] };
    expect(routineAppliesOn(r, '2026-12-12', '5')).toBe(true);
    expect(routineAppliesOn(r, '2026-12-13', '5')).toBe(false);
    expect(routineAppliesOn(r, '2026-12-12', '6')).toBe(false);
    expect(routineAppliesOn(r, '2026-12-12')).toBe(false);
    expect(routineAppliesOn(r, '2027-01-02', '5')).toBe(false);
    expect(routineAppliesOn({ isActive: true, effectiveDate: '2026-12-01' }, '2026-12-13')).toBe(true);
  });
});

describe('DayRoutineService (#1692)', () => {
  const rows = new Map<string, any>();
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    putItem: jest.fn(async (_c: unknown, item: any) => { rows.set(item.entityKey, item); }),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows.get(key) ?? null),
    query: jest.fn(async () => ({ items: [...rows.values()], lastEvaluatedKey: undefined })),
  };
  const audit: any = { emit: jest.fn() };
  const ctx: any = { tenantId: 't', userId: 'u', email: 'e', globalRole: 'TenantAdmin', jwtToken: 'j' };
  const svc = new DayRoutineService(ddb, audit);

  beforeEach(() => { rows.clear(); jest.clearAllMocks(); });

  const dto = (over: object = {}) => ({ name: 'Boarding', scope: 'hostel' as const, effectiveDate: '2026-12-01', blocks: [b('Wake', '04:00', '05:30'), b('Sleep', '21:30', '04:00')], ...over });

  it('creates, audits, and returns blocks ordered by start', async () => {
    const r = await svc.create('s1', dto() as any, ctx);
    expect(r.blocks.map((x) => x.name)).toEqual(['Wake', 'Sleep']);
    expect(audit.emit).toHaveBeenCalledWith(ctx, expect.objectContaining({ targetEntity: 'DAY_ROUTINE', action: 'create' }));
    expect([...rows.keys()][0]).toMatch(/^SCHOOL#s1#ROUTINE#/);
  });

  it('refuses overlapping blocks with a stable code', async () => {
    await expect(svc.create('s1', dto({ blocks: [b('A', '10:00', '12:00'), b('B', '11:00', '13:00')] }) as any, ctx)).rejects.toMatchObject({ response: { code: 'ROUTINE_BLOCKS_OVERLAP' } });
    expect(ddb.putItem).not.toHaveBeenCalled();
    await expect(svc.create('s1', dto({ blocks: [b('A', '10:00', '12:00'), b('B', '11:00', '13:00')] }) as any, ctx)).rejects.toBeInstanceOf(ConflictException);
  });

  it('lists only routines in effect for the date and grade (Today read)', async () => {
    await svc.create('s1', dto({ name: 'Grade 5', gradeLevels: ['5'] }) as any, ctx);
    await svc.create('s1', dto({ name: 'Whole school' }) as any, ctx);
    const five = await svc.list('s1', { date: '2026-12-14', gradeLevel: '5' }, ctx);
    expect(five.items.map((i) => i.name)).toEqual(['Grade 5', 'Whole school']);
    const six = await svc.list('s1', { date: '2026-12-14', gradeLevel: '6' }, ctx);
    expect(six.items.map((i) => i.name)).toEqual(['Whole school']);
  });

  it('updates, then soft-deletes so reads answer ROUTINE_NOT_FOUND', async () => {
    const { routineId } = await svc.create('s1', dto() as any, ctx);
    const u = await svc.update('s1', routineId, { name: 'Renamed', endDate: '2026-12-31' }, ctx);
    expect(u.name).toBe('Renamed');
    await svc.remove('s1', routineId, ctx);
    await expect(svc.get('s1', routineId, ctx)).rejects.toBeInstanceOf(NotFoundException);
    expect((await svc.list('s1', {}, ctx)).items).toHaveLength(0);
  });
});

describe('BellScheduleController ?kind=routine dispatch (#1692)', () => {
  const { BellScheduleController } = require('./bell-schedule.controller');
  const tenant: any = { userId: 'u', tenantId: 't', email: 'e', globalRole: 'TenantAdmin' };
  const req: any = { headers: { authorization: 'Bearer j' } };
  const bells: any = { createBellSchedule: jest.fn().mockResolvedValue({ kind: 'bell' }), deleteBellSchedule: jest.fn() };
  const routines: any = { create: jest.fn().mockResolvedValue({ kind: 'routine' }), list: jest.fn().mockResolvedValue({ items: [] }), get: jest.fn(), update: jest.fn(), remove: jest.fn() };
  const controller = new BellScheduleController(bells, routines);
  beforeEach(() => jest.clearAllMocks());

  it('routes kind=routine to the routine service, and never to bells', async () => {
    const body = { name: 'Boarding', scope: 'hostel', effectiveDate: '2026-12-01', blocks: [b('Wake', '04:00', '05:30')] };
    expect(await controller.createBellSchedule('s1', body, 'routine', tenant, req)).toEqual({ kind: 'routine' });
    expect(routines.create).toHaveBeenCalledWith('s1', expect.objectContaining({ name: 'Boarding', scope: 'hostel' }), expect.anything());
    expect(bells.createBellSchedule).not.toHaveBeenCalled();
    await controller.listBellSchedules('s1', {}, { kind: 'routine', date: '2026-12-14', gradeLevel: '5' }, tenant, req);
    expect(routines.list).toHaveBeenCalledWith('s1', { date: '2026-12-14', gradeLevel: '5' }, expect.anything());
    await controller.deleteBellSchedule('s1', 'r1', 'routine', tenant, req);
    expect(routines.remove).toHaveBeenCalledWith('s1', 'r1', expect.anything());
    expect(bells.deleteBellSchedule).not.toHaveBeenCalled();
  });

  it('refuses an invalid routine body with a validation error', async () => {
    await expect(controller.createBellSchedule('s1', { name: '' }, 'routine', tenant, req)).rejects.toMatchObject({ status: 400 });
    expect(routines.create).not.toHaveBeenCalled();
  });

  it('without kind, a bell body is validated against the bell schema as before', async () => {
    await expect(controller.createBellSchedule('s1', {}, undefined, tenant, req)).rejects.toMatchObject({ status: 400 });
    expect(bells.createBellSchedule).not.toHaveBeenCalled();
  });
});
