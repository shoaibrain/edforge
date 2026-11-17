/**
 * CORE-3.B07/3.B08 — finance reads academic years from the identity table and
 * enrollment rows from the academics table through its tenant-tagged session,
 * behind flag `internalReadsDirect`.
 */

import { HttpClientService } from '@app/http-client';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DirectReads, sameAcademicYears, sameEnrollmentTypes, sameStudentEnrollment } from './direct-reads';
import { IdentityClientService } from './identity-client.service';
import type { RequestContext } from '../entities/base.entity';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt-1', role: 'Accountant', schoolId: 'school-1' } as unknown as RequestContext;
const AY = { yearId: 'ay-1', name: '2082', startDate: '2025-04-14', endDate: '2026-04-13' };
const ROW = { tenantId: 't1', entityKey: 'SCHOOL#school-1#YEAR#ay-1', entityType: 'ACADEMIC_YEAR', ...AY, isCurrent: true };

function fakeClient(pages: Array<{ Items?: unknown[]; LastEvaluatedKey?: Record<string, unknown> }>) {
  const send = jest.fn();
  for (const page of pages) send.mockResolvedValueOnce(page);
  const clientFor = jest.fn(async () => ({ send }) as unknown as DynamoDBDocumentClient);
  return { send, clientFor };
}

const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { internalReadsDirect: mode } });
};

describe('DirectReads.academicYears (CORE-3.B07)', () => {
  afterEach(() => delete process.env.IDENTITY_TABLE_NAME);

  it('queries the identity table in the caller\'s tenant, reads every page and projects the rows', async () => {
    process.env.IDENTITY_TABLE_NAME = 'edforge-identity-basic';
    const { send, clientFor } = fakeClient([
      { Items: [ROW, { ...ROW, yearId: undefined }], LastEvaluatedKey: { k: 1 } },
      { Items: [{ ...ROW, yearId: 'ay-2', name: '2083', startDate: undefined }] },
    ]);

    const years = await new DirectReads(clientFor).academicYears('school-1', ctx);

    expect(clientFor).toHaveBeenCalledWith('t1', 'jwt-1');
    expect(years).toEqual([AY, { yearId: 'ay-2', name: '2083', startDate: undefined, endDate: AY.endDate }]);
    const first = send.mock.calls[0][0].params;
    expect(first).toMatchObject({
      TableName: 'edforge-identity-basic',
      KeyConditionExpression: 'tenantId = :tenantId AND begins_with(entityKey, :skPrefix)',
      FilterExpression: 'entityType = :entityType',
      ExpressionAttributeValues: { ':tenantId': 't1', ':skPrefix': 'SCHOOL#school-1#YEAR#', ':entityType': 'ACADEMIC_YEAR' },
    });
    expect(send.mock.calls[1][0].params.ExclusiveStartKey).toEqual({ k: 1 });
  });

  it('a read that never finishes throws instead of answering with part of the list', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [ROW], LastEvaluatedKey: { k: 1 } });
    const reads = new DirectReads(async () => ({ send }) as unknown as DynamoDBDocumentClient);
    await expect(reads.academicYears('school-1', ctx)).rejects.toThrow(/unfinished/);
  });

  it('sameAcademicYears ignores order and notices a changed bound', () => {
    const b = { ...AY, yearId: 'ay-2' };
    expect(sameAcademicYears([AY, b], [b, AY])).toBe(true);
    expect(sameAcademicYears([AY], [{ ...AY, endDate: '2026-04-14' }])).toBe(false);
    expect(sameAcademicYears([AY], [])).toBe(false);
  });
});

describe('IdentityClientService.getAcademicYears under internalReadsDirect (CORE-3.B07)', () => {
  let service: IdentityClientService;
  let httpClient: { get: jest.Mock };
  let direct: jest.Mock;
  let write: jest.SpyInstance;
  const metrics = () => write.mock.calls.map(([line]) => String(line)).filter((l) => l.includes('EdForge/Core'));

  beforeEach(() => {
    httpClient = { get: jest.fn().mockResolvedValue({ data: { items: [AY] } }) };
    service = new IdentityClientService(httpClient as unknown as HttpClientService);
    direct = jest.fn().mockResolvedValue([AY]);
    service.directReads = { academicYears: direct } as unknown as DirectReads;
    write = jest.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    withFlag(undefined);
  });

  it.each([undefined, 'off'])('flag %s: answers from the internal route and never reads directly', async (mode) => {
    withFlag(mode);
    await expect(service.getAcademicYears('school-1', ctx)).resolves.toEqual([AY]);
    expect(httpClient.get).toHaveBeenCalledTimes(1);
    expect(direct).not.toHaveBeenCalled();
    expect(metrics()).toEqual([]);
  });

  it('enforce: answers from the direct read, skips the route and caches the answer', async () => {
    withFlag('enforce');
    await expect(service.getAcademicYears('school-1', ctx)).resolves.toEqual([AY]);
    await expect(service.getAcademicYears('school-1', ctx)).resolves.toEqual([AY]);
    expect(httpClient.get).not.toHaveBeenCalled();
    expect(direct).toHaveBeenCalledTimes(1);
    expect(direct).toHaveBeenCalledWith('school-1', ctx);
  });

  it('enforce: a failed direct read is "unavailable" (null), as a failed route call was, and is not cached', async () => {
    withFlag('enforce');
    direct.mockRejectedValueOnce(new Error('AccessDeniedException'));
    await expect(service.getAcademicYears('school-1', ctx)).resolves.toBeNull();
    await expect(service.getAcademicYears('school-1', ctx)).resolves.toEqual([AY]);
    expect(direct).toHaveBeenCalledTimes(2);
  });

  it('warn: serves the route\'s answer, reads directly beside it, and records only a disagreement', async () => {
    withFlag('warn');
    await expect(service.getAcademicYears('school-1', ctx)).resolves.toEqual([AY]);
    expect(direct).toHaveBeenCalledTimes(1);
    expect(metrics()).toEqual([]);

    direct.mockResolvedValueOnce([]);
    await expect(service.getAcademicYears('school-2', ctx)).resolves.toEqual([AY]);
    const [line] = metrics();
    expect(JSON.parse(line)).toMatchObject({ Service: 'finance', Read: 'academicYears', InternalReadMismatch: 1 });
  });

  it('warn: a failed direct read is recorded and the request still gets the route\'s answer', async () => {
    withFlag('warn');
    direct.mockRejectedValueOnce(new Error('AccessDeniedException'));
    await expect(service.getAcademicYears('school-1', ctx)).resolves.toEqual([AY]);
    const [line] = metrics();
    expect(JSON.parse(line)).toMatchObject({ Read: 'academicYears', InternalReadDirectFailure: 1 });
  });
});

describe('DirectReads enrollment reads (CORE-3.B08)', () => {
  afterEach(() => delete process.env.ACADEMICS_TABLE_NAME);

  it('enrollmentTypesForYear reads the school year\'s enrollment rows to the end, in the caller\'s tenant', async () => {
    process.env.ACADEMICS_TABLE_NAME = 'edforge-academics-basic';
    const { send, clientFor } = fakeClient([
      { Items: [{ studentId: 's1', enrollmentType: 'new' }, { studentId: 's3' }], LastEvaluatedKey: { k: 1 } },
      { Items: [{ studentId: 's2', enrollmentType: 'returning' }] },
    ]);

    const types = await new DirectReads(clientFor).enrollmentTypesForYear('school-1', 'ay-1', ctx);

    expect([...types]).toEqual([['s1', 'new'], ['s2', 'returning']]);
    expect(clientFor).toHaveBeenCalledWith('t1', 'jwt-1');
    expect(send.mock.calls[0][0].params).toMatchObject({
      TableName: 'edforge-academics-basic',
      ExpressionAttributeValues: { ':tenantId': 't1', ':skPrefix': 'ENROLLMENT#school-1#ay-1#' },
    });
    expect(send.mock.calls[0][0].params.FilterExpression).toBeUndefined();
  });

  it('studentEnrollment answers as academics\' route does: the row, the enrollment-date fallback, or not enrolled', async () => {
    const { send, clientFor } = fakeClient([
      { Item: { enrollmentType: 'transfer', entryDate: '2025-08-01T00:00:00Z', entrySource: 'import' } },
      { Item: { enrollmentType: 'new', enrollmentDate: '2025-04-20' } },
      {},
    ] as never);
    const reads = new DirectReads(clientFor);

    await expect(reads.studentEnrollment('school-1', 'ay-1', 's1', ctx)).resolves.toEqual({
      enrollmentType: 'transfer', entryDate: '2025-08-01T00:00:00Z', entrySource: 'import',
    });
    expect(send.mock.calls[0][0].params).toEqual({
      TableName: 'edforge-academics-basic',
      Key: { tenantId: 't1', entityKey: 'ENROLLMENT#school-1#ay-1#s1' },
    });
    await expect(reads.studentEnrollment('school-1', 'ay-1', 's1', ctx)).resolves.toEqual({ enrollmentType: 'new', entryDate: '2025-04-20' });
    await expect(reads.studentEnrollment('school-1', 'ay-1', 's1', ctx)).resolves.toEqual({ enrollmentType: null });
  });

  it('the comparisons notice a missing student, a changed type and a changed entry date', () => {
    const a = new Map([['s1', 'new'], ['s2', 'returning']]);
    expect(sameEnrollmentTypes(a, new Map([['s2', 'returning'], ['s1', 'new']]))).toBe(true);
    expect(sameEnrollmentTypes(a, new Map([['s1', 'new']]))).toBe(false);
    expect(sameEnrollmentTypes(a, new Map([['s1', 'new'], ['s2', 'transfer']]))).toBe(false);
    expect(sameStudentEnrollment({ enrollmentType: null }, {})).toBe(true);
    expect(sameStudentEnrollment({ enrollmentType: 'new', entryDate: '2025-04-20' }, { enrollmentType: 'new', entryDate: '2025-04-21' })).toBe(false);
  });
});

describe('IdentityClientService enrollment reads under internalReadsDirect (CORE-3.B08)', () => {
  let service: IdentityClientService;
  let httpClient: { get: jest.Mock };
  let direct: { enrollmentTypesForYear: jest.Mock; studentEnrollment: jest.Mock };
  let write: jest.SpyInstance;
  const metrics = () => write.mock.calls.map(([line]) => String(line)).filter((l) => l.includes('EdForge/Core')).map((l) => JSON.parse(l));

  beforeEach(() => {
    httpClient = { get: jest.fn() };
    service = new IdentityClientService(httpClient as unknown as HttpClientService);
    direct = {
      enrollmentTypesForYear: jest.fn().mockResolvedValue(new Map([['s1', 'new']])),
      studentEnrollment: jest.fn().mockResolvedValue({ enrollmentType: 'new', entryDate: '2025-04-20' }),
    };
    service.directReads = direct as unknown as DirectReads;
    write = jest.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    withFlag(undefined);
  });

  it('off: all three reads use academics\' internal routes and never read directly', async () => {
    withFlag('off');
    httpClient.get
      .mockResolvedValueOnce({ data: { items: [{ studentId: 's1', enrollmentType: 'new' }], hasMore: false } })
      .mockResolvedValueOnce({ data: { studentId: 's1', enrollmentType: 'new' } })
      .mockResolvedValueOnce({ data: { studentId: 's1', enrollmentType: 'new', entryDate: '2025-04-20' } });
    await expect(service.getEnrollmentTypesForYear('school-1', 'ay-1', ctx)).resolves.toEqual(new Map([['s1', 'new']]));
    await expect(service.getStudentEnrollmentType('school-1', 'ay-1', 's1', ctx)).resolves.toBe('new');
    await expect(service.getStudentEnrollmentForYear('school-1', 'ay-1', 's1', ctx)).resolves.toEqual({ enrollmentType: 'new', entryDate: '2025-04-20' });
    expect(httpClient.get).toHaveBeenCalledTimes(3);
    expect(direct.enrollmentTypesForYear).not.toHaveBeenCalled();
    expect(direct.studentEnrollment).not.toHaveBeenCalled();
  });

  it('enforce: all three reads answer from the academics table and skip the routes', async () => {
    withFlag('enforce');
    await expect(service.getEnrollmentTypesForYear('school-1', 'ay-1', ctx)).resolves.toEqual(new Map([['s1', 'new']]));
    await expect(service.getStudentEnrollmentType('school-1', 'ay-1', 's1', ctx)).resolves.toBe('new');
    await expect(service.getStudentEnrollmentForYear('school-1', 'ay-1', 's1', ctx)).resolves.toEqual({ enrollmentType: 'new', entryDate: '2025-04-20' });
    direct.studentEnrollment.mockResolvedValueOnce({ enrollmentType: null });
    await expect(service.getStudentEnrollmentType('school-1', 'ay-1', 's2', ctx)).resolves.toBeNull();
    expect(httpClient.get).not.toHaveBeenCalled();
    expect(direct.enrollmentTypesForYear).toHaveBeenCalledWith('school-1', 'ay-1', ctx);
  });

  it('enforce: a failed direct read is the same 503 a failed route call was — never a partial or empty answer', async () => {
    withFlag('enforce');
    direct.enrollmentTypesForYear.mockRejectedValueOnce(new Error('AccessDeniedException'));
    const types = await service.getEnrollmentTypesForYear('school-1', 'ay-1', ctx).catch((e) => e);
    expect(types).toBeInstanceOf(ServiceUnavailableException);
    expect(types.getResponse()).toMatchObject({ code: 'ENROLLMENT_TYPES_UNAVAILABLE' });

    direct.studentEnrollment.mockRejectedValueOnce(new Error('AccessDeniedException'));
    await expect(service.getStudentEnrollmentType('school-1', 'ay-1', 's1', ctx)).rejects.toThrow(ServiceUnavailableException);

    direct.studentEnrollment.mockRejectedValueOnce(new Error('AccessDeniedException'));
    const proRate = await service.getStudentEnrollmentForYear('school-1', 'ay-1', 's1', ctx).catch((e) => e);
    expect(proRate.getResponse()).toMatchObject({ code: 'PRO_RATE_LOOKUP_UNAVAILABLE' });
  });

  it('warn: the routes answer; a disagreement or a failed direct read is recorded, never served', async () => {
    withFlag('warn');
    httpClient.get
      .mockResolvedValueOnce({ data: { items: [{ studentId: 's1', enrollmentType: 'new' }, { studentId: 's2', enrollmentType: 'returning' }], hasMore: false } })
      .mockResolvedValueOnce({ data: { studentId: 's1', enrollmentType: 'new', entryDate: '2025-04-20' } })
      .mockResolvedValueOnce({ data: { studentId: 's1', enrollmentType: 'transfer' } });
    direct.studentEnrollment
      .mockResolvedValueOnce({ enrollmentType: 'new', entryDate: '2025-04-20' })
      .mockRejectedValueOnce(new Error('AccessDeniedException'));

    await expect(service.getEnrollmentTypesForYear('school-1', 'ay-1', ctx)).resolves.toEqual(new Map([['s1', 'new'], ['s2', 'returning']]));
    await expect(service.getStudentEnrollmentForYear('school-1', 'ay-1', 's1', ctx)).resolves.toEqual({ enrollmentType: 'new', entryDate: '2025-04-20' });
    await expect(service.getStudentEnrollmentType('school-1', 'ay-1', 's1', ctx)).resolves.toBe('transfer');

    expect(metrics()).toEqual([
      expect.objectContaining({ Read: 'enrollmentTypes', InternalReadMismatch: 1 }),
      expect.objectContaining({ Read: 'studentEnrollment', InternalReadDirectFailure: 1 }),
    ]);
  });
});
