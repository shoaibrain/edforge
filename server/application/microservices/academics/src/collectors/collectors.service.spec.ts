import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { CollectorsService, CollectorKeys, type CollectorRow } from './collectors.service';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const CHILD = '33333333-3333-4333-8333-333333333333';
const FRIEND = '44444444-4444-4444-8444-444444444444';
const STRANGER = '66666666-6666-4666-8666-666666666666';
const ENTRY = '55555555-5555-4555-8555-555555555555';

const ctx = (role: string, userId = 'user-1'): RequestContext => ({ tenantId: TENANT, userId, role, jwtToken: 't' } as RequestContext);
const guardianOf = (...ids: string[]): DataScope => ({ type: 'student', schoolId: SCHOOL, studentIds: ids, role: 'Parent' });
const principal: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Principal' };
const teacher: DataScope = { type: 'section', schoolId: SCHOOL, studentIds: [CHILD], role: 'Teacher' };

const studentRow = (studentId: string) => ({
  studentId, firstName: 'Ada', status: 'active', primarySchoolId: SCHOOL, createdAt: '2026-08-01T00:00:00.000Z',
  guardians: [
    { guardianId: 'g-1', relationship: 'Mother', firstName: 'Mara', lastName: 'Lind', email: 'm@example.com', phone: '+10000000000', isPrimary: true, hasPortalAccess: true, canPickup: true, userId: 'parent-1' },
    { guardianId: 'g-2', relationship: 'Uncle', firstName: 'Ron', lastName: 'Lind', isPrimary: false, hasPortalAccess: false, canPickup: false },
  ],
});

function collector(over: Partial<CollectorRow> = {}): CollectorRow {
  return {
    tenantId: TENANT, entityKey: CollectorKeys.collector(SCHOOL, CHILD, ENTRY), entityType: 'STUDENT_COLLECTOR',
    collectorId: ENTRY, schoolId: SCHOOL, studentId: CHILD, name: 'Pat Moss', relationship: 'Neighbour',
    kind: 'todayOnly', validOn: '2026-12-17', status: 'active', addedBy: { userId: 'parent-1', name: 'Mara Lind', role: 'Guardian' },
    isActive: true, createdAt: '2026-12-17T01:00:00.000Z', createdBy: 'parent-1', updatedAt: '2026-12-17T01:00:00.000Z', updatedBy: 'parent-1', version: 1,
    ...over,
  };
}

function setup(scope: DataScope, opts: { rows?: CollectorRow[]; stored?: Record<string, unknown>; wardenOf?: string[] } = {}) {
  const stored: Record<string, unknown> = {
    [`STUDENT#${CHILD}`]: studentRow(CHILD),
    [`STUDENT#${FRIEND}`]: studentRow(FRIEND),
    ...opts.stored,
  };
  const dynamoDb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('academics'),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: string, key: string) => stored[key] ?? null),
    query: jest.fn().mockImplementation(async (_c: unknown, _t: string, prefix: string) => ({
      items: prefix.startsWith('COLLECTOR#') ? (opts.rows ?? []).filter((r) => r.entityKey.startsWith(prefix)) : [],
    })),
  };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    checkStudentInScope: jest.fn().mockImplementation(async (s: DataScope, id: string) => s.type === 'school' || (s.studentIds ?? []).includes(id)),
  };
  const identityClient = {
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getOwnStaffId: jest.fn().mockResolvedValue({ staffId: 'staff-1', failed: false }),
    getStaffIfExists: jest.fn().mockResolvedValue({ staffId: 'staff-1', firstName: 'Lee', lastSurname: 'Park' }),
  };
  const wardens = { wardenOf: jest.fn().mockResolvedValue(new Set(opts.wardenOf ?? [])) };
  const audit = { commit: jest.fn().mockResolvedValue('committed') };
  const service = new CollectorsService(dynamoDb as never, dataScope as never, identityClient as never, wardens as never, audit as never);
  return { service, audit, dynamoDb };
}

describe('CollectorsService (#2431)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCollectors: 'on' } });
    jest.useFakeTimers({ now: new Date('2026-12-17T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });

  const oneDay = { name: 'Pat Moss', relationship: 'Neighbour', kind: 'todayOnly' as const };

  it('is 404 while the flag is off, and the rider read is empty', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const { service } = setup(guardianOf(CHILD));
    await expect(service.list(SCHOOL, CHILD, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'COLLECTORS_DISABLED' } });
    await expect(service.add(SCHOOL, CHILD, oneDay, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'COLLECTORS_DISABLED' } });
    await expect(service.listCollectorsForRiders(SCHOOL, [CHILD], '2026-12-17', ctx('Staff'))).resolves.toEqual({});
  });

  it('refuses a guardian of another child as not found', async () => {
    const { service, audit } = setup(guardianOf(FRIEND));
    await expect(service.list(SCHOOL, CHILD, ctx('Parent'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.add(SCHOOL, CHILD, oneDay, ctx('Parent'))).rejects.toBeInstanceOf(NotFoundException);
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('refuses a teacher who is neither guardian, administration nor warden', async () => {
    const { service } = setup(teacher);
    await expect(service.list(SCHOOL, CHILD, ctx('Teacher'))).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND' } });
  });

  it('lists guardians who can collect and added entries without any contact detail', async () => {
    const { service } = setup(guardianOf(CHILD), { rows: [collector()] });
    const out = await service.list(SCHOOL, CHILD, ctx('Parent', 'parent-1'));
    expect(out.items.map((c) => [c.name, c.source])).toEqual([['Mara Lind', 'guardian'], ['Pat Moss', 'added']]);
    const text = JSON.stringify(out);
    expect(text).not.toContain('example.com');
    expect(text).not.toContain('+1000');
  });

  it('adds a today-only entry for today with a ttl, audited in the same write', async () => {
    const { service, audit } = setup(guardianOf(CHILD));
    const out = await service.add(SCHOOL, CHILD, oneDay, ctx('Parent', 'parent-1'));
    expect(out.collector).toMatchObject({ kind: 'todayOnly', validOn: '2026-12-17', status: 'active', addedBy: { name: 'Mara Lind', role: 'Guardian' } });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put.Item.ttl).toBe(Date.parse('2026-12-19T00:00:00Z') / 1000);
    expect(items[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(events[0].action).toBe('STUDENT_COLLECTOR_ADDED');
  });

  it('refuses a guardian adding a standing entry or a day in the past', async () => {
    const { service } = setup(guardianOf(CHILD));
    await expect(service.add(SCHOOL, CHILD, { ...oneDay, kind: 'standing' }, ctx('Parent'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.add(SCHOOL, CHILD, { ...oneDay, validOn: '2026-12-16' }, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'COLLECTOR_DAY_OUT_OF_RANGE' } });
  });

  it('lets the administration add a standing entry', async () => {
    const { service } = setup(principal);
    const out = await service.add(SCHOOL, CHILD, { ...oneDay, kind: 'standing' }, ctx('Principal', 'staff-user'));
    expect(out.collector).toMatchObject({ kind: 'standing', status: 'active', addedBy: { name: 'Lee Park', role: 'Principal' } });
    expect(out.collector.validOn).toBeUndefined();
  });

  it('stops counting a today-only entry after its day', async () => {
    const { service } = setup(guardianOf(CHILD), { rows: [collector({ validOn: '2026-12-16' }), collector({ collectorId: 'later', entityKey: CollectorKeys.collector(SCHOOL, CHILD, 'later'), validOn: '2026-12-18' })] });
    const out = await service.list(SCHOOL, CHILD, ctx('Parent', 'parent-1'));
    expect(out.items.filter((c) => c.source === 'added').map((c) => c.validOn)).toEqual(['2026-12-18']);
    const riders = await service.listCollectorsForRiders(SCHOOL, [CHILD], '2026-12-17', ctx('Staff'));
    expect(riders[CHILD].items.map((c) => c.source)).toEqual(['guardian']);
  });

  it("shows the second parent the first parent's choice for that day", async () => {
    const { service, audit } = setup(guardianOf(CHILD), { rows: [collector({ addedBy: { userId: 'parent-1', name: 'Mara Lind', role: 'Guardian' } })] });
    const out = await service.add(SCHOOL, CHILD, { ...oneDay, name: 'Sam Roe' }, ctx('Parent', 'parent-2'));
    expect(out.earlierChoices.map((c) => [c.name, c.addedBy.name])).toEqual([['Pat Moss', 'Mara Lind']]);
    expect(audit.commit.mock.calls[0][3][0].after.earlierChoiceIds).toEqual([ENTRY]);
  });

  it('keeps a friend of another family waiting until a guardian of that family accepts', async () => {
    const { service, audit } = setup(guardianOf(CHILD));
    const out = await service.add(SCHOOL, CHILD, { ...oneDay, relationship: 'Friend', otherFamilyStudentId: FRIEND }, ctx('Parent', 'parent-1'));
    expect(out.collector.status).toBe('awaitingAcceptance');
    const items = audit.commit.mock.calls[0][2];
    expect(items[1].Put.Item.entityKey).toBe(CollectorKeys.ask(SCHOOL, FRIEND, out.collector.collectorId));

    const waiting = collector({ status: 'awaitingAcceptance', otherFamilyStudentId: FRIEND });
    const stored = { [CollectorKeys.collector(SCHOOL, CHILD, ENTRY)]: waiting };
    const own = setup(guardianOf(CHILD), { stored });
    await expect(own.service.accept(SCHOOL, CHILD, ENTRY, ctx('Parent'))).rejects.toBeInstanceOf(NotFoundException);

    const friend = setup(guardianOf(FRIEND), { stored });
    const accepted = await friend.service.accept(SCHOOL, CHILD, ENTRY, ctx('Parent', 'friend-parent'));
    expect(accepted.status).toBe('active');
    const [, , acceptItems, events] = friend.audit.commit.mock.calls[0];
    expect(acceptItems[0].Update.ConditionExpression).toContain('#status = :awaiting');
    expect(acceptItems[1].Delete.Key.entityKey).toBe(CollectorKeys.ask(SCHOOL, FRIEND, ENTRY));
    expect(events[0].action).toBe('STUDENT_COLLECTOR_ACCEPTED');
  });

  it('leaves an entry still waiting off the rider list', async () => {
    const { service } = setup(principal, { rows: [collector({ status: 'awaitingAcceptance', otherFamilyStudentId: FRIEND })] });
    const riders = await service.listCollectorsForRiders(SCHOOL, [CHILD], '2026-12-17', ctx('Staff'));
    expect(riders[CHILD].items.map((c) => c.source)).toEqual(['guardian']);
  });

  it('keeps never-hand-to to the administration', async () => {
    const parent = setup(guardianOf(CHILD));
    await expect(parent.service.addNeverHandTo(SCHOOL, CHILD, { name: 'Jo Doe' }, ctx('Parent'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(parent.service.removeNeverHandTo(SCHOOL, CHILD, ENTRY, ctx('Parent'))).rejects.toBeInstanceOf(ForbiddenException);
    const admin = setup(principal);
    const out = await admin.service.addNeverHandTo(SCHOOL, CHILD, { name: 'Jo Doe', note: 'Court order on file' }, ctx('Principal'));
    expect(out).toMatchObject({ name: 'Jo Doe', note: 'Court order on file' });
    expect(admin.audit.commit.mock.calls[0][3][0].action).toBe('STUDENT_NEVER_HAND_TO_ADDED');
  });

  it('lets a guardian remove a one-day entry but not a standing one', async () => {
    const standingKey = CollectorKeys.collector(SCHOOL, CHILD, 'standing-1');
    const stored = {
      [CollectorKeys.collector(SCHOOL, CHILD, ENTRY)]: collector(),
      [standingKey]: collector({ collectorId: 'standing-1', entityKey: standingKey, kind: 'standing', validOn: undefined }),
    };
    const { service, audit } = setup(guardianOf(CHILD), { stored });
    await service.remove(SCHOOL, CHILD, ENTRY, ctx('Parent'));
    expect(audit.commit.mock.calls[0][3][0].action).toBe('STUDENT_COLLECTOR_REMOVED');
    await expect(service.remove(SCHOOL, CHILD, 'standing-1', ctx('Parent'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('lets a warden read a boarder of their residence and nobody else', async () => {
    const stored = {
      [`RES_STUDENT#${CHILD}`]: { schoolId: SCHOOL, residencyId: 'rcy-1' },
      [`RESIDENCY#${SCHOOL}#rcy-1`]: { residenceId: 'res-1' },
      [`STUDENT#${STRANGER}`]: studentRow(STRANGER),
    };
    const { service } = setup({ ...teacher, studentIds: [] }, { stored, wardenOf: ['res-1'] });
    await expect(service.list(SCHOOL, CHILD, ctx('Teacher'))).resolves.toMatchObject({ studentId: CHILD });
    await expect(service.list(SCHOOL, STRANGER, ctx('Teacher'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.add(SCHOOL, CHILD, oneDay, ctx('Teacher'))).rejects.toBeInstanceOf(ForbiddenException);
  });
});
