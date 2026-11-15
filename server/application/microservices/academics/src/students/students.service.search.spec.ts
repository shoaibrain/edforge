/**
 * `GET /academics/students?search=` — the student typeahead in finance's
 * Generate Invoice and Record Payment.
 *
 * The search compared the term with `firstName`, `lastName` and
 * `studentNumber` one at a time, so a full name ("Abishek Kumar",
 * "Abishek Thakur") matched nobody. It also called `.toLowerCase()` on each
 * field, so a single imported row without a `studentNumber` failed every
 * search in the school with a 500.
 *
 * Harness mirrors students.service.emisIdUpdate.spec.ts — positional stubs,
 * no DI.
 */

import { StudentsService } from './students.service';
import { studentMatchesSearch } from './student-search';

const ctx = {
  tenantId: 'tenant-a',
  userId: 'user-admin',
  jwtToken: 'jwt',
  role: 'TenantAdmin' as const,
  username: 'admin',
};

const ABISHEK = {
  studentId: 's-abishek',
  firstName: 'ABISHEK',
  middleName: 'KUMAR',
  lastName: 'THAKUR',
  studentNumber: 'SN-0912',
  entityType: 'STUDENT',
  status: 'active',
};

function build(pages: Array<{ items: any[]; hasMore: boolean; lastEvaluatedKey?: string }>) {
  const queryGSI = jest.fn();
  for (const page of pages) queryGSI.mockResolvedValueOnce(page);
  const dynamoDBClient: any = {
    getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
    queryGSI,
  };
  const dataScopeService: any = {
    resolveScope: jest.fn().mockResolvedValue({ type: 'school' }),
    filterByStudentScope: jest.fn((_scope: unknown, items: unknown[]) => items),
  };
  const svc = new (StudentsService as any)(dynamoDBClient, {}, {}, {}, dataScopeService, {}, {}, {}, {});
  return { svc: svc as StudentsService, queryGSI };
}

const cursor = (n: number) => Buffer.from(JSON.stringify({ page: n })).toString('base64');

describe('studentMatchesSearch', () => {
  it.each([
    ['first and middle name', 'abishek kumar'],
    ['first name and surname, with a middle name on record', 'abishek thakur'],
    ['the whole name', 'Abishek Kumar Thakur'],
    ['a bare surname', 'thakur'],
    ['the student number', 'sn-0912'],
  ])('matches on %s', (_case, term) => {
    expect(studentMatchesSearch(ABISHEK, term.toLowerCase())).toBe(true);
  });

  it('matches a stored name with padded or doubled spaces', () => {
    const imported = { ...ABISHEK, firstName: 'ABISHEK ', middleName: undefined, lastName: '  THAKUR' };
    expect(studentMatchesSearch(imported, 'abishek thakur')).toBe(true);
  });

  it('does not throw on a record missing its student number or a name part', () => {
    const sparse = { firstName: 'ABISHEK', lastName: undefined, studentNumber: undefined } as any;
    expect(studentMatchesSearch(sparse, 'abishek')).toBe(true);
    expect(studentMatchesSearch(sparse, 'thakur')).toBe(false);
  });

  it('does not match an unrelated name', () => {
    expect(studentMatchesSearch(ABISHEK, 'sita sharma')).toBe(false);
  });
});

describe('StudentsService.listStudents search', () => {
  it('normalises the term the operator typed: case and surrounding or doubled spaces', async () => {
    const { svc } = build([{ items: [ABISHEK], hasMore: false }]);

    const result = await svc.listStudents('school-1', ctx as any, 20, undefined, {
      search: '  ABISHEK   kumar ',
    });

    expect(result.items.map((s: any) => s.studentId)).toEqual(['s-abishek']);
  });

  it('still finds the match when another record lacks a student number', async () => {
    const { svc } = build([
      {
        items: [
          { ...ABISHEK, studentId: 's-sparse', firstName: 'SITA', middleName: undefined, lastName: 'SHARMA', studentNumber: undefined },
          ABISHEK,
        ],
        hasMore: false,
      },
    ]);

    const result = await svc.listStudents('school-1', ctx as any, 20, undefined, { search: 'thakur' });

    expect(result.items.map((s: any) => s.studentId)).toEqual(['s-abishek']);
  });

  it('reads past a page with no matches and stops when the index ends', async () => {
    const { svc, queryGSI } = build([
      { items: [{ ...ABISHEK, studentId: 's-other', firstName: 'SITA', middleName: undefined, lastName: 'SHARMA', studentNumber: 'SN-1' }], hasMore: true, lastEvaluatedKey: cursor(1) },
      { items: [ABISHEK], hasMore: false },
    ]);

    const result = await svc.listStudents('school-1', ctx as any, 20, undefined, { search: 'abishek thakur' });

    expect(queryGSI).toHaveBeenCalledTimes(2);
    expect(result.items.map((s: any) => s.studentId)).toEqual(['s-abishek']);
    expect(result.hasMore).toBe(false);
  });

  it('treats a whitespace-only term as no search', async () => {
    const { svc } = build([{ items: [ABISHEK], hasMore: false }]);

    const result = await svc.listStudents('school-1', ctx as any, 20, undefined, { search: '   ' });

    expect(result.items.map((s: any) => s.studentId)).toEqual(['s-abishek']);
  });
});
