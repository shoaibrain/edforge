/**
 * ACAD-5.B09 (#1260.1, POL-A1) — the bulk roll-number write: schema, the
 * refusals before any write, the section write authority, and the role table.
 * The transaction is proven over DynamoDB Local (roll-numbers.integration.spec.ts).
 */
import { sectionRollNumbersSchema } from '@aibrains/shared-types';
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { SectionsController } from './sections.controller';
import { SectionEnrollmentService } from './section-enrollment.service';

const SECTION = '1c4d8e0f-2a3b-4c5d-9e6f-8091a2b3c4d5';
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'User' } as any;

describe('sectionRollNumbersSchema', () => {
  it('takes a trimmed label of 1–10 characters or null, at most 99 students', () => {
    expect(sectionRollNumbersSchema.parse({ items: [{ studentId: A, rollNumber: ' 12 ' }] }).items[0].rollNumber).toBe('12');
    expect(sectionRollNumbersSchema.safeParse({ items: [{ studentId: A, rollNumber: null }] }).success).toBe(true);
    expect(sectionRollNumbersSchema.safeParse({ items: [{ studentId: A, rollNumber: '' }] }).success).toBe(false);
    expect(sectionRollNumbersSchema.safeParse({ items: [{ studentId: A, rollNumber: '12345678901' }] }).success).toBe(false);
    expect(sectionRollNumbersSchema.safeParse({ items: [] }).success).toBe(false);
  });
});

describe('SectionEnrollmentService.setRollNumbers refusals', () => {
  const env = process.env.CORE_FLAGS_JSON;
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadRollNumbers: 'enforce' } }); });
  afterAll(() => { if (env === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = env; });

  function build(over: { inScope?: boolean; members?: any[]; checkWrite?: jest.Mock } = {}) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'tbl',
      getItem: jest.fn().mockResolvedValue({ sectionId: SECTION, schoolId: SCHOOL, isActive: true, status: 'active' }),
      query: jest.fn().mockResolvedValue({ items: over.members ?? [{ studentId: A, rollNumber: '1' }, { studentId: B }], hasMore: false }),
    };
    const checkSectionWrite = over.checkWrite ?? jest.fn().mockResolvedValue(undefined);
    const dataScope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), isSectionInScope: () => over.inScope ?? true, checkSectionWrite };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    return { svc: new SectionEnrollmentService(ddb, {} as never, dataScope, {} as never, audit), audit, checkSectionWrite };
  }
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);

  it('is staged behind acadRollNumbers', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadRollNumbers: 'off' } });
    expect(await code(build().svc.setRollNumbers(SECTION, SCHOOL, { items: [{ studentId: B, rollNumber: '2' }] }, ctx))).toBe('ROLL_NUMBERS_DISABLED');
  });

  it('a classroom out of scope, a repeated student, a student not in the classroom, a roll already held', async () => {
    expect(await code(build({ inScope: false }).svc.setRollNumbers(SECTION, SCHOOL, { items: [{ studentId: B, rollNumber: '2' }] }, ctx))).toBe('SECTION_OUT_OF_SCOPE');
    expect(await code(build().svc.setRollNumbers(SECTION, SCHOOL, { items: [{ studentId: B, rollNumber: '2' }, { studentId: B, rollNumber: '3' }] }, ctx))).toBe('ROLL_NUMBER_STUDENT_REPEATED');
    expect(await code(build().svc.setRollNumbers(SECTION, SCHOOL, { items: [{ studentId: 'cccccccc-0000-4000-8000-000000000003', rollNumber: '2' }] }, ctx))).toBe('SECTION_STUDENT_NOT_ENROLLED');
    expect(await code(build().svc.setRollNumbers(SECTION, SCHOOL, { items: [{ studentId: B, rollNumber: '1' }] }, ctx))).toBe('ROLL_NUMBER_TAKEN');
  });

  it('roll labels compare case-insensitively', async () => {
    const { svc } = build({ members: [{ studentId: A, rollNumber: '12a' }, { studentId: B }] });
    expect(await code(svc.setRollNumbers(SECTION, SCHOOL, { items: [{ studentId: B, rollNumber: '12A' }] }, ctx))).toBe('ROLL_NUMBER_TAKEN');
  });

  it('runs the section write authority (ACAD-1.B14) and writes only changed rolls', async () => {
    const { svc, audit, checkSectionWrite } = build();
    const res = await svc.setRollNumbers(SECTION, SCHOOL, { items: [{ studentId: A, rollNumber: '1' }, { studentId: B, rollNumber: '2' }] }, ctx);
    expect(checkSectionWrite).toHaveBeenCalledWith(SCHOOL, SECTION, ctx, 'sections.rollNumbers', expect.anything());
    expect(res.updated).toBe(1);
    expect(audit.commit.mock.calls[0][2]).toHaveLength(2);
    expect(audit.commit.mock.calls[0][2][0].Update).toMatchObject({ ConditionExpression: 'attribute_not_exists(rollNumbersVersion)' });
  });

  it('nothing changed writes nothing', async () => {
    const { svc, audit } = build();
    expect((await svc.setRollNumbers(SECTION, SCHOOL, { items: [{ studentId: A, rollNumber: '1' }] }, ctx)).updated).toBe(0);
    expect(audit.commit).not.toHaveBeenCalled();
  });
});

describe('PUT /academics/sections/:id/roll-numbers role table', () => {
  it('requires scheduling:edit, like the move route: TenantAdmin, Principal, VicePrincipal', async () => {
    const h = createAccessHarness({ service: 'academics' });
    const out = await roleTable(h, { controller: SectionsController, handler: SectionsController.prototype.setRollNumbers, params: { id: SECTION }, query: { schoolId: SCHOOL }, body: { items: [] } }, async () => undefined);
    const move = await roleTable(createAccessHarness({ service: 'academics' }), {
      controller: SectionsController, handler: SectionsController.prototype.moveStudent, params: { id: SECTION, studentId: A }, query: { schoolId: SCHOOL },
    }, async () => undefined);
    expect(out).toEqual(move);
    expect(PERSONAS.filter((p) => out[p] === 'allow').sort()).toEqual(['Principal', 'TenantAdmin', 'VicePrincipal']);
  });
});
