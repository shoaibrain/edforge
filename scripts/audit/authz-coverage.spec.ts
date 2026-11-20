/**
 * Finance access matrix: a `family`-tier route must check that the caller owns
 * the student, in its handler or in a same-class helper it calls (#718).
 * Run via: `npm run test:scripts`
 */
import { analyzeSource, checkFinanceMatrix, parseFinanceMatrix } from './authz-coverage';

const controller = `
  @Controller('finance/schools/:schoolId/owned')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  export class OwnedController {
    @Get(':id')
    @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
    async direct() {
      const invoice = await this.invoices.findOne(id);
      await this.identityClient.enforceStudentOwnership(invoice.studentId, schoolId, context);
      return invoice;
    }

    @Get(':id/via-helper')
    @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
    async viaHelper() { return this.loadOwned(); }

    @Get(':id/scratch')
    @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
    async scratch() { return this.service.get(id); }

    @Get(':id/loop')
    @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
    async loop() { return this.a(); }

    private async loadOwned() { await this.check(); return this.service.get(id); }
    private async check() { return this.identityClient.getLinkedStudentIds(userId, schoolId, context); }
    private async a() { return this.b(); }
    private async b() { return this.a(); }
  }
`;

const routes = analyzeSource(controller, 'finance', 'owned.controller.ts');
const ownership = (key: string) => routes.find((r) => r.key === key)?.ownership;

describe('authz-coverage: family-tier ownership (#718)', () => {
  it('sees an ownership call in the handler, or in a same-class helper it calls transitively', () => {
    expect(ownership('GET /finance/schools/:schoolId/owned/:id')).toBe(true);
    expect(ownership('GET /finance/schools/:schoolId/owned/:id/via-helper')).toBe(true);
    expect(ownership('GET /finance/schools/:schoolId/owned/:id/scratch')).toBe(false);
    expect(ownership('GET /finance/schools/:schoolId/owned/:id/loop')).toBe(false);
  });

  it('a family route without an ownership check fails the matrix; the others pass', () => {
    const matrix = parseFinanceMatrix(
      routes.map((r) => `family ${r.key}`).join('\n'),
    );
    expect(matrix.problems).toEqual([]);
    const problems = checkFinanceMatrix(routes, matrix.entries);
    expect(problems).toEqual([
      'GET /finance/schools/:schoolId/owned/:id/scratch: tier family but the handler never checks ownership (enforceStudentOwnership / getLinkedStudentIds)',
      'GET /finance/schools/:schoolId/owned/:id/loop: tier family but the handler never checks ownership (enforceStudentOwnership / getLinkedStudentIds)',
    ]);
  });

  it('the same route under the permission tier needs no ownership check', () => {
    const problems = checkFinanceMatrix(
      routes,
      parseFinanceMatrix(routes.map((r) => `permission ${r.key}`).join('\n')).entries,
    );
    expect(problems).toEqual([]);
  });
});

describe('authz decorator without its guard (SEC-02)', () => {
  const src = `
    @Controller('roles')
    @UseGuards(JwtAuthGuard)
    export class RolesAdminController {
      @Post('backfill-from-staff')
      @RequireGlobalRole('TenantAdmin')
      backfill() {}

      @Post('guarded')
      @UseGuards(GlobalRoleGuard)
      @RequireGlobalRole('TenantAdmin')
      guarded() {}

      @Get('perm')
      @RequirePermission({ resource: 'students', action: 'view' })
      permNoGuard() {}

      @Get('perm-guarded')
      @UseGuards(PermissionGuard)
      @RequirePermission({ resource: 'students', action: 'view' })
      permGuarded() {}
    }
  `;
  const r = analyzeSource(src, 'identity', 'roles.controller.ts');
  const by = (k: string) => r.find((x) => x.key === k);

  it('classifies @RequireGlobalRole without GlobalRoleGuard as authn-only and names the guard', () => {
    expect(by('POST /roles/backfill-from-staff')?.classification).toBe('authn-only');
    expect(by('POST /roles/backfill-from-staff')?.note).toContain('GlobalRoleGuard');
  });

  it('classifies @RequirePermission without PermissionGuard as authn-only', () => {
    expect(by('GET /roles/perm')?.classification).toBe('authn-only');
  });

  it('classifies a decorator with its guard as authz', () => {
    expect(by('POST /roles/guarded')?.classification).toBe('authz');
    expect(by('GET /roles/perm-guarded')?.classification).toBe('authz');
  });
});
