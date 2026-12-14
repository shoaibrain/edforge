/**
 * ACAD-5.B12 (#1262.3) — the movements read: query schema, range and scope
 * refusals, same-day entry and exit, and the role table. Paging across index
 * reads is proven over DynamoDB Local (movements.integration.spec.ts).
 */
import { movementsQuerySchema } from '@aibrains/shared-types';
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { EnrollmentController } from './enrollment.controller';
import { EnrollmentService } from './enrollment.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'TenantAdmin' } as any;

function build(items: any[], scope: any = { type: 'school' }) {
  const ddb: any = { getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items, hasMore: false }) };
  const dataScope: any = { resolveScope: jest.fn().mockResolvedValue(scope), filterByStudentScope: (_s: unknown, i: unknown[]) => i };
  return new EnrollmentService(ddb, {} as never, dataScope, {} as never, {} as never);
}
const e = (over: Record<string, unknown>) => ({ enrollmentId: 'e', studentId: 's', studentName: 'Asha Rai', gradeLevel: '5', academicYearId: 'y', status: 'enrolled', ...over });

describe('movementsQuerySchema', () => {
  it('needs both dates, defaults the limit to 50 and caps it at 200', () => {
    expect(movementsQuerySchema.parse({ from: '2026-05-01', to: '2026-05-31' }).limit).toBe(50);
    expect(movementsQuerySchema.safeParse({ from: '2026-05-01' }).success).toBe(false);
    expect(movementsQuerySchema.safeParse({ from: '2026-05-01', to: '2026-05-31', limit: '500' }).success).toBe(false);
  });
});

describe('EnrollmentService.listMovements', () => {
  it('a student who joined and left on the same day has an entry and an exit, the entry first', async () => {
    const res = await build([e({ entryDate: '2026-05-04', status: 'withdrawn', exitWithdrawDate: '2026-05-04', exitWithdrawTypeDescriptor: 'No show' })])
      .listMovements(SCHOOL, { from: '2026-05-04', to: '2026-05-04', limit: 50 }, ctx);
    expect(res.items.map((m) => m.kind)).toEqual(['entry', 'exit']);
    expect(res.items[1]).toMatchObject({ exitWithdrawTypeDescriptor: 'No show' });
    expect(res.items[1].exitCode).toBeUndefined();
  });

  it('the range is inclusive and at most 400 days; a portal reader is refused', async () => {
    await expect(build([]).listMovements(SCHOOL, { from: '2025-01-01', to: '2026-02-05', limit: 50 }, ctx)).rejects.toMatchObject({ response: { code: 'MOVEMENTS_RANGE_INVALID' } });
    await expect(build([]).listMovements(SCHOOL, { from: '2026-01-01', to: '2026-01-01', limit: 50 }, ctx)).resolves.toMatchObject({ total: 0 });
    await expect(build([], { type: 'student', studentIds: ['s'] }).listMovements(SCHOOL, { from: '2026-01-01', to: '2026-01-02', limit: 50 }, ctx))
      .rejects.toMatchObject({ response: { code: 'MOVEMENTS_STAFF_ONLY' } });
  });

  it('a legacy row with only enrollmentDate and withdrawalDate still counts', async () => {
    const res = await build([e({ enrollmentDate: '2026-05-02', status: 'withdrawn', withdrawalDate: '2026-05-09' })]).listMovements(SCHOOL, { from: '2026-05-01', to: '2026-05-31', limit: 50 }, ctx);
    expect(res.counts).toEqual({ entries: 1, exits: 1 });
  });
});

describe('GET /academics/schools/:schoolId/movements role table', () => {
  it('requires enrollment:view, like the enrollment list; portal readers are then refused by scope', async () => {
    const out = await roleTable(createAccessHarness({ service: 'academics' }), {
      controller: EnrollmentController, handler: EnrollmentController.prototype.listMovements, params: { schoolId: SCHOOL }, query: { from: '2026-05-01', to: '2026-05-31' },
    }, async () => undefined);
    const list = await roleTable(createAccessHarness({ service: 'academics' }), {
      controller: EnrollmentController, handler: EnrollmentController.prototype.listEnrollments, params: { schoolId: SCHOOL, yearId: 'y' },
    }, async () => undefined);
    expect(out).toEqual(list);
    // The permission admits the portal roles too; the service refuses their student scope (MOVEMENTS_STAFF_ONLY, above).
    expect(PERSONAS.filter((p) => out[p] === 'allow').sort()).toEqual(['Parent', 'Principal', 'Student', 'Teacher', 'TenantAdmin', 'VicePrincipal']);
  });
});
