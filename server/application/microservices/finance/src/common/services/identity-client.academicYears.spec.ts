/**
 * `IdentityClientService.getAcademicYears` — BH-1.4 AY-scoping resolution.
 *
 * The years are read from the identity table through finance's tenant-tagged
 * session (`DirectReads`, CORE-3.B07), so no operator permission is involved:
 * an Accountant or the enrollment-webhook context resolves the year.
 *
 * Three-state contract (BH-1.4 hardening): an array (possibly empty) is a
 * successful read and is cached for 5 minutes; `null` is a failed read, never
 * cached, so the caller degrades to unscoped matching and retries next time.
 * The term bounds (#505a) survive the cache. The row projection itself is
 * covered by `direct-reads.spec.ts`.
 */

import { HttpClientService } from '@app/http-client';
import { Logger } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';
import type { DirectReads } from './direct-reads';
import type { RequestContext } from '../entities/base.entity';

const SCHOOL_ID = 'school-1';
const AY_ROW = { yearId: 'ay-uuid', name: '2082-83', startDate: '2026-04-14', endDate: '2027-04-12' };

const ctx = (role: string): RequestContext =>
  ({ tenantId: 'tenant-a-uuid', userId: 'u1', jwtToken: 'jwt', role, schoolId: SCHOOL_ID }) as unknown as RequestContext;

describe('finance IdentityClientService.getAcademicYears (BH-1.4)', () => {
  let service: IdentityClientService;
  let httpClient: { get: jest.Mock };
  let academicYears: jest.Mock;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    httpClient = { get: jest.fn() };
    service = new IdentityClientService(httpClient as unknown as HttpClientService);
    academicYears = jest.fn().mockResolvedValue([AY_ROW]);
    service.directReads = { academicYears } as unknown as DirectReads;
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it('reads the identity table directly, never an HTTP route', async () => {
    await expect(service.getAcademicYears(SCHOOL_ID, ctx('Accountant'))).resolves.toEqual([AY_ROW]);
    expect(academicYears).toHaveBeenCalledWith(SCHOOL_ID, ctx('Accountant'));
    expect(httpClient.get).not.toHaveBeenCalled();
  });

  it('a school with no years is an empty array, not a failure', async () => {
    academicYears.mockResolvedValueOnce([]);
    await expect(service.getAcademicYears(SCHOOL_ID, ctx('Accountant'))).resolves.toEqual([]);
  });

  it('a failed read → null (unavailable), WARN, never throws', async () => {
    academicYears.mockRejectedValueOnce(new Error('AccessDeniedException'));
    await expect(service.getAcademicYears(SCHOOL_ID, ctx('Accountant'))).resolves.toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('degrade to unscoped'));
  });

  it('success is cached; a failure is not, so a later success returns fresh data', async () => {
    await service.getAcademicYears(SCHOOL_ID, ctx('Accountant'));
    academicYears.mockRejectedValue(new Error('down'));
    await expect(service.getAcademicYears(SCHOOL_ID, ctx('Accountant'))).resolves.toEqual([AY_ROW]);
    expect(academicYears).toHaveBeenCalledTimes(1);

    const fresh = new IdentityClientService(httpClient as unknown as HttpClientService);
    const reads = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce([AY_ROW]);
    fresh.directReads = { academicYears: reads } as unknown as DirectReads;
    await expect(fresh.getAcademicYears(SCHOOL_ID, ctx('Accountant'))).resolves.toBeNull();
    await expect(fresh.getAcademicYears(SCHOOL_ID, ctx('Accountant'))).resolves.toEqual([AY_ROW]);
  });

  it('#505a — term bounds survive the 5-min cache, not just the first read', async () => {
    await service.getAcademicYears(SCHOOL_ID, ctx('Accountant'));
    const [cached] = (await service.getAcademicYears(SCHOOL_ID, ctx('Accountant')))!;
    expect(cached).toEqual(AY_ROW);
    expect(academicYears).toHaveBeenCalledTimes(1);
  });

  it('the cache is per tenant and school', async () => {
    await service.getAcademicYears(SCHOOL_ID, ctx('Accountant'));
    await service.getAcademicYears('school-2', ctx('Accountant'));
    await service.getAcademicYears(SCHOOL_ID, { ...ctx('Accountant'), tenantId: 'tenant-b-uuid' } as RequestContext);
    expect(academicYears).toHaveBeenCalledTimes(3);
  });
});
