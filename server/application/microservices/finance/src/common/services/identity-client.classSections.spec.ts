import { HttpClientService } from '@app/http-client';
import { Logger } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';
import type { RequestContext } from '../entities/base.entity';

const SCHOOL_ID = 'school-1';
const ctx = (role = 'TenantAdmin'): RequestContext =>
  ({ tenantId: 'tenant-a', userId: 'u1', jwtToken: 'jwt', role, schoolId: SCHOOL_ID }) as unknown as RequestContext;

describe('IdentityClientService.getStudentClassSections (#2365)', () => {
  let service: IdentityClientService;
  let httpClient: { get: jest.Mock };
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    httpClient = { get: jest.fn() };
    service = new IdentityClientService(httpClient as unknown as HttpClientService);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => warnSpy.mockRestore());

  it('reads every page with include=classSection for the year and keeps students with a section', async () => {
    httpClient.get
      .mockResolvedValueOnce({ data: { items: [{ studentId: 's1', classSection: 'A' }, { studentId: 's2' }], hasMore: true, lastEvaluatedKey: 'c1' } })
      .mockResolvedValueOnce({ data: { items: [{ studentId: 's3', classSection: ' B ' }], hasMore: false } });

    const out = await service.getStudentClassSections(SCHOOL_ID, 'y2', ctx());

    expect(out).toEqual(new Map([['s1', 'A'], ['s3', 'B']]));
    expect(httpClient.get.mock.calls[0][1].params).toEqual(expect.objectContaining({ schoolId: SCHOOL_ID, include: 'classSection', academicYearId: 'y2' }));
    expect(httpClient.get.mock.calls[1][1].params).toEqual(expect.objectContaining({ cursor: 'c1' }));
  });

  it('is null when academics refuses (its class-section switch off) or returns a partial roster', async () => {
    httpClient.get.mockRejectedValueOnce(new Error('404'));
    expect(await service.getStudentClassSections(SCHOOL_ID, 'y2', ctx())).toBeNull();
    httpClient.get.mockResolvedValueOnce({ data: { items: [{ studentId: 's1', classSection: 'A' }], partial: true } });
    expect(await service.getStudentClassSections(SCHOOL_ID, 'y2', ctx())).toBeNull();
  });

  it('is null for a caller whose academics scope is not school-wide', async () => {
    jest.spyOn(service as never, 'getRoleAssignment' as never).mockResolvedValue({ role: 'Teacher', isActive: true } as never);
    expect(await service.getStudentClassSections(SCHOOL_ID, 'y2', ctx('Teacher'))).toBeNull();
    expect(httpClient.get).not.toHaveBeenCalled();
  });
});
