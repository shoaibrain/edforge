/**
 * `IdentityClientService.getStudentIdsByGrade` — the per-grade roster read
 * behind `selectionMode: 'grades'` bulk invoicing.
 *
 * It used to drop students two ways while the preview and the run both
 * looked complete: it returned `[]` on any failure, and it read one page,
 * which covers only the school's first 1,000 students because academics
 * filters by grade after the page limit. It now follows the cursor to the
 * end, and any read it cannot finish throws 503 STUDENT_ROSTER_UNAVAILABLE.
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

  it('follows the cursor to the end: one page covers the school\'s first 1,000 students, not the grade\'s', async () => {
    httpClient.get
      .mockResolvedValueOnce({ data: { items: [{ studentId: 's1' }], hasMore: true, lastEvaluatedKey: 'k1' } })
      // Academics filters by grade after the page limit, so a page can hold none of the grade.
      .mockResolvedValueOnce({ data: { items: [], hasMore: true, lastEvaluatedKey: 'k2' } })
      .mockResolvedValueOnce({ data: { items: [{ studentId: 's2' }, { studentId: 's3' }], hasMore: false } });

    await expect(service.getStudentIdsByGrade(SCHOOL_ID, '5', ctx)).resolves.toEqual(['s1', 's2', 's3']);
    expect(httpClient.get.mock.calls.map(c => c[1].params.cursor)).toEqual([undefined, 'k1', 'k2']);
    for (const call of httpClient.get.mock.calls) {
      expect(call[1].params).toMatchObject({ schoolId: SCHOOL_ID, limit: 1000, gradeLevel: '5' });
    }
  });

  it('a page that fails after earlier pages succeeded throws 503, never a partial roster', async () => {
    httpClient.get
      .mockResolvedValueOnce({ data: { items: [{ studentId: 's1' }], hasMore: true, lastEvaluatedKey: 'k1' } })
      .mockRejectedValueOnce(new Error('timeout'));

    const err = await service.getStudentIdsByGrade(SCHOOL_ID, '5', ctx).catch(e => e);

    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getResponse()).toMatchObject({ code: 'STUDENT_ROSTER_UNAVAILABLE' });
  });

  it('"more students" without a cursor cannot be read to the end, so it throws 503', async () => {
    httpClient.get.mockResolvedValue({ data: { items: [{ studentId: 's1' }], hasMore: true } });

    const err = await service.getStudentIdsByGrade(SCHOOL_ID, '5', ctx).catch(e => e);

    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(httpClient.get).toHaveBeenCalledTimes(1);
  });

  it('a roster that never ends stops at the page cap with 503', async () => {
    httpClient.get.mockResolvedValue({ data: { items: [{ studentId: 's1' }], hasMore: true, lastEvaluatedKey: 'k' } });

    const err = await service.getStudentIdsByGrade(SCHOOL_ID, undefined, ctx).catch(e => e);

    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(httpClient.get).toHaveBeenCalledTimes(50);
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
