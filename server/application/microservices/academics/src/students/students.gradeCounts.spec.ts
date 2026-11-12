/**
 * `GET /academics/students/grade-counts` — students per grade, by status
 * (default `active`), so finance's Generate Invoices page can size a
 * whole-grade batch without loading the roster.
 *
 * Harness mirrors students.service.search.spec.ts — positional stubs, no DI.
 */

import { BadRequestException } from '@nestjs/common';
import { StudentsService } from './students.service';
import { StudentsController } from './students.controller';

const ctx = {
  tenantId: 'tenant-a',
  userId: 'user-admin',
  jwtToken: 'jwt',
  role: 'TenantAdmin' as const,
  username: 'admin',
};

const student = (studentId: string, currentGradeLevel: string | undefined, status = 'active') => ({
  studentId,
  currentGradeLevel,
  status,
  entityType: 'STUDENT',
});

const cursor = (n: number) => Buffer.from(JSON.stringify({ page: n })).toString('base64');

function build(opts: {
  pages?: Array<{ items: any[]; hasMore: boolean; lastEvaluatedKey?: string }>;
  scope?: { type: string; studentIds?: string[] };
  rows?: Record<string, any>;
} = {}) {
  const queryGSI = jest.fn();
  for (const page of opts.pages ?? []) queryGSI.mockResolvedValueOnce(page);
  const dynamoDBClient: any = {
    getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
    queryGSI,
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) =>
      Object.entries(opts.rows ?? {}).find(([id]) => key.includes(id))?.[1] ?? null,
    ),
  };
  const scope = opts.scope ?? { type: 'school' };
  const dataScopeService: any = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    filterByStudentScope: jest.fn((s: { type: string; studentIds?: string[] }, items: Array<{ studentId: string }>) =>
      s.type === 'school' ? items : items.filter(i => s.studentIds?.includes(i.studentId)),
    ),
  };
  const svc = new (StudentsService as any)(dynamoDBClient, {}, {}, {}, dataScopeService, {}, {}, {}, {});
  return { svc: svc as StudentsService, queryGSI, dynamoDBClient, dataScopeService };
}

describe('StudentsService.countStudentsByGrade', () => {
  it('counts the school\'s students with the status per grade, across every page, in grade order', async () => {
    const { svc, queryGSI } = build({
      pages: [
        { items: [student('a', '2'), student('b', '10'), student('c', undefined)], hasMore: true, lastEvaluatedKey: cursor(1) },
        { items: [student('d', '2'), student('e', '1')], hasMore: false },
      ],
    });

    const counts = await svc.countStudentsByGrade('school-1', 'active', ctx as any);

    expect(counts).toEqual([
      { gradeLevel: '1', count: 1 },
      { gradeLevel: '2', count: 2 },
      { gradeLevel: '10', count: 1 },
    ]);
    expect(queryGSI).toHaveBeenCalledTimes(2);
    const [, index, pk, sk, op, filter, values, names, limit] = queryGSI.mock.calls[0];
    expect([index, sk, op]).toEqual(['GSI1', 'STUDENT#', 'begins_with']);
    expect(pk).toContain('school-1');
    expect(filter).toBe('entityType = :entityType AND #status = :status');
    expect(values).toEqual({ ':entityType': 'STUDENT', ':status': 'active' });
    expect(names).toEqual({ '#status': 'status' });
    expect(limit).toBe(1000);
    expect(queryGSI.mock.calls[1][10]).toEqual({ page: 1 });
  });

  it('counts only the students in the caller\'s data scope, as the list does', async () => {
    const { svc, dataScopeService } = build({
      scope: { type: 'section', studentIds: ['a'] },
      pages: [{ items: [student('a', '3'), student('b', '3')], hasMore: false }],
    });

    await expect(svc.countStudentsByGrade('school-1', 'active', ctx as any)).resolves.toEqual([
      { gradeLevel: '3', count: 1 },
    ]);
    expect(dataScopeService.resolveScope).toHaveBeenCalledWith('user-admin', 'school-1', ctx);
  });

  it('a student-scoped caller counts their own records with the status', async () => {
    const { svc, queryGSI } = build({
      scope: { type: 'student', studentIds: ['kid-1', 'kid-2'] },
      rows: { 'kid-1': student('kid-1', '4'), 'kid-2': student('kid-2', '6', 'inactive') },
    });

    await expect(svc.countStudentsByGrade('school-1', 'active', ctx as any)).resolves.toEqual([
      { gradeLevel: '4', count: 1 },
    ]);
    expect(queryGSI).not.toHaveBeenCalled();
  });

  it('a roster past the page cap throws rather than reporting short counts', async () => {
    const { svc, queryGSI } = build();
    queryGSI.mockResolvedValue({ items: [student('a', '1')], hasMore: true, lastEvaluatedKey: cursor(1) });

    await expect(svc.countStudentsByGrade('school-1', 'active', ctx as any)).rejects.toThrow(/still unfinished/);
    expect(queryGSI).toHaveBeenCalledTimes(100);
  });
});

describe('StudentsController.getGradeCounts', () => {
  const tenant = { userId: 'user-admin', tenantId: 'tenant-a', globalRole: 'TenantAdmin', username: 'admin' } as any;
  const req = { headers: { authorization: 'Bearer jwt' } } as any;
  const make = () => {
    const studentsService = { countStudentsByGrade: jest.fn().mockResolvedValue([{ gradeLevel: '1', count: 3 }]) };
    const controller = new (StudentsController as any)(studentsService, {}, {}, {}, {}, {}, {}, {}) as StudentsController;
    return { controller, studentsService };
  };

  it('defaults to active students and wraps the counts', async () => {
    const { controller, studentsService } = make();

    await expect(controller.getGradeCounts('school-1', undefined, tenant, req)).resolves.toEqual({
      counts: [{ gradeLevel: '1', count: 3 }],
    });
    expect(studentsService.countStudentsByGrade).toHaveBeenCalledWith(
      'school-1',
      'active',
      expect.objectContaining({ tenantId: 'tenant-a', schoolId: 'school-1', jwtToken: 'jwt' }),
    );
  });

  it('passes another valid status through', async () => {
    const { controller, studentsService } = make();

    await controller.getGradeCounts('school-1', 'pending', tenant, req);

    expect(studentsService.countStudentsByGrade.mock.calls[0][1]).toBe('pending');
  });

  it('rejects an unknown status and a missing school', async () => {
    const { controller, studentsService } = make();

    await expect(controller.getGradeCounts('school-1', 'everyone', tenant, req)).rejects.toThrow(BadRequestException);
    await expect(controller.getGradeCounts('', undefined, tenant, req)).rejects.toThrow(BadRequestException);
    expect(studentsService.countStudentsByGrade).not.toHaveBeenCalled();
  });
});
