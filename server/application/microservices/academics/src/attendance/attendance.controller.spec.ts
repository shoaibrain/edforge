/**
 * AttendanceController.getAttendancePolicy spec (Sprint 2 / S2.T5).
 *
 * GET /academics/attendance/policy resolves a school's policy; with no
 * schoolId (#1628 R4B-12, any-school guard) it returns the tenant default with
 * `schoolId: null`.
 */
import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { AttendanceController } from './attendance.controller';

const tenant = { userId: 'u1', tenantId: 't1', email: 'e', globalRole: 'TenantAdmin', username: 'admin' } as any;
const req = { headers: { authorization: 'Bearer jwt' } } as any;

function makeController() {
  const resolver = { resolveEffectivePolicy: jest.fn<any>() };
  const controller = new AttendanceController({} as any, resolver as any, {} as any, {} as any);
  return { controller, resolver };
}

describe('AttendanceController.getAttendancePolicy', () => {
  let h: ReturnType<typeof makeController>;
  beforeEach(() => { h = makeController(); });

  it('without a schoolId, resolves the tenant default (#1628 R4B-12)', async () => {
    h.resolver.resolveEffectivePolicy.mockResolvedValue({ schoolId: null, effectiveMode: 'period' });
    await h.controller.getAttendancePolicy(undefined, tenant, req);
    await h.controller.getAttendancePolicy('', tenant, req);
    expect(h.resolver.resolveEffectivePolicy).toHaveBeenNthCalledWith(1, undefined, expect.objectContaining({ tenantId: 't1' }));
    expect(h.resolver.resolveEffectivePolicy).toHaveBeenNthCalledWith(2, undefined, expect.objectContaining({ tenantId: 't1' }));
  });

  it('delegates to the resolver with the schoolId + request context when present', async () => {
    h.resolver.resolveEffectivePolicy.mockResolvedValue({ schoolId: 'sch-1', effectiveMode: 'period' });

    const r = await h.controller.getAttendancePolicy('sch-1', tenant, req);

    expect(r).toEqual({ schoolId: 'sch-1', effectiveMode: 'period' });
    expect(h.resolver.resolveEffectivePolicy).toHaveBeenCalledWith(
      'sch-1',
      expect.objectContaining({ tenantId: 't1', userId: 'u1' }),
    );
  });
});

describe('direct school-day writes are retired (ATT-S1.04, #1660)', () => {
  const { controller } = makeController();

  it.each(['recordAttendance', 'recordBulkAttendance', 'updateAttendance'] as const)('%s answers 410 and names the section roll call', (handler) => {
    let thrown: any;
    try { (controller[handler] as () => never)(); } catch (e) { thrown = e; }
    expect(thrown?.getStatus()).toBe(410);
    expect(thrown.getResponse()).toEqual(expect.objectContaining({ code: 'ATTENDANCE_DIRECT_WRITE_RETIRED', meta: { use: '/academics/section-attendance' } }));
  });

  it('only the derivation service writes school-day rows', () => {
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const src = path.join(__dirname, '..');
    const files: string[] = [];
    const walk = (dir: string) => fs.readdirSync(dir, { withFileTypes: true }).forEach((d) => {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) walk(p);
      else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) files.push(p);
    });
    walk(src);
    const writers = files.filter((f) => fs.readFileSync(f, 'utf8').includes('createSchoolAttendanceEntity(')).map((f) => path.relative(src, f)).sort();
    expect(writers).toEqual(['common/entities/school-attendance.entity.ts', 'common/services/school-attendance-derivation.service.ts']);
  });
});
