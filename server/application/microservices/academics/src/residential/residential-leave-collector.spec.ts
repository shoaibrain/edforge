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
});
