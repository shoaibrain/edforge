/**
 * ACAD-5.B05 (#1258.2, #1258.3; ADR-08) — the duplicate check includes
 * students who left, with their status and exit year, uses a guardian phone
 * as corroboration only, and reads every roster page. The candidates read
 * groups the school's records that may be the same child.
 */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { StudentsController } from './students.controller';
import { StudentsService } from './students.service';
import { matchStudent } from './student-matching';
import { duplicateGroups } from './duplicate-candidates';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const s = (n: number, first: string, last: string, dob: string, over: Record<string, unknown> = {}) => ({
  studentId: uuid(n), firstName: first, lastName: last, dateOfBirth: dob, currentGradeLevel: '5', status: 'active',
  studentNumber: `SN-${n}`, entityType: 'STUDENT', tenantId: 't', primarySchoolId: SCHOOL, guardians: [], ...over,
}) as any;
const phone = (p: string) => [{ guardianId: 'g', firstName: 'G', lastName: 'H', relationship: 'mother', phone: p }];

describe('matchStudent (ADR-08)', () => {
  it('exact name and date of birth is high, ignoring case, spaces and diacritics', () => {
    expect(matchStudent({ firstName: ' priya ', lastName: 'ADHIKARI', dateOfBirth: '2015-02-03' }, s(1, 'Príya', 'Adhikari', '2015-02-03')))
      .toMatchObject({ confidence: 'high', reasons: ['name_dob_exact'] });
  });

  it('a similar first name with the same surname and date of birth is medium; a different one is low', () => {
    expect(matchStudent({ firstName: 'Manisa', lastName: 'Chaudhary', dateOfBirth: '2014-01-01' }, s(1, 'Manisha', 'Chaudhary', '2014-01-01'))?.confidence).toBe('medium');
    expect(matchStudent({ firstName: 'Ram', lastName: 'Chaudhary', dateOfBirth: '2014-01-01' }, s(1, 'Sita', 'Chaudhary', '2014-01-01'))?.confidence).toBe('low');
  });

  it('a shared guardian phone corroborates a name match but never matches alone', () => {
    const sibling = s(1, 'Sita', 'Rai', '2016-05-05', { guardians: phone('9801234567') });
    expect(matchStudent({ firstName: 'Gita', lastName: 'Thapa', dateOfBirth: '2015-01-01', guardianPhones: ['+977 980-123-4567'] }, sibling)).toBeUndefined();
    expect(matchStudent({ firstName: 'Sita', lastName: 'Rai', dateOfBirth: '2016-05-05', guardianPhones: ['980 123 4567'] }, sibling))
      .toMatchObject({ confidence: 'high', reasons: ['name_dob_exact', 'guardian_phone'] });
  });

  it('twins (same surname, date of birth and phone, different first names) stay low', () => {
    const twin = s(1, 'Ram', 'Rai', '2016-05-05', { guardians: phone('9801234567') });
    expect(matchStudent({ firstName: 'Laxman', lastName: 'Rai', dateOfBirth: '2016-05-05', guardianPhones: ['9801234567'] }, twin)?.confidence).toBe('low');
  });

  it('the same name and guardian phone with another date of birth is medium (a mistyped birth date)', () => {
    expect(matchStudent({ firstName: 'Priya', lastName: 'Adhikari', dateOfBirth: '2015-02-04', guardianPhones: ['9801234567'] }, s(1, 'Priya', 'Adhikari', '2015-02-03', { guardians: phone('9801234567') })))
      .toMatchObject({ confidence: 'medium', reasons: ['name_phone'] });
    expect(matchStudent({ firstName: 'Priya', lastName: 'Adhikari', dateOfBirth: '2015-02-04' }, s(1, 'Priya', 'Adhikari', '2015-02-03'))).toBeUndefined();
  });
});

describe('duplicateGroups (#1258.3)', () => {
  it('groups records linked by high or medium pairs, strongest first; twins and strangers are not grouped', () => {
    const roster = [
      s(1, 'Priya', 'Adhikari', '2015-02-03', { status: 'withdrawn' }),
      s(2, 'Priya', 'Adhikari', '2015-02-03'),
      s(3, 'Priya', 'Adhikari', '2015-02-09', { guardians: phone('9801111111') }),
      s(4, 'Manisha', 'Chaudhary', '2014-01-01', { status: 'withdrawn', guardians: phone('9802222222') }),
      s(5, 'Manisa', 'Chaudhary', '2014-01-01', { status: 'pending' }),
      s(6, 'Ram', 'Rai', '2016-05-05', { guardians: phone('9803333333') }),
      s(7, 'Laxman', 'Rai', '2016-05-05', { guardians: phone('9803333333') }),
      s(8, 'Asha', 'Gurung', '2015-02-03'),
    ];
    const groups = duplicateGroups(roster);
    expect(groups.map((g) => [g.confidence, g.students.map((x) => x.studentId)])).toEqual([
      ['high', [uuid(1), uuid(2)]],
      ['medium', [uuid(4), uuid(5)]],
    ]);
    expect(groups[0].students[0]).toEqual({ studentId: uuid(1), firstName: 'Priya', lastName: 'Adhikari', studentNumber: 'SN-1', dateOfBirth: '2015-02-03', currentGradeLevel: '5', status: 'withdrawn' });
    expect(groups[1].pairs).toEqual([{ studentIds: [uuid(4), uuid(5)], confidence: 'medium', reasonCodes: ['name_dob_similar'] }]);
  });

  it('a chain of matches is one group', () => {
    const roster = [
      s(1, 'Priya', 'Adhikari', '2015-02-03', { guardians: phone('9801234567') }),
      s(2, 'Priya', 'Adhikari', '2015-02-03'),
      s(3, 'Priya', 'Adhikari', '2015-03-03', { guardians: phone('9801234567') }),
    ];
    const [group] = duplicateGroups(roster);
    expect(group.students.map((x) => x.studentId)).toEqual([uuid(1), uuid(2), uuid(3)]);
    expect(group.pairs.map((p) => [p.studentIds, p.confidence])).toEqual([
      [[uuid(1), uuid(2)], 'high'],
      [[uuid(1), uuid(3)], 'medium'],
    ]);
  });
});

describe('StudentsService duplicate reads', () => {
  function build(pages: any[][], enrollments: Record<string, any[]> = {}, scope: any = { type: 'school' }) {
    const queryGSI = jest.fn(async (...args: any[]) => {
      if (args[1] === 'GSI2') return { items: enrollments[args[2]] ?? [], hasMore: false };
      const i = args[10]?.page ?? 0;
      const more = i < pages.length - 1;
      return { items: pages[i], hasMore: more, lastEvaluatedKey: more ? b64({ page: i + 1 }) : undefined };
    });
    const ddb: any = { getClient: jest.fn().mockResolvedValue({}), queryGSI };
    const dataScope: any = { resolveScope: jest.fn().mockResolvedValue(scope) };
    return { svc: new (StudentsService as any)(ddb, {}, {}, {}, dataScope, {}, {}, {}, {}) as StudentsService, queryGSI };
  }
  const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'TenantAdmin' } as any;

  it('finds a leaver past the first roster page, with status and exit year', async () => {
    const leaver = s(9, 'Priya', 'Adhikari', '2015-02-03', { status: 'withdrawn' });
    const { svc } = build([[s(1, 'Asha', 'Rai', '2015-01-01')], [leaver]], {
      [uuid(9)]: [
        { schoolId: SCHOOL, exitWithdrawDate: '2024-03-01' },
        { schoolId: SCHOOL, exitWithdrawDate: '2025-07-15' },
        { schoolId: 'other', exitWithdrawDate: '2026-01-01' },
      ],
    });
    const res = await svc.checkDuplicateDetailed('Priya', 'Adhikari', '2015-02-03', SCHOOL, ctx, { withExitYear: true });
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ confidence: 'high', reasons: ['name_dob_exact'], exitYear: '2025' });
    expect(res[0].student.status).toBe('withdrawn');
  });

  it('candidates refuse a non-school scope', async () => {
    const { svc } = build([[]], {}, { type: 'section', studentIds: [] });
    await expect(svc.findDuplicateCandidates(SCHOOL, ctx)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('candidates page by offset with a bound cursor and the total', async () => {
    const roster = [0, 1, 2].flatMap((k) => [s(10 + k * 2, 'Priya', `Name${k}`, `2015-0${k + 1}-01`), s(11 + k * 2, 'Priya', `Name${k}`, `2015-0${k + 1}-01`)]);
    const { svc } = build([roster]);
    const first = await svc.findDuplicateCandidates(SCHOOL, ctx, 2);
    expect(first).toMatchObject({ total: 3, hasMore: true });
    expect(first.items).toHaveLength(2);
    const second = await svc.findDuplicateCandidates(SCHOOL, ctx, 2, first.lastEvaluatedKey);
    expect(second).toMatchObject({ total: 3, hasMore: false });
    expect(second.items).toHaveLength(1);
    await expect(svc.findDuplicateCandidates(SCHOOL, ctx, 2, b64({ o: 1, q: 'other' }))).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('controller', () => {
  const tenant = { userId: 'u', tenantId: 't', globalRole: 'TenantAdmin', email: '' };
  it('POST check-duplicate passes guardian phones through, shows a leaver\'s status and exit year, and refuses a bad phone list', async () => {
    const service = { checkDuplicateDetailed: jest.fn().mockResolvedValue([{ student: s(1, 'Priya', 'Adhikari', '2015-02-03', { status: 'withdrawn' }), confidence: 'high', reason: 'x', reasons: ['name_dob_exact', 'guardian_phone'], exitYear: '2025' }]) };
    const c = new (StudentsController as never as new (...a: unknown[]) => StudentsController)(service, {}, {}, {}, {}, {}, {}, {});
    const body = { firstName: 'Priya', lastName: 'Adhikari', dateOfBirth: '2015-02-03', schoolId: SCHOOL, guardianPhones: ['980-123-4567'] };
    const res = await c.checkDuplicateDetailed(body, tenant as never, { headers: {} } as never);
    expect(service.checkDuplicateDetailed.mock.calls[0][5]).toEqual({ guardianPhones: ['980-123-4567'], withExitYear: true });
    expect(res.matches[0]).toEqual({
      studentId: uuid(1), firstName: 'P****', lastName: 'A*******', dateOfBirth: '2015-02-03', confidence: 'high',
      matchReasons: ['Exact match on name and date of birth', 'Guardian phone matches'], reasonCodes: ['name_dob_exact', 'guardian_phone'],
      status: 'withdrawn', exitYear: '2025',
    });
    await expect(c.checkDuplicateDetailed({ ...body, guardianPhones: 'x' as never }, tenant as never, { headers: {} } as never)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('GET duplicate-candidates requires students:edit: TenantAdmin, Principal and VicePrincipal only', async () => {
    const h = createAccessHarness({ service: 'academics' });
    const out = await roleTable(h, { controller: StudentsController, handler: StudentsController.prototype.listDuplicateCandidates, query: { schoolId: SCHOOL } }, async () => undefined);
    expect(out).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, ['TenantAdmin', 'Principal', 'VicePrincipal'].includes(p) ? 'allow' : 403])));
  });
});
