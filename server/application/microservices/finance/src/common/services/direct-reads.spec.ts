/**
 * CORE-3.B07 — finance reads academic years from the identity table through
 * its tenant-tagged session, behind flag `internalReadsDirect`.
 */

import { HttpClientService } from '@app/http-client';
import { Logger } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DirectReads, sameAcademicYears } from './direct-reads';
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
