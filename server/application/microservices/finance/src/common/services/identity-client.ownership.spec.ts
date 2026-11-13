/**
 * Finance entity-level ownership enforcement — the data-scope layer for money.
 *
 * In finance, "Parent/Student see only their own invoices/payments/accounts" is
 * enforced by IdentityClientService.enforceStudentOwnership + getLinkedStudentIds
 * (NOT the academics DataScopeService). Proves the finance-staff bypass, the
 * Parent/Student ownership denial, the denial of everyone else (FIN-1.3), and
 * the fail-closed posture (empty linked set or academics outage → deny).
 */
import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';
import { HttpClientService } from '@app/http-client';
import type { RequestContext } from '../entities/base.entity';

const mockHttpClient = { get: jest.fn() };

function ctx(role: string): RequestContext {
  return {
    tenantId: 'tenant-1',
    userId: 'user-1',
    email: 'user@school.org',
    role,
    jwtToken: 'mock-jwt',
  } as RequestContext;
}

describe('IdentityClientService — finance ownership enforcement', () => {
  let service: IdentityClientService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        IdentityClientService,
        { provide: HttpClientService, useValue: mockHttpClient },
      ],
    }).compile();
    service = module.get<IdentityClientService>(IdentityClientService);
  });

  describe('enforceStudentOwnership', () => {
    const roles = (list: string[]) => jest.spyOn(service, 'getSchoolRoles').mockResolvedValue(list);
    const forbidden = (code?: string) =>
      expect.objectContaining({ response: code ? expect.objectContaining({ code }) : expect.anything() });

    it('TenantAdmin bypasses — no role lookup', async () => {
      const roleSpy = jest.spyOn(service, 'getSchoolRoles');
      await expect(service.enforceStudentOwnership('student-9', 'school-1', ctx('TenantAdmin'))).resolves.toBeUndefined();
      expect(roleSpy).not.toHaveBeenCalled();
    });

    it.each([['Principal'], ['VicePrincipal'], ['Accountant'], ['Parent', 'Accountant']])(
      '%s bypasses entity-level ownership (no linked-student lookup)',
      async (...held) => {
        roles(held);
        const linkedSpy = jest.spyOn(service, 'getLinkedStudentIds');
        await expect(service.enforceStudentOwnership('any-student', 'school-1', ctx('TenantUser'))).resolves.toBeUndefined();
        expect(linkedSpy).not.toHaveBeenCalled();
      },
    );

    it('Parent owning the student is allowed', async () => {
      roles(['Parent']);
      jest.spyOn(service, 'getLinkedStudentIds').mockResolvedValue(['student-1']);
      await expect(service.enforceStudentOwnership('student-1', 'school-1', ctx('TenantUser'))).resolves.toBeUndefined();
    });

    it('Parent NOT owning the student is denied (403)', async () => {
      roles(['Parent']);
      jest.spyOn(service, 'getLinkedStudentIds').mockResolvedValue(['student-1']);
      await expect(service.enforceStudentOwnership('student-2', 'school-1', ctx('TenantUser'))).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('Student accessing another student record is denied (403)', async () => {
      roles(['Student']);
      jest.spyOn(service, 'getLinkedStudentIds').mockResolvedValue(['student-self']);
      await expect(service.enforceStudentOwnership('student-other', 'school-1', ctx('TenantUser'))).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('Parent with an empty linked set is denied (fail-closed)', async () => {
      roles(['Parent']);
      jest.spyOn(service, 'getLinkedStudentIds').mockResolvedValue([]);
      await expect(service.enforceStudentOwnership('student-1', 'school-1', ctx('TenantUser'))).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('a Teacher who is also a Parent is held to their linked students, not passed as staff (FIN-1.3)', async () => {
      roles(['Parent', 'Teacher']);
      jest.spyOn(service, 'getLinkedStudentIds').mockResolvedValue(['own-child']);
      await expect(service.enforceStudentOwnership('own-child', 'school-1', ctx('TenantUser'))).resolves.toBeUndefined();
      await expect(service.enforceStudentOwnership('someone-else', 'school-1', ctx('TenantUser'))).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('Staff (billing:view, not finance staff) is denied with FINANCE_STAFF_REQUIRED (FIN-1.3)', async () => {
      roles(['Staff']);
      const linkedSpy = jest.spyOn(service, 'getLinkedStudentIds');
      await expect(service.enforceStudentOwnership('any-student', 'school-1', ctx('TenantUser'))).rejects.toEqual(
        forbidden('FINANCE_STAFF_REQUIRED'),
      );
      expect(linkedSpy).not.toHaveBeenCalled();
    });

    it('a user with no role at the school is denied, without relying on the route guard (FIN-1.3)', async () => {
      roles([]);
      await expect(service.enforceStudentOwnership('any-student', 'school-1', ctx('TenantUser'))).rejects.toEqual(
        forbidden('FINANCE_STAFF_REQUIRED'),
      );
    });
  });

  describe('getSchoolRoles', () => {
    const assignment = (data: Record<string, unknown>) => mockHttpClient.get.mockResolvedValue({ data });

    it('returns every role at the school', async () => {
      assignment({ role: 'Teacher', roles: ['Parent', 'Teacher'], isActive: true });
      expect(await service.getSchoolRoles('u-1', 'school-1', ctx('TenantUser'))).toEqual(['Parent', 'Teacher']);
    });

    it('ignores a stale roles[] that does not contain role (a demoted Accountant keeps no finance access)', async () => {
      assignment({ role: 'Teacher', roles: ['Accountant'], isActive: true });
      expect(await service.getSchoolRoles('u-4', 'school-1', ctx('TenantUser'))).toEqual(['Teacher']);
      assignment({ role: 'Teacher', roles: ['Accountant'], isActive: true });
      expect(await service.getFinanceAccess('school-1', { ...ctx('TenantUser'), userId: 'u-5' })).toBe('none');
    });

    it('falls back to [role] when identity sends no roles[]', async () => {
      assignment({ role: 'Accountant', isActive: true });
      expect(await service.getSchoolRoles('u-1', 'school-1', ctx('TenantUser'))).toEqual(['Accountant']);
    });

    it('returns [] for an inactive or expired assignment, or none', async () => {
      assignment({ role: 'Accountant', isActive: false });
      expect(await service.getSchoolRoles('u-1', 'school-1', ctx('TenantUser'))).toEqual([]);
      assignment({ role: 'Accountant', isActive: true, expiresAt: '2020-01-01T00:00:00.000Z' });
      expect(await service.getSchoolRoles('u-2', 'school-1', ctx('TenantUser'))).toEqual([]);
      mockHttpClient.get.mockRejectedValue({ response: { status: 404 } });
      expect(await service.getSchoolRoles('u-3', 'school-1', ctx('TenantUser'))).toEqual([]);
    });
  });

  describe('getLinkedStudentIds', () => {
    it('maps the academics /students response to studentIds', async () => {
      mockHttpClient.get.mockResolvedValue({ data: { items: [{ studentId: 's1' }, { studentId: 's2' }] } });
      const ids = await service.getLinkedStudentIds('parent-1', 'school-1', ctx('TenantUser'));
      expect(ids).toEqual(['s1', 's2']);
    });

    it('asks academics for the caller\'s own linked students, not their role scope (#715)', async () => {
      mockHttpClient.get.mockResolvedValue({ data: { items: [] } });
      await service.getLinkedStudentIds('parent-1', 'school-1', ctx('TenantUser'));
      const [url, options] = mockHttpClient.get.mock.calls[0];
      expect(url).toMatch(/\/academics\/students$/);
      expect(options).toEqual({ params: { schoolId: 'school-1', limit: 500, linked: 'true' } });
    });

    it('fails closed to [] when academics is unreachable', async () => {
      mockHttpClient.get.mockRejectedValue(new Error('academics down'));
      const ids = await service.getLinkedStudentIds('parent-1', 'school-1', ctx('TenantUser'));
      expect(ids).toEqual([]);
    });

    it('caches per (tenant, user, school) — second call does not re-hit academics', async () => {
      mockHttpClient.get.mockResolvedValue({ data: { items: [{ studentId: 's1' }] } });
      const c = ctx('TenantUser');
      await service.getLinkedStudentIds('parent-1', 'school-1', c);
      await service.getLinkedStudentIds('parent-1', 'school-1', c);
      expect(mockHttpClient.get).toHaveBeenCalledTimes(1);
    });

    it('does NOT share cache across tenants (same userId/schoolId, different tenant)', async () => {
      mockHttpClient.get
        .mockResolvedValueOnce({ data: { items: [{ studentId: 'tenant1-student' }] } })
        .mockResolvedValueOnce({ data: { items: [{ studentId: 'tenant2-student' }] } });
      const t1 = ctx('TenantUser');
      const t2 = { ...ctx('TenantUser'), tenantId: 'tenant-2' } as RequestContext;

      expect(await service.getLinkedStudentIds('parent-1', 'school-1', t1)).toEqual(['tenant1-student']);
      expect(await service.getLinkedStudentIds('parent-1', 'school-1', t2)).toEqual(['tenant2-student']);
      expect(mockHttpClient.get).toHaveBeenCalledTimes(2);
    });
  });
});
