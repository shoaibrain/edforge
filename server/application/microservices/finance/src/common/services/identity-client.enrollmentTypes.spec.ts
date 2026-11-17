/**
 * `IdentityClientService` — enrollment types, read from the academics table
 * (`DirectReads`, CORE-3.B08).
 *
 * Finance reads them only for fees limited by enrollment type. A read it
 * cannot finish is 503, never a partial map; for pro-rating, the same failure
 * is PRO_RATE_LOOKUP_UNAVAILABLE.
 */

import { HttpClientService } from '@app/http-client';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';
import type { DirectReads } from './direct-reads';
import type { RequestContext } from '../entities/base.entity';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt', role: 'Accountant', schoolId: 'school-1' } as unknown as RequestContext;

describe('IdentityClientService — enrollment types', () => {
  let service: IdentityClientService;
  let httpClient: { get: jest.Mock };
  let reads: { enrollmentTypesForYear: jest.Mock; studentEnrollment: jest.Mock };

  beforeEach(() => {
    httpClient = { get: jest.fn() };
    service = new IdentityClientService(httpClient as unknown as HttpClientService);
    reads = {
      enrollmentTypesForYear: jest.fn().mockResolvedValue(new Map([['s1', 'new'], ['s2', 'returning']])),
      studentEnrollment: jest.fn().mockResolvedValue({ enrollmentType: 'transfer', entryDate: '2025-08-01T00:00:00Z', entrySource: 'import' }),
    };
    service.directReads = reads as unknown as DirectReads;
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it('the year\'s types come from the academics table, never an HTTP route', async () => {
    const types = await service.getEnrollmentTypesForYear('school-1', 'ay-1', ctx);
    expect([...types.entries()]).toEqual([['s1', 'new'], ['s2', 'returning']]);
    expect(reads.enrollmentTypesForYear).toHaveBeenCalledWith('school-1', 'ay-1', ctx);
    expect(httpClient.get).not.toHaveBeenCalled();
  });

  it('a failed read is 503 ENROLLMENT_TYPES_UNAVAILABLE', async () => {
    reads.enrollmentTypesForYear.mockRejectedValueOnce(new Error('read still unfinished'));
    const failed = await service.getEnrollmentTypesForYear('school-1', 'ay-1', ctx).catch((e) => e);
    expect(failed).toBeInstanceOf(ServiceUnavailableException);
    expect(failed.getResponse()).toMatchObject({ code: 'ENROLLMENT_TYPES_UNAVAILABLE' });
  });

  it('one student: their type, null when not enrolled, 503 on any failure', async () => {
    await expect(service.getStudentEnrollmentType('school-1', 'ay-1', 's1', ctx)).resolves.toBe('transfer');
    reads.studentEnrollment.mockResolvedValueOnce({ enrollmentType: null });
    await expect(service.getStudentEnrollmentType('school-1', 'ay-1', 's1', ctx)).resolves.toBeNull();
    reads.studentEnrollment.mockRejectedValueOnce(new Error('AccessDeniedException'));
    await expect(service.getStudentEnrollmentType('school-1', 'ay-1', 's1', ctx)).rejects.toThrow(ServiceUnavailableException);
  });

  it('pro-rating: the entry date (day only) and source; not enrolled is null; a failure or a missing date is PRO_RATE_LOOKUP_UNAVAILABLE', async () => {
    await expect(service.getStudentEnrollmentForYear('school-1', 'ay-1', 's1', ctx)).resolves.toEqual({
      enrollmentType: 'transfer', entryDate: '2025-08-01', entrySource: 'import',
    });
    reads.studentEnrollment.mockResolvedValueOnce({ enrollmentType: null });
    await expect(service.getStudentEnrollmentForYear('school-1', 'ay-1', 's1', ctx)).resolves.toBeNull();
    reads.studentEnrollment.mockResolvedValueOnce({ enrollmentType: 'new' });
    const noDate = await service.getStudentEnrollmentForYear('school-1', 'ay-1', 's1', ctx).catch((e) => e);
    expect(noDate.getResponse()).toMatchObject({ code: 'PRO_RATE_LOOKUP_UNAVAILABLE' });
    reads.studentEnrollment.mockRejectedValueOnce(new Error('throttled'));
    const failed = await service.getStudentEnrollmentForYear('school-1', 'ay-1', 's1', ctx).catch((e) => e);
    expect(failed.getResponse()).toMatchObject({ code: 'PRO_RATE_LOOKUP_UNAVAILABLE' });
  });
});
