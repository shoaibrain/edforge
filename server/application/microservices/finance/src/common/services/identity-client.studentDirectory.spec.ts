/**
 * `IdentityClientService.getStudentDirectoryBySchool` — D3.
 *
 * Finance denormalizes `studentName` onto its rows at write time as
 * `firstName + ' ' + lastName`, so it drops middle names and goes stale when
 * the student record is edited; it carries no grade at all. Read paths that
 * need the authoritative name or the CURRENT grade resolve both here.
 *
 * Pins three things that make it safe to call from a list endpoint:
 *   - it prefers academics' own `fullName`, falling back to assembling the
 *     parts (so a middle name survives either way)
 *   - the result is TTL-cached per tenant+school, because otherwise every
 *     accounts-list page load re-fetched the entire roster
 *   - a FAILED fetch is not cached, so a transport blip cannot suppress
 *     enrichment for the whole TTL
 */

import { HttpClientService } from '@app/http-client';
import { Logger } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';
import type { RequestContext } from '../entities/base.entity';

const SCHOOL_ID = 'school-1';

const ctx = (tenantId = 'tenant-a'): RequestContext =>
  ({ tenantId, userId: 'u1', jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL_ID }) as unknown as RequestContext;

describe('IdentityClientService.getStudentDirectoryBySchool', () => {
  let service: IdentityClientService;
  let httpClient: { get: jest.Mock };
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    httpClient = { get: jest.fn() };
    service = new IdentityClientService(httpClient as unknown as HttpClientService);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => warnSpy.mockRestore());

  it('prefers academics fullName, and assembles the parts when it is absent', async () => {
    httpClient.get.mockResolvedValue({
      data: {
        items: [
          { studentId: 's1', fullName: 'ABISHEK KUMAR THAKUR', currentGradeLevel: '9' },
          { studentId: 's2', firstName: 'AAKASH', middleName: 'THAPA', lastName: 'KSHETRI', gradeLevel: '4' },
        ],
      },
    });

    const dir = await service.getStudentDirectoryBySchool(SCHOOL_ID, ctx());

    expect(dir.get('s1')).toEqual({ fullName: 'ABISHEK KUMAR THAKUR', gradeLevel: '9' });
    // The middle name must survive the fallback path too — that is the whole
    // reason finance stopped trusting its own snapshot.
    expect(dir.get('s2')).toEqual({ fullName: 'AAKASH THAPA KSHETRI', firstLastName: 'AAKASH KSHETRI', gradeLevel: '4' });
  });

  it('keeps each student\'s status; the list is read without a status filter', async () => {
    httpClient.get.mockResolvedValue({
      data: {
        items: [
          { studentId: 's1', fullName: 'A B', status: 'active' },
          { studentId: 's2', fullName: 'C D', status: 'graduated' },
          { studentId: 's3', fullName: 'E F' },
        ],
      },
    });

    const dir = await service.getStudentDirectoryBySchool(SCHOOL_ID, ctx());

    expect([...dir].map(([id, e]) => [id, e.status])).toEqual([['s1', 'active'], ['s2', 'graduated'], ['s3', undefined]]);
    expect(dir.get('s3')).not.toHaveProperty('status');
    expect(httpClient.get.mock.calls[0][1].params).not.toHaveProperty('status');
  });

  it('caches per tenant+school — a second call issues no new request', async () => {
    httpClient.get.mockResolvedValue({ data: { items: [{ studentId: 's1', fullName: 'A B', currentGradeLevel: '1' }] } });

    await service.getStudentDirectoryBySchool(SCHOOL_ID, ctx());
    await service.getStudentDirectoryBySchool(SCHOOL_ID, ctx());

    expect(httpClient.get).toHaveBeenCalledTimes(1);
  });

  it('does not leak across tenants', async () => {
    httpClient.get.mockResolvedValue({ data: { items: [{ studentId: 's1', fullName: 'A B' }] } });

    await service.getStudentDirectoryBySchool(SCHOOL_ID, ctx('tenant-a'));
    await service.getStudentDirectoryBySchool(SCHOOL_ID, ctx('tenant-b'));

    expect(httpClient.get).toHaveBeenCalledTimes(2);
  });

  it('returns an empty map on failure and does NOT cache it', async () => {
    httpClient.get.mockRejectedValueOnce(new Error('academics unreachable'));

    const first = await service.getStudentDirectoryBySchool(SCHOOL_ID, ctx());
    expect(first.size).toBe(0);

    // A blip must not suppress enrichment for the rest of the TTL.
    httpClient.get.mockResolvedValue({ data: { items: [{ studentId: 's1', fullName: 'A B', currentGradeLevel: '2' }] } });
    const second = await service.getStudentDirectoryBySchool(SCHOOL_ID, ctx());

    expect(httpClient.get).toHaveBeenCalledTimes(2);
    expect(second.get('s1')).toEqual({ fullName: 'A B', gradeLevel: '2' });
  });

  it('getStudentGradesBySchool delegates to the same cached directory', async () => {
    httpClient.get.mockResolvedValue({
      data: { items: [{ studentId: 's1', fullName: 'A B', currentGradeLevel: '9' }, { studentId: 's2', fullName: 'C D' }] },
    });

    await service.getStudentDirectoryBySchool(SCHOOL_ID, ctx());
    const grades = await service.getStudentGradesBySchool(SCHOOL_ID, ctx());

    expect(httpClient.get).toHaveBeenCalledTimes(1);
    expect(grades.get('s1')).toBe('9');
    // A student with no grade is simply absent, not mapped to ''.
    expect(grades.has('s2')).toBe(false);
  });

  it('pages to the end of the roster instead of stopping at the first 1,000', async () => {
    const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ studentId: `s${from + i}`, fullName: `N ${from + i}` }));
    httpClient.get
      .mockResolvedValueOnce({ data: { items: page(0, 1000), hasMore: true, lastEvaluatedKey: 'c1' } })
      .mockResolvedValueOnce({ data: { items: page(1000, 1000), hasMore: true, lastEvaluatedKey: 'c2' } })
      .mockResolvedValueOnce({ data: { items: page(2000, 7), hasMore: false } });

    const dir = await service.getStudentDirectoryBySchool(SCHOOL_ID, ctx());

    expect(dir.size).toBe(2007);
    expect(httpClient.get.mock.calls.map((c) => c[1].params.cursor)).toEqual([undefined, 'c1', 'c2']);
  });

  it('a failure part-way through returns an empty map, not a partial roster, and is not cached', async () => {
    httpClient.get
      .mockResolvedValueOnce({ data: { items: [{ studentId: 's1', fullName: 'A B' }], hasMore: true, lastEvaluatedKey: 'c1' } })
      .mockRejectedValueOnce(new Error('academics unreachable'));
    expect((await service.getStudentDirectoryBySchool(SCHOOL_ID, ctx())).size).toBe(0);

    httpClient.get.mockResolvedValueOnce({ data: { items: [{ studentId: 's1', fullName: 'A B' }], hasMore: true } });
    expect((await service.getStudentDirectoryBySchool(SCHOOL_ID, ctx())).size).toBe(0);
  });

  it('a roster fetched under a Parent or Teacher scope is never cached: a later staff call gets the whole school', async () => {
    const roster = [{ studentId: 'kid', fullName: 'Ram Thapa' }, { studentId: 'other', fullName: 'Sita Thapa' }];
    const roles: Record<string, string> = { parent: 'Parent', teacher: 'Teacher', accountant: 'Accountant' };
    httpClient.get.mockImplementation(async (url: string, _p: unknown, auth: { userId: string }) => {
      const role = url.match(/\/users\/(\w+)\/roles\//);
      if (role) return { data: { role: roles[role[1]], isActive: true } };
      // academics applies the caller's data scope
      return { data: { items: auth.userId === 'accountant' ? roster : roster.slice(0, 1), hasMore: false } };
    });
    const as = (userId: string) => ({ tenantId: 't', userId, jwtToken: 'j', role: roles[userId] }) as unknown as RequestContext;

    expect([...(await service.getStudentDirectoryBySchool(SCHOOL_ID, as('parent'))).keys()]).toEqual(['kid']);
    expect([...(await service.getStudentDirectoryBySchool(SCHOOL_ID, as('teacher'))).keys()]).toEqual(['kid']);
    expect([...(await service.getStudentDirectoryBySchool(SCHOOL_ID, as('accountant'))).keys()]).toEqual(['kid', 'other']);
    // The staff roster is cached; a parent still reads its own scope, not the cached school.
    expect([...(await service.getStudentDirectoryBySchool(SCHOOL_ID, as('parent'))).keys()]).toEqual(['kid']);
    const rosterCalls = httpClient.get.mock.calls.filter(([url]) => String(url).endsWith('/academics/students'));
    expect(rosterCalls).toHaveLength(4);
    await service.getStudentDirectoryBySchool(SCHOOL_ID, as('accountant'));
    expect(httpClient.get.mock.calls.filter(([url]) => String(url).endsWith('/academics/students'))).toHaveLength(4);
  });

  it('a failed role lookup is not school-wide: the roster is fetched for the caller, uncached, and nothing throws', async () => {
    httpClient.get.mockImplementation(async (url: string) => {
      if (/\/users\/[^/]+\/roles\//.test(url)) throw Object.assign(new Error('identity down'), { response: { status: 503 } });
      return { data: { items: [{ studentId: 's1', fullName: 'A B' }], hasMore: false } };
    });
    const accountant = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'Accountant' } as unknown as RequestContext;

    expect([...(await service.getStudentDirectoryBySchool(SCHOOL_ID, accountant)).keys()]).toEqual(['s1']);
    await service.getStudentDirectoryBySchool(SCHOOL_ID, accountant);
    expect(httpClient.get.mock.calls.filter(([url]) => String(url).endsWith('/academics/students'))).toHaveLength(2);
  });
});
