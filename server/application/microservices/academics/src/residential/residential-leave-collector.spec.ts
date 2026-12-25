/** The name on a leave pass, checked against who may and may not collect the student. */
import { createResidentialLeaveSchema, listResidentialLeavesQuerySchema } from '@aibrains/shared-types';
import { CollectorKeys } from '../collectors/collectors.service';
import { checkCollector } from './leave-collector-rules';
import { ROOM_A, S1, SCHOOL, build, code, ctx, flags, setUp } from './residential.test-kit';

afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const guardian = (firstName: string, lastName: string, relationship: string, over: object = {}) =>
  ({ guardianId: `g-${firstName}`, firstName, lastName, relationship, canPickup: true, ...over });
const father = guardian('John', 'Miller', 'father', { contactRestricted: true });
const mother = guardian('Sarah', 'Miller', 'mother');

describe('matching the written name', () => {
  const allowed = [{ first: 'Sarah', last: 'Miller', relationship: 'mother' }];
  const blocked = [{ first: 'John', last: 'Miller', relationship: 'father' }];
  const check = (written: string) => checkCollector(written, allowed, blocked);

  it.each([
    'John Miller', 'john  MILLER', 'Miller, John', 'Jóhn Miller', 'Mr. John Miller', 'John', 'Mr Miller', 'Miller', 'J. Miller',
    'Jon Miller', 'John Miler', 'Johnn', 'Sarah and John Miller', 'Sarah Miller and John', 'her father', 'Dad', 'Uncle John',
  ])('blocks "%s"', (written) => expect(check(written)).toBe('blocked'));

  it.each([
    ['John Michael', 'Miller', 'John Miller'], ['John Michael', 'Miller', 'John'], ['John Michael', 'Miller', 'Michael'],
    ['Mr Victor', 'Hale', 'Victor Hale'], ['Luis', 'Garcia Lopez', 'L. Garcia'], ['Luis', 'Garcia Lopez', 'Mr Garcia'], ['Luis', 'Garcia Lopez', 'Luis Lopez'],
  ])('blocks %s %s written as "%s"', (first, last, written) => expect(checkCollector(written, allowed, [{ first, last }])).toBe('blocked'));

  it.each(['Sarah Miller or Dad', 'Sarah Miller and her father', 'Sarah Miller, John'])('blocks "%s" although one person is listed', (written) => expect(check(written)).toBe('blocked'));

  it.each(['Collected by John', 'John will collect', 'John 5pm', 'John taxi', 'John (driver)', 'Miller driver', 'John Baker'])('blocks "%s"', (written) => expect(check(written)).toBe('blocked'));

  it('passes a listed person who shares a first name, and does not list a pass that also names a stranger', () => {
    expect(checkCollector('John Baker', [...allowed, { first: 'John', last: 'Baker' }], blocked)).toBe('listed');
    expect(check('Sarah Miller or Dennis Greene')).toBe('not_listed');
    expect(check('Sarah Miller at the gate 5pm')).toBe('listed');
  });

  it.each(['Johnson Lee', 'Samantha Lee'])('does not take "%s" for another person', (written) => {
    expect(checkCollector(written, allowed, [...blocked, { first: 'Sam', last: 'Reed' }])).toBe('not_listed');
  });

  it('tells apart names that differ only by a vowel sign, and reads the listed name in either order', () => {
    expect(checkCollector('रमा थापा', [{ first: 'राम', last: 'थापा' }], [])).toBe('not_listed');
    expect(check('Miller, Sarah')).toBe('listed');
  });

  it('knows the allowed person by full name, a shared surname included', () => {
    expect(check('Sarah Miller')).toBe('listed');
    expect(check('Sarah Miller, mother')).toBe('listed');
  });

  it('warns about anyone else', () => {
    expect(check('Dennis Greene, uncle')).toBe('not_listed');
    expect(check('Sarah')).toBe('not_listed');
    expect(check('her mother')).toBe('not_listed');
  });
});

describe('on a leave of absence', () => {
  const dto = (collectedBy?: string) => createResidentialLeaveSchema.parse({
    studentId: S1, expectedOut: '2026-11-28T09:00:00Z', expectedReturn: '2026-11-30T09:00:00Z', reason: 'Home', ...(collectedBy && { collectedBy }),
  });
  async function resident(guardians: object[] = [father, mother]) {
    flags({ acadResidential: 'enforce' });
    const built = build();
    built.student(S1, 'female', SCHOOL, { guardians });
    const residenceId = await setUp(built.svc);
    await built.svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-11-01' }, ctx);
    return built;
  }

  it('refuses a no-contact guardian and records the attempt', async () => {
    const { leaves, events } = await resident();
    expect(await code(leaves.create(SCHOOL, dto('John Miller'), ctx))).toBe('RESIDENTIAL_COLLECTOR_BLOCKED');
    expect(events.map((e) => e.action)).toContain('RESIDENTIAL_LEAVE_COLLECTOR_REFUSED');
    expect(events.map((e) => e.action)).not.toContain('RESIDENTIAL_LEAVE_REQUESTED');
  });

  it('accepts a listed person, and warns for someone who is not a guardian', async () => {
    const { leaves } = await resident();
    expect(await leaves.create(SCHOOL, dto('Dennis Greene'), ctx)).toMatchObject({ collectorCheck: 'not_listed' });
    const [open] = await leaves.list(SCHOOL, listResidentialLeavesQuerySchema.parse({}), ctx);
    expect(open.collectorCheck).toBe('not_listed');
  });

  it('refuses the approval and the exit once a restriction is added', async () => {
    const t = await resident([mother, { ...father, contactRestricted: false }]);
    const leave = await t.leaves.create(SCHOOL, dto('John Miller'), ctx);
    expect(leave.collectorCheck).toBe('listed');
    t.student(S1, 'female', SCHOOL, { guardians: [mother, father] });
    expect(await code(t.leaves.decide(SCHOOL, leave.leaveId, { decision: 'approve' }, ctx))).toBe('RESIDENTIAL_COLLECTOR_BLOCKED');
    t.student(S1, 'female', SCHOOL, { guardians: [mother, { ...father, contactRestricted: false }] });
    await t.leaves.decide(SCHOOL, leave.leaveId, { decision: 'approve' }, ctx);
    t.student(S1, 'female', SCHOOL, { guardians: [mother, father] });
    expect(await code(t.leaves.markOut(SCHOOL, leave.leaveId, {}, ctx))).toBe('RESIDENTIAL_COLLECTOR_BLOCKED');
    expect(await t.leaves.markOut(SCHOOL, leave.leaveId, { collectedBy: 'Sarah Miller' }, ctx)).toMatchObject({ status: 'out', collectedBy: 'Sarah Miller', collectorCheck: 'listed' });
  });

  it('checks who actually came, and the never-hand-to list', async () => {
    const t = await resident([mother]);
    t.ddb.rows.set(CollectorKeys.neverHandTo(SCHOOL, S1, 'n1'), { tenantId: 't', entityKey: CollectorKeys.neverHandTo(SCHOOL, S1, 'n1'), name: 'Victor Hale', isActive: true });
    expect(await code(t.leaves.create(SCHOOL, dto('Victor Hale'), ctx))).toBe('RESIDENTIAL_COLLECTOR_BLOCKED');
    const leave = await t.leaves.create(SCHOOL, dto('Sarah Miller'), ctx);
    await t.leaves.decide(SCHOOL, leave.leaveId, { decision: 'approve' }, ctx);
    expect(await code(t.leaves.markOut(SCHOOL, leave.leaveId, { collectedBy: 'Mr Hale' }, ctx))).toBe('RESIDENTIAL_COLLECTOR_BLOCKED');
  });

  const added = (over: object) => ({ tenantId: 't', entityKey: CollectorKeys.collector(SCHOOL, S1, 'c1'), name: 'Dennis Greene', status: 'active', isActive: true, addedBy: { userId: 'u-mother' }, ...over });

  it.each([
    ['is no longer active', { isActive: false }],
    ['is for another day', { validOn: ['2026-12-01'] }],
    ['was added by a guardian now restricted', { addedBy: { userId: 'u-father' } }],
  ])('does not list an added collector who %s', async (_why, over) => {
    const t = await resident([mother, { ...father, userId: 'u-father' }]);
    t.ddb.rows.set(CollectorKeys.collector(SCHOOL, S1, 'c1'), added(over));
    expect((await t.leaves.create(SCHOOL, dto('Dennis Greene'), ctx)).collectorCheck).toBe('not_listed');
  });

  it('lists an added collector for that day, and not a guardian who may not collect', async () => {
    const t = await resident([guardian('Sarah', 'Miller', 'mother', { canPickup: false })]);
    t.ddb.rows.set(CollectorKeys.collector(SCHOOL, S1, 'c1'), added({ validOn: ['2026-11-28'] }));
    const first = await t.leaves.create(SCHOOL, dto('Dennis Greene'), ctx);
    expect(first.collectorCheck).toBe('listed');
    await t.leaves.cancel(SCHOOL, first.leaveId, {}, ctx);
    expect((await t.leaves.create(SCHOOL, dto('Sarah Miller'), ctx)).collectorCheck).toBe('not_listed');
  });

  it('blocks the guardian a never-hand-to entry points at, under the record name', async () => {
    const t = await resident([mother, guardian('Robert', 'Hale', 'other')]);
    t.ddb.rows.set(CollectorKeys.neverHandTo(SCHOOL, S1, 'n1'), { tenantId: 't', entityKey: CollectorKeys.neverHandTo(SCHOOL, S1, 'n1'), name: 'Bobby', contactId: 'g-Robert', isActive: true });
    expect(await code(t.leaves.create(SCHOOL, dto('Robert Hale'), ctx))).toBe('RESIDENTIAL_COLLECTOR_BLOCKED');
  });
});
