/**
 * `IdentityClientService.getStudentIdsByGrade` — the per-grade roster read
 * behind `selectionMode: 'grades'` bulk invoicing.
 *
 * It used to return `[]` on any failure, which dropped that grade from the
 * batch while the preview and the run both looked complete. A failure now
 * throws 503 STUDENT_ROSTER_UNAVAILABLE so the request fails instead.
 */

import { HttpClientService } from '@app/http-client';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';
import type { RequestContext } from '../entities/base.entity';

const SCHOOL_ID = 'school-1';
const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL_ID } as unknown as RequestContext;

describe('IdentityClientService.getStudentIdsByGrade', () => {
  let service: IdentityClientService;
  let httpClient: { get: jest.Mock };

  beforeEach(() => {
    httpClient = { get: jest.fn() };
    service = new IdentityClientService(httpClient as unknown as HttpClientService);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it('returns the grade\'s student ids', async () => {
    httpClient.get.mockResolvedValue({ data: { items: [{ studentId: 's1' }, { studentId: 's2' }] } });

    await expect(service.getStudentIdsByGrade(SCHOOL_ID, '5', ctx)).resolves.toEqual(['s1', 's2']);
    expect(httpClient.get.mock.calls[0][1]).toEqual({ params: { schoolId: SCHOOL_ID, limit: 1000, gradeLevel: '5' } });
  });

  it('a failed read throws 503 STUDENT_ROSTER_UNAVAILABLE naming the grade, instead of returning []', async () => {
    httpClient.get.mockRejectedValue(new Error('socket hang up'));

    const err = await service.getStudentIdsByGrade(SCHOOL_ID, '5', ctx).catch(e => e);

    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getStatus()).toBe(503);
    expect(err.getResponse()).toMatchObject({
      code: 'STUDENT_ROSTER_UNAVAILABLE',
      gradeLevel: '5',
      message: expect.stringContaining('grade 5'),
    });
  });

  it('the all-grades read fails the same way', async () => {
    httpClient.get.mockRejectedValue(Object.assign(new Error('Request failed with status code 502'), { response: { status: 502 } }));

    const err = await service.getStudentIdsByGrade(SCHOOL_ID, undefined, ctx).catch(e => e);

    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toMatchObject({ code: 'STUDENT_ROSTER_UNAVAILABLE', gradeLevel: 'ALL' });
  });
});
