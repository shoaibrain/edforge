/**
 * `IdentityClientService` — enrollment types from academics' internal route.
 *
 * Finance reads them only for fees limited by enrollment type, through the
 * x-internal-api-key route (the operator route needs enrollment:view, which
 * Accountants lack). A read it cannot finish is 503, never a partial map.
 */

import { HttpClientService } from '@app/http-client';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';
import type { RequestContext } from '../entities/base.entity';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt', role: 'Accountant', schoolId: 'school-1' } as unknown as RequestContext;

describe('IdentityClientService — enrollment types', () => {
  let service: IdentityClientService;
  let httpClient: { get: jest.Mock };
  const savedKey = process.env.INTERNAL_API_KEY;

  beforeEach(() => {
    process.env.INTERNAL_API_KEY = 'internal-key';
    httpClient = { get: jest.fn() };
    service = new IdentityClientService(httpClient as unknown as HttpClientService);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (savedKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = savedKey;
  });

  it('reads the year to the end through the internal route', async () => {
    httpClient.get
      .mockResolvedValueOnce({ data: { items: [{ studentId: 's1', enrollmentType: 'new' }], hasMore: true, lastEvaluatedKey: 'k1' } })
      .mockResolvedValueOnce({ data: { items: [{ studentId: 's2', enrollmentType: 'returning' }], hasMore: false } });

    const types = await service.getEnrollmentTypesForYear('school-1', 'ay-1', ctx);

    expect([...types.entries()]).toEqual([['s1', 'new'], ['s2', 'returning']]);
    const [url, options] = httpClient.get.mock.calls[0];
    expect(url).toMatch(/\/internal\/schools\/school-1\/years\/ay-1\/enrollment-types$/);
    expect(options.headers).toEqual({ 'x-internal-api-key': 'internal-key' });
    expect(httpClient.get.mock.calls[1][1].params).toEqual({ cursor: 'k1' });
  });

  it('a failed page, or "more" with no cursor, is 503 ENROLLMENT_TYPES_UNAVAILABLE', async () => {
    httpClient.get
      .mockResolvedValueOnce({ data: { items: [{ studentId: 's1', enrollmentType: 'new' }], hasMore: true, lastEvaluatedKey: 'k1' } })
      .mockRejectedValueOnce(new Error('timeout'));
    const failed = await service.getEnrollmentTypesForYear('school-1', 'ay-1', ctx).catch(e => e);
    expect(failed).toBeInstanceOf(ServiceUnavailableException);
    expect(failed.getResponse()).toMatchObject({ code: 'ENROLLMENT_TYPES_UNAVAILABLE' });

    httpClient.get.mockReset().mockResolvedValue({ data: { items: [], hasMore: true } });
    await expect(service.getEnrollmentTypesForYear('school-1', 'ay-1', ctx)).rejects.toThrow(ServiceUnavailableException);
  });

  it('one student: their type, null when academics says not enrolled, 503 on any failure', async () => {
    httpClient.get.mockResolvedValueOnce({ data: { studentId: 's1', enrollmentType: 'transfer' } });
    await expect(service.getStudentEnrollmentType('school-1', 'ay-1', 's1', ctx)).resolves.toBe('transfer');
    expect(httpClient.get.mock.calls[0][0]).toMatch(/\/internal\/schools\/school-1\/years\/ay-1\/students\/s1\/enrollment-type$/);

    httpClient.get.mockResolvedValueOnce({ data: { studentId: 's1', enrollmentType: null } });
    await expect(service.getStudentEnrollmentType('school-1', 'ay-1', 's1', ctx)).resolves.toBeNull();

    // A 404 means the route is not there (finance deployed before academics),
    // never "not enrolled": the fee must not silently apply.
    httpClient.get.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { response: { status: 404 } }));
    await expect(service.getStudentEnrollmentType('school-1', 'ay-1', 's1', ctx)).rejects.toThrow(ServiceUnavailableException);

    httpClient.get.mockRejectedValueOnce(Object.assign(new Error('Bad Gateway'), { response: { status: 502 } }));
    await expect(service.getStudentEnrollmentType('school-1', 'ay-1', 's1', ctx)).rejects.toThrow(ServiceUnavailableException);
  });
});
