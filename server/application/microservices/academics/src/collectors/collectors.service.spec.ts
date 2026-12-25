import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { CollectorsService, CollectorKeys, normaliseName, type CollectorRow, type NeverHandToRow } from './collectors.service';
import type { DataScope } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const CHILD = '33333333-3333-4333-8333-333333333333';
const FRIEND = '44444444-4444-4444-8444-444444444444';
const STRANGER = '66666666-6666-4666-8666-666666666666';
const ENTRY = '55555555-5555-4555-8555-555555555555';
const UPLOAD = '77777777-7777-4777-8777-777777777777';
const ROUTE = '88888888-8888-4888-8888-888888888888';
const NEVER = '99999999-9999-4999-8999-999999999999';
const SECTION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const ctx = (role: string, userId = 'user-1'): RequestContext => ({ tenantId: TENANT, userId, role, jwtToken: 't' } as RequestContext);
const guardianOf = (...ids: string[]): DataScope => ({ type: 'student', schoolId: SCHOOL, studentIds: ids, role: 'Parent' });
const principal: DataScope = { type: 'school', schoolId: SCHOOL, role: 'Principal' };
const teacher: DataScope = { type: 'section', schoolId: SCHOOL, studentIds: [CHILD], role: 'Teacher' };

const studentRow = (studentId: string, firstName = 'Ada', lastName = 'Lind') => ({
  studentId, firstName, lastName, status: 'active', primarySchoolId: SCHOOL, createdAt: '2026-08-01T00:00:00.000Z',
  guardians: [
    { guardianId: 'g-1', relationship: 'mother', firstName: 'Mara', lastName: 'Lind', email: 'm@example.com', phone: '+10000000000', isPrimary: true, hasPortalAccess: true, canPickup: true, userId: 'parent-1' },
    { guardianId: 'g-2', relationship: 'Uncle', firstName: 'Ron', lastName: 'Lind', isPrimary: false, hasPortalAccess: false, canPickup: false },
  ],
});

function collector(over: Partial<CollectorRow> = {}): CollectorRow {
  return {
    tenantId: TENANT, entityKey: CollectorKeys.collector(SCHOOL, CHILD, ENTRY), entityType: 'STUDENT_COLLECTOR',
    collectorId: ENTRY, schoolId: SCHOOL, studentId: CHILD, name: 'Pat Moss', relationship: 'Neighbour',
    kind: 'dated', validOn: ['2026-12-17'], status: 'active', addedBy: { userId: 'parent-1', name: 'Mara Lind', relation: 'Mother' },
    isActive: true, createdAt: '2026-12-17T01:00:00.000Z', createdBy: 'parent-1', updatedAt: '2026-12-17T01:00:00.000Z', updatedBy: 'parent-1', version: 1,
    ...over,
  };
}

function never(over: Partial<NeverHandToRow> = {}): NeverHandToRow {
  return {
    tenantId: TENANT, entityKey: CollectorKeys.neverHandTo(SCHOOL, CHILD, NEVER), entityType: 'STUDENT_NEVER_HAND_TO',
    entryId: NEVER, schoolId: SCHOOL, studentId: CHILD, name: 'Jo Doe', note: 'Court order on file', isActive: true,
    createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'staff-user', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'staff-user', version: 1,
    ...over,
  };
}

interface SetupOpts {
  rows?: CollectorRow[];
  never?: NeverHandToRow[];
  stored?: Record<string, unknown>;
  wardenOf?: string[];
  routes?: unknown[];
  riders?: unknown[];
  ownSections?: unknown[];
  sectionMembers?: unknown[];
  scan?: { contentType: string; contentLength: number; scan: string } | null;
  head?: number[];
}

function setup(scope: DataScope, opts: SetupOpts = {}) {
  const stored: Record<string, unknown> = {
    [`STUDENT#${CHILD}`]: studentRow(CHILD),
    [`STUDENT#${FRIEND}`]: studentRow(FRIEND, 'Bea', 'moss'),
    ...opts.stored,
  };
  const byPrefix = (prefix: string): unknown[] => {
    if (prefix.startsWith('COLLECTOR#')) return (opts.rows ?? []).filter((r) => r.entityKey.startsWith(prefix));
    if (prefix.startsWith('NEVER_HAND_TO#')) return (opts.never ?? []).filter((r) => r.entityKey.startsWith(prefix));
    if (prefix.startsWith('TRANSPORT_ROUTE#')) return opts.routes ?? [];
    if (prefix.startsWith('TRANSPORT_RIDER#')) return opts.riders ?? [];
    return [];
  };
  const dynamoDb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('academics'),
    getItem: jest.fn().mockImplementation(async (_c: unknown, _t: string, key: string) => stored[key] ?? null),
    putItem: jest.fn().mockImplementation(async (_c: unknown, item: { entityKey: string }) => { stored[item.entityKey] = item; }),
    query: jest.fn().mockImplementation(async (_c: unknown, _t: string, prefix: string) => ({ items: byPrefix(prefix) })),
    queryGSI: jest.fn().mockImplementation(async (_c: unknown, index: string) => ({ items: index === 'GSI2' ? opts.ownSections ?? [] : opts.sectionMembers ?? [] })),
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
  const storage = {
    uploadUrl: jest.fn().mockResolvedValue('https://upload.invalid/put'),
    inspect: jest.fn().mockResolvedValue(opts.scan === undefined ? { contentType: 'image/jpeg', contentLength: 2048, scan: 'clean' } : opts.scan),
    firstBytes: jest.fn().mockResolvedValue(Uint8Array.from(opts.head ?? [0xff, 0xd8, 0xff, 0xe0])),
    readSmall: jest.fn().mockResolvedValue(Buffer.from('jpeg')),
    downloadUrl: jest.fn().mockResolvedValue('https://download.invalid/get'),
  };
  const service = new CollectorsService(dynamoDb as never, dataScope as never, identityClient as never, wardens as never, audit as never, storage as never);
  return { service, audit, dynamoDb, storage, stored };
}

const wardenStay = {
  [`RES_STUDENT#${CHILD}`]: { schoolId: SCHOOL, residencyId: 'rcy-1' },
  [`RESIDENCY#${SCHOOL}#rcy-1`]: { residenceId: 'res-1' },
};

describe('CollectorsService (#2431)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCollectors: 'on' } });
    jest.useFakeTimers({ now: new Date('2026-12-17T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });

  const oneDay = { name: 'Pat Moss', relationship: 'Neighbour', kind: 'dated' as const, idempotencyKey: 'key-0001' };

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

  // A guardian under a custody or no-contact restriction (`contactRestricted`).
  const restrictedStudent = () => {
    const row = studentRow(CHILD);
    row.guardians.push({ guardianId: 'g-3', relationship: 'father', firstName: 'Ray', lastName: 'Lind', isPrimary: false, hasPortalAccess: true, canPickup: true, userId: 'parent-3', contactRestricted: true } as never);
    return { [`STUDENT#${CHILD}`]: row };
  };

  it('refuses a restricted guardian everything, as if the child were not there', async () => {
    const { service, audit } = setup(guardianOf(CHILD), { stored: restrictedStudent(), rows: [collector()] });
    const parent = ctx('Parent', 'parent-3');
    const calls = [
      () => service.list(SCHOOL, CHILD, parent),
      () => service.add(SCHOOL, CHILD, oneDay, parent),
      () => service.createPhotoUpload(SCHOOL, CHILD, { fileType: 'image/jpeg', fileSize: 2048 } as never, parent),
      () => service.requests(SCHOOL, CHILD, parent),
      () => service.friendCandidates(SCHOOL, CHILD, parent),
      () => service.remove(SCHOOL, CHILD, ENTRY, parent),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ response: { code: 'STUDENT_NOT_FOUND' } });
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('leaves a restricted guardian out of who can collect', async () => {
    const { service } = setup(principal, { stored: restrictedStudent() });
    const out = await service.list(SCHOOL, CHILD, ctx('Principal'));
    expect(out.items.map((c) => c.name)).toEqual(['Mara Lind']);
    const riders = await service.listCollectorsForRiders(SCHOOL, [CHILD], '2026-12-17', ctx('Staff'));
    expect(riders[CHILD].items.map((c) => c.name)).toEqual(['Mara Lind']);
  });

  it('holds for an office check what a guardian added before they were restricted', async () => {
    const rows = [collector({ addedBy: { userId: 'parent-3', name: 'Ray Lind', relation: 'Father' } })];
    const { service } = setup(principal, { stored: restrictedStudent(), rows });
    const out = await service.list(SCHOOL, CHILD, ctx('Principal'));
    expect(out.items.find((c) => c.name === 'Pat Moss')?.status).toBe('needsOfficeCheck');
    const riders = await service.listCollectorsForRiders(SCHOOL, [CHILD], '2026-12-17', ctx('Staff'));
    expect(riders[CHILD].items.map((c) => c.name)).toEqual(['Mara Lind']);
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

  it('adds a dated entry for today with a ttl, audited in the same write', async () => {
    const { service, audit } = setup(guardianOf(CHILD));
    const out = await service.add(SCHOOL, CHILD, oneDay, ctx('Parent', 'parent-1'));
    expect(out.collector).toMatchObject({ kind: 'dated', validOn: ['2026-12-17'], status: 'active', addedBy: { name: 'Mara Lind', relation: 'Mother' } });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[0].Put.Item.ttl).toBe(Date.parse('2026-12-19T00:00:00Z') / 1000);
    expect(items[0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(events[0].action).toBe('STUDENT_COLLECTOR_ADDED');
  });

  it('refuses a guardian adding a standing entry or a day in the past', async () => {
    const { service } = setup(guardianOf(CHILD));
    await expect(service.add(SCHOOL, CHILD, { ...oneDay, kind: 'standing' }, ctx('Parent'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.add(SCHOOL, CHILD, { ...oneDay, validOn: ['2026-12-16'] }, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'COLLECTOR_DAY_OUT_OF_RANGE' } });
    await expect(service.add(SCHOOL, CHILD, { ...oneDay, validOn: ['2026-12-18', '2027-01-01'] }, ctx('Parent'))).rejects.toMatchObject({ response: { code: 'COLLECTOR_DAY_OUT_OF_RANGE' } });
  });

  it('lets the administration add a standing entry', async () => {
    const { service } = setup(principal);
    const out = await service.add(SCHOOL, CHILD, { ...oneDay, kind: 'standing' }, ctx('Principal', 'staff-user'));
    expect(out.collector).toMatchObject({ kind: 'standing', status: 'active', addedBy: { name: 'Lee Park', relation: 'Principal' } });
    expect(out.collector.validOn).toBeUndefined();
  });

  it('stops counting a dated entry after its last date', async () => {
    const { service } = setup(guardianOf(CHILD), { rows: [collector({ validOn: ['2026-12-15', '2026-12-16'] }), collector({ collectorId: 'later', entityKey: CollectorKeys.collector(SCHOOL, CHILD, 'later'), validOn: ['2026-12-18'] })] });
    const out = await service.list(SCHOOL, CHILD, ctx('Parent', 'parent-1'));
    expect(out.items.filter((c) => c.source === 'added').map((c) => c.validOn)).toEqual([['2026-12-18']]);
    const riders = await service.listCollectorsForRiders(SCHOOL, [CHILD], '2026-12-17', ctx('Staff'));
    expect(riders[CHILD].items.map((c) => c.source)).toEqual(['guardian']);
  });

  it("shows the second parent the first parent's choice for any shared date", async () => {
    const { service, audit } = setup(guardianOf(CHILD), { rows: [collector({ validOn: ['2026-12-17', '2026-12-20'] })] });
    const out = await service.add(SCHOOL, CHILD, { ...oneDay, name: 'Sam Roe', validOn: ['2026-12-20', '2026-12-21'] }, ctx('Parent', 'parent-2'));
    expect(out.alreadyChosen.map((c) => [c.name, c.addedBy.name, c.addedBy.relation])).toEqual([['Pat Moss', 'Mara Lind', 'Mother']]);
    expect(audit.commit.mock.calls[0][3][0].after.alreadyChosenIds).toEqual([ENTRY]);
    const apart = setup(guardianOf(CHILD), { rows: [collector({ validOn: ['2026-12-17'] })] });
    expect((await apart.service.add(SCHOOL, CHILD, { ...oneDay, validOn: ['2026-12-18'] }, ctx('Parent', 'parent-2'))).alreadyChosen).toEqual([]);
  });

  it('counts each date of a dated entry separately for the crew, with one ttl after the last', async () => {
    const { service, audit } = setup(guardianOf(CHILD));
    const out = await service.add(SCHOOL, CHILD, { ...oneDay, validOn: ['2026-12-22', '2026-12-18', '2026-12-18'] }, ctx('Parent', 'parent-1'));
    expect(out.collector.validOn).toEqual(['2026-12-18', '2026-12-22']);
    expect(audit.commit.mock.calls[0][2][0].Put.Item.ttl).toBe(Date.parse('2026-12-24T00:00:00Z') / 1000);
    const row = audit.commit.mock.calls[0][2][0].Put.Item as CollectorRow;
    const crew = setup(principal, { rows: [row] });
    for (const [day, seen] of [['2026-12-18', true], ['2026-12-19', false], ['2026-12-22', true]] as const) {
      const riders = await crew.service.listCollectorsForRiders(SCHOOL, [CHILD], day, ctx('Staff'));
      expect(riders[CHILD].items.some((c) => c.name === 'Pat Moss')).toBe(seen);
    }
  });

  it('returns the first answer when the same key is sent again', async () => {
    const { service, audit, stored } = setup(guardianOf(CHILD));
    const first = await service.add(SCHOOL, CHILD, oneDay, ctx('Parent', 'parent-1'));
    const [, , items] = audit.commit.mock.calls[0];
    expect(items[1].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    for (const it of items) if (it.Put) stored[it.Put.Item.entityKey] = it.Put.Item;
    const again = await service.add(SCHOOL, CHILD, oneDay, ctx('Parent', 'parent-1'));
    expect(again.collector.collectorId).toBe(first.collector.collectorId);
    expect(audit.commit).toHaveBeenCalledTimes(1);
  });

  it('returns the first answer when a repeat races the first write', async () => {
    const { service, audit, stored } = setup(guardianOf(CHILD));
    audit.commit.mockImplementationOnce(async (_c: unknown, _x: unknown, items: Array<{ Put?: { Item: { entityKey: string } } }>) => {
      for (const it of items) if (it.Put) stored[it.Put.Item.entityKey] = it.Put.Item;
      throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
    });
    const out = await service.add(SCHOOL, CHILD, oneDay, ctx('Parent', 'parent-1'));
    expect(out.collector.name).toBe('Pat Moss');
  });

  it('keeps a friend of another family waiting until a guardian of that family accepts', async () => {
    const { service, audit } = setup(guardianOf(CHILD));
    const out = await service.add(SCHOOL, CHILD, { ...oneDay, relationship: 'Friend', otherFamilyStudentId: FRIEND }, ctx('Principal', 'staff-user')).catch((e) => e);
    expect(out).toBeInstanceOf(ForbiddenException);
    const admin = setup(principal);
    const made = await admin.service.add(SCHOOL, CHILD, { ...oneDay, relationship: 'Friend', otherFamilyStudentId: FRIEND }, ctx('Principal', 'staff-user'));
    expect(made.collector.status).toBe('awaitingAcceptance');
    const items = admin.audit.commit.mock.calls[0][2];
    expect(items.find((i: { Put?: { Item: { entityType: string } } }) => i.Put?.Item.entityType === 'STUDENT_COLLECTOR_ASK').Put.Item.entityKey)
      .toBe(CollectorKeys.ask(SCHOOL, FRIEND, made.collector.collectorId));
    expect(audit.commit).not.toHaveBeenCalled();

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
    const out = await admin.service.addNeverHandTo(SCHOOL, CHILD, { name: 'Jo Doe', contactId: 'g-2', note: 'Court order on file' }, ctx('Principal'));
    expect(out).toMatchObject({ name: 'Jo Doe', contactId: 'g-2', note: 'Court order on file' });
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
    const stored = { ...wardenStay, [`STUDENT#${STRANGER}`]: studentRow(STRANGER) };
    const { service } = setup({ ...teacher, studentIds: [] }, { stored, wardenOf: ['res-1'] });
    await expect(service.list(SCHOOL, CHILD, ctx('Teacher'))).resolves.toMatchObject({ studentId: CHILD });
    await expect(service.list(SCHOOL, STRANGER, ctx('Teacher'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.add(SCHOOL, CHILD, oneDay, ctx('Teacher'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  describe('never-hand-to', () => {
    it('never sends the list to a guardian, not even empty', async () => {
      for (const list of [[], [never()]]) {
        const { service } = setup(guardianOf(CHILD), { never: list });
        const out = await service.list(SCHOOL, CHILD, ctx('Parent', 'parent-1'));
        expect('neverHandTo' in out).toBe(false);
        expect(JSON.stringify(out)).not.toContain('Jo Doe');
        expect(JSON.stringify(out)).not.toContain('Court order');
      }
    });

    it('gives the administration full entries and the crew the name without the note', async () => {
      const admin = setup(principal, { never: [never({ contactId: 'g-9' })] });
      expect((await admin.service.list(SCHOOL, CHILD, ctx('Principal'))).neverHandTo).toEqual([{ entryId: NEVER, name: 'Jo Doe', contactId: 'g-9', note: 'Court order on file' }]);
      const riders = await admin.service.listCollectorsForRiders(SCHOOL, [CHILD], '2026-12-17', ctx('Staff'));
      expect(riders[CHILD].neverHandTo).toEqual([{ name: 'Jo Doe' }]);
    });

    it('withholds a record guardian named by contact id, whatever the entry calls them', async () => {
      const { service } = setup(principal, { never: [never({ name: 'Someone else', contactId: 'g-1' })] });
      const riders = await service.listCollectorsForRiders(SCHOOL, [CHILD], '2026-12-17', ctx('Staff'));
      expect(riders[CHILD].items).toEqual([]);
      const admin = await service.list(SCHOOL, CHILD, ctx('Principal'));
      expect(admin.items.find((c) => c.collectorId === 'g-1')?.status).toBe('needsOfficeCheck');
      expect(JSON.stringify(admin.items)).not.toContain('contactId');
    });

    it('withholds an added collector whose name matches once normalised', async () => {
      expect(normaliseName('  José   O\'Neil ')).toBe(normaliseName('jose oneil'));
      const { service } = setup(principal, { rows: [collector({ name: 'JO  DOÉ' })], never: [never()] });
      const riders = await service.listCollectorsForRiders(SCHOOL, [CHILD], '2026-12-17', ctx('Staff'));
      expect(riders[CHILD].items.map((c) => c.name)).toEqual(['Mara Lind']);
    });

    it('accepts a parent adding the blocked person, shows it as needing the office, and keeps it from the crew and the gate', async () => {
      const { service, audit } = setup(guardianOf(CHILD), { never: [never()] });
      const out = await service.add(SCHOOL, CHILD, { ...oneDay, name: 'Jo Doe', relationship: 'Father' }, ctx('Parent', 'parent-1'));
      expect(out.collector.status).toBe('needsOfficeCheck');
      expect(JSON.stringify(out)).not.toContain('Court order');
      const row = audit.commit.mock.calls[0][2][0].Put.Item as CollectorRow;
      expect(row.status).toBe('active');
      expect(audit.commit.mock.calls[0][3][0].after.withheld).toBe(true);

      const parentView = setup(guardianOf(CHILD), { rows: [row], never: [never()] });
      const listed = await parentView.service.list(SCHOOL, CHILD, ctx('Parent', 'parent-1'));
      expect(listed.items.find((c) => c.name === 'Jo Doe')?.status).toBe('needsOfficeCheck');

      const gate = setup(principal, { rows: [row], never: [never()], routes: [{ routeId: ROUTE, isActive: true }], riders: [{ studentId: CHILD, routeId: ROUTE, startsOn: '2026-09-01' }] });
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCollectors: 'on', acadTransport: 'on' } });
      const g = await gate.service.gate(SCHOOL, undefined, ctx('Principal'));
      expect(g.items[0].collectors.map((c) => c.name)).toEqual(['Mara Lind']);
      expect(g.items[0].neverHandTo).toEqual([{ name: 'Jo Doe' }]);
      const crew = await gate.service.listCollectorsForRiders(SCHOOL, [CHILD], '2026-12-17', ctx('Staff'));
      expect(crew[CHILD].items.map((c) => c.name)).toEqual(['Mara Lind']);
    });

    it('gives a warden the names only and leaves withheld collectors out', async () => {
      const { service } = setup({ ...teacher, studentIds: [] }, { stored: wardenStay, wardenOf: ['res-1'], rows: [collector({ name: 'Jo Doe' })], never: [never()] });
      const out = await service.list(SCHOOL, CHILD, ctx('Teacher'));
      expect(out.items.map((c) => c.name)).toEqual(['Mara Lind']);
      expect(out.neverHandTo).toEqual([{ entryId: NEVER, name: 'Jo Doe' }]);
    });
  });

  describe('photos', () => {
    const upload = (over: Record<string, unknown> = {}) => ({
      [CollectorKeys.photoUpload(SCHOOL, CHILD, UPLOAD)]: {
        entityKey: CollectorKeys.photoUpload(SCHOOL, CHILD, UPLOAD), photoUploadId: UPLOAD, schoolId: SCHOOL, studentId: CHILD,
        storageKey: `tenants/${TENANT}/documents/${SCHOOL}/collector/${CHILD}/${UPLOAD}/v1/original`,
        fileType: 'image/jpeg', fileSize: 2048, uploadedBy: 'parent-1', ttl: Date.parse('2026-12-18T06:00:00Z') / 1000, ...over,
      },
    });

    it('stages an upload under the scanned documents prefix', async () => {
      const { service, dynamoDb, storage } = setup(guardianOf(CHILD));
      const out = await service.createPhotoUpload(SCHOOL, CHILD, { fileType: 'image/jpeg', fileSize: 2048 }, ctx('Parent', 'parent-1'));
      expect(out).toMatchObject({ uploadUrl: 'https://upload.invalid/put', uploadExpiresIn: 300 });
      const row = dynamoDb.putItem.mock.calls[0][1];
      expect(row.storageKey).toBe(`tenants/${TENANT}/documents/${SCHOOL}/collector/${CHILD}/${out.photoUploadId}/v1/original`);
      expect(storage.uploadUrl).toHaveBeenCalledWith('t', row.storageKey, 'image/jpeg', 2048);
    });

    it('takes a clean photo onto the collector once, and refuses one still scanning or not an image', async () => {
      const ok = setup(guardianOf(CHILD), { stored: upload() });
      const out = await ok.service.add(SCHOOL, CHILD, { ...oneDay, photoUploadId: UPLOAD }, ctx('Parent', 'parent-1'));
      expect(out.collector.photoVersion).toBe(UPLOAD);
      const items = ok.audit.commit.mock.calls[0][2];
      expect(items.find((i: { Update?: { UpdateExpression: string } }) => i.Update?.UpdateExpression === 'SET usedBy = :id').Update.ConditionExpression).toBe('attribute_not_exists(usedBy)');

      const scanning = setup(guardianOf(CHILD), { stored: upload(), scan: { contentType: 'image/jpeg', contentLength: 2048, scan: 'pending' } });
      await expect(scanning.service.add(SCHOOL, CHILD, { ...oneDay, photoUploadId: UPLOAD }, ctx('Parent', 'parent-1'))).rejects.toMatchObject({ response: { code: 'COLLECTOR_PHOTO_SCANNING' } });
      const fake = setup(guardianOf(CHILD), { stored: upload(), head: [0x25, 0x50, 0x44, 0x46, 0x2d] });
      await expect(fake.service.add(SCHOOL, CHILD, { ...oneDay, photoUploadId: UPLOAD }, ctx('Parent', 'parent-1'))).rejects.toMatchObject({ response: { code: 'COLLECTOR_PHOTO_REFUSED' } });
      const other = setup(guardianOf(CHILD), { stored: upload({ uploadedBy: 'parent-2' }) });
      await expect(other.service.add(SCHOOL, CHILD, { ...oneDay, photoUploadId: UPLOAD }, ctx('Parent', 'parent-1'))).rejects.toMatchObject({ response: { code: 'COLLECTOR_PHOTO_NOT_FOUND' } });
    });

    it('serves the 96px copy to the same callers as the read, and nothing to a stranger', async () => {
      const key = `tenants/${TENANT}/documents/${SCHOOL}/collector/${CHILD}/${UPLOAD}/v1/original`;
      const stored = { [CollectorKeys.collector(SCHOOL, CHILD, ENTRY)]: collector({ photoVersion: UPLOAD, photoKey: key }) };
      const parent = setup(guardianOf(CHILD), { stored });
      await expect(parent.service.readPhoto(SCHOOL, CHILD, ENTRY, '96', ctx('Parent', 'parent-1'))).resolves.toMatchObject({ kind: 'bytes', version: UPLOAD });
      expect(parent.storage.readSmall).toHaveBeenCalledWith('t', key.replace(/original$/, 'derived/w96.jpg'), expect.any(Number));
      expect(parent.audit.commit).not.toHaveBeenCalled();
      const full = await parent.service.readPhoto(SCHOOL, CHILD, ENTRY, undefined, ctx('Parent', 'parent-1'));
      expect(full.kind).toBe('redirect');
      expect(parent.audit.commit.mock.calls[0][3][0].action).toBe('STUDENT_COLLECTOR_PHOTO_VIEWED');
      const stranger = setup(guardianOf(FRIEND), { stored });
      await expect(stranger.service.readPhoto(SCHOOL, CHILD, ENTRY, '96', ctx('Parent'))).rejects.toBeInstanceOf(NotFoundException);
      const crew = setup(principal, { stored, never: [never({ name: 'Pat Moss' })] });
      await expect(crew.service.readPhotoForHandover(SCHOOL, CHILD, ENTRY, '96', ctx('Staff'))).rejects.toMatchObject({ response: { code: 'COLLECTOR_PHOTO_NOT_FOUND' } });
    });
  });

  describe('friend candidates', () => {
    const own = [{ studentId: CHILD, sectionId: SECTION, academicYearId: 'y2026', enrolledAt: '2026-08-01' }, { studentId: CHILD, sectionId: 'old', academicYearId: 'y2025', enrolledAt: '2025-08-01' }];
    const members = [{ studentId: CHILD, sectionId: SECTION }, { studentId: FRIEND, sectionId: SECTION }];

    it('lists only classmates, by token, first name and last initial', async () => {
      const { service, dynamoDb } = setup(guardianOf(CHILD), { ownSections: own, sectionMembers: members });
      const out = await service.friendCandidates(SCHOOL, CHILD, ctx('Parent', 'parent-1'));
      expect(out.items).toEqual([{ candidateToken: expect.any(String), firstName: 'Bea', lastInitial: 'M' }]);
      expect(JSON.stringify(out)).not.toContain(FRIEND);
      expect(dynamoDb.queryGSI).toHaveBeenCalledTimes(2);
      expect(dynamoDb.queryGSI.mock.calls[1][3]).toBe(`SEC_ENROLL#${SECTION}#`);
      const row = dynamoDb.putItem.mock.calls[0][1];
      expect(row.ttl).toBe(Date.parse('2026-12-18T06:00:00Z') / 1000);
    });

    it('is for the child\'s guardians only', async () => {
      const { service } = setup(principal, { ownSections: own, sectionMembers: members });
      await expect(service.friendCandidates(SCHOOL, CHILD, ctx('Principal'))).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('turns a token back into the other family, and refuses an unknown or expired one', async () => {
      const { service, audit } = setup(guardianOf(CHILD), { ownSections: own, sectionMembers: members });
      const [pick] = (await service.friendCandidates(SCHOOL, CHILD, ctx('Parent', 'parent-1'))).items;
      const out = await service.add(SCHOOL, CHILD, { ...oneDay, relationship: 'Friend', friendCandidateToken: pick.candidateToken }, ctx('Parent', 'parent-1'));
      expect(out.collector.status).toBe('awaitingAcceptance');
      expect(JSON.stringify(out)).not.toContain(FRIEND);
      expect(audit.commit.mock.calls[0][2][0].Put.Item.otherFamilyStudentId).toBe(FRIEND);

      await expect(service.add(SCHOOL, CHILD, { ...oneDay, idempotencyKey: 'key-0002', friendCandidateToken: 'nope.nope-nope-nope' }, ctx('Parent', 'parent-1')))
        .rejects.toMatchObject({ response: { code: 'COLLECTOR_FRIEND_TOKEN_INVALID' } });
      jest.setSystemTime(new Date('2026-12-18T07:00:00Z'));
      await expect(service.add(SCHOOL, CHILD, { ...oneDay, idempotencyKey: 'key-0003', friendCandidateToken: pick.candidateToken }, ctx('Parent', 'parent-1')))
        .rejects.toMatchObject({ response: { code: 'COLLECTOR_FRIEND_TOKEN_INVALID' } });
    });
  });

  describe('gate', () => {
    const opts = { routes: [{ routeId: ROUTE, isActive: true }, { routeId: 'closed', isActive: false }], riders: [{ studentId: CHILD, routeId: ROUTE, startsOn: '2026-09-01' }, { studentId: FRIEND, routeId: ROUTE, startsOn: '2027-01-05' }] };

    it('is off unless transport is on too', async () => {
      const { service } = setup(principal, opts);
      await expect(service.gate(SCHOOL, undefined, ctx('Principal'))).rejects.toMatchObject({ response: { code: 'TRANSPORT_DISABLED' } });
    });

    it('lists every current rider of every active route for the administration only', async () => {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCollectors: 'on', acadTransport: 'on' } });
      const { service, dynamoDb } = setup(principal, opts);
      const out = await service.gate(SCHOOL, '2026-12-17', ctx('Principal'));
      expect(out).toMatchObject({ date: '2026-12-17', items: [{ studentId: CHILD, routeId: ROUTE }] });
      expect(dynamoDb.query.mock.calls.filter((c) => String(c[2]).startsWith('TRANSPORT_RIDER#')).map((c) => c[2])).toEqual([`TRANSPORT_RIDER#${SCHOOL}#${ROUTE}#`]);
      const parent = setup(guardianOf(CHILD), opts);
      await expect(parent.service.gate(SCHOOL, undefined, ctx('Parent'))).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
