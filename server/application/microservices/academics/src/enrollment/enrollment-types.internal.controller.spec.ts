/**
 * Internal enrollment-type read for finance's fee applicability.
 *
 * Authenticated by InternalApiKeyGuard (no operator permission: Accountants
 * bill but lack enrollment:view); tenant data still comes from the forwarded
 * operator JWT. The list is an exact key-prefix query with a cursor.
 */

import { GUARDS_METADATA } from '@nestjs/common/constants';
import { EnrollmentService } from './enrollment.service';
import { EnrollmentTypesInternalController } from './enrollment-types.internal.controller';
import { InternalApiKeyGuard } from '../common/guards/internal-api-key.guard';
import { AcademicsInternalClaimTenantGuard } from '../common/guards/internal-claim-tenant.guard';

const req = {
  headers: { authorization: 'Bearer jwt', 'x-tenant-id': 'tenant-1', 'x-user-id': 'user-1', 'x-user-role': 'Accountant' },
} as any;

function makeService(rows: unknown[], lastEvaluatedKey?: string, item: unknown = null) {
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    query: jest.fn().mockResolvedValue({ items: rows, lastEvaluatedKey, hasMore: false }),
    getItem: jest.fn().mockResolvedValue(item),
  };
  const service = new EnrollmentService(dynamoDBClient as any, {} as any, {} as any, {} as any, {} as any);
  return { service, dynamoDBClient };
}

describe('EnrollmentTypesInternalController', () => {
  it('is guarded by the internal API key, then the verified tenant claim (CORE-3.B10)', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, EnrollmentTypesInternalController)).toEqual([InternalApiKeyGuard, AcademicsInternalClaimTenantGuard]);
  });

  it('lists the year\'s enrollment types by exact key prefix, with the cursor passed through', async () => {
    const cursor = Buffer.from(JSON.stringify({ tenantId: 'tenant-1', entityKey: 'ENROLLMENT#s#y#a' })).toString('base64');
    const { service, dynamoDBClient } = makeService(
      [
        { studentId: 'a', enrollmentType: 'new', gradeLevel: '1' },
        { studentId: 'b', enrollmentType: 'returning', gradeLevel: '2' },
      ],
      'next-page',
    );
    const controller = new EnrollmentTypesInternalController(service);

    const res = await controller.listEnrollmentTypes('school-1', 'year-1', cursor, req);

    expect(res).toEqual({
      items: [
        { studentId: 'a', enrollmentType: 'new' },
        { studentId: 'b', enrollmentType: 'returning' },
      ],
      lastEvaluatedKey: 'next-page',
      hasMore: true,
    });
    const [, tenantId, prefix, filter, , , limit, startKey] = dynamoDBClient.query.mock.calls[0];
    expect(tenantId).toBe('tenant-1');
    expect(prefix).toBe('ENROLLMENT#school-1#year-1#');
    expect(filter).toBeUndefined();
    expect(limit).toBeUndefined();
    expect(startKey).toEqual({ tenantId: 'tenant-1', entityKey: 'ENROLLMENT#s#y#a' });
    expect(dynamoDBClient.getClient).toHaveBeenCalledWith('tenant-1', 'jwt');
  });

  it('the last page says there is no more', async () => {
    const { service } = makeService([{ studentId: 'a', enrollmentType: 'transfer' }]);
    const res = await new EnrollmentTypesInternalController(service).listEnrollmentTypes('school-1', 'year-1', undefined, req);
    expect(res).toMatchObject({ hasMore: false, lastEvaluatedKey: undefined });
  });

  it('one student: their type, or null when they have no enrollment that year', async () => {
    const enrolled = makeService([], undefined, { studentId: 'a', enrollmentType: 're_enrollment', entryDate: '2026-04-14', gradeLevel: '3' });
    await expect(
      new EnrollmentTypesInternalController(enrolled.service).getEnrollmentType('school-1', 'year-1', 'a', req),
    ).resolves.toEqual({ studentId: 'a', enrollmentType: 're_enrollment', entryDate: '2026-04-14' });
    expect(enrolled.dynamoDBClient.getItem).toHaveBeenCalledWith({}, 'tenant-1', 'ENROLLMENT#school-1#year-1#a');

    const none = makeService([]);
    await expect(
      new EnrollmentTypesInternalController(none.service).getEnrollmentType('school-1', 'year-1', 'a', req),
    ).resolves.toEqual({ studentId: 'a', enrollmentType: null });
  });

  it('an imported row says so, and a legacy row without entryDate falls back to enrollmentDate', async () => {
    const imported = makeService([], undefined, { studentId: 'a', enrollmentType: 'new', entryDate: '2026-09-01', entrySource: 'import' });
    await expect(
      new EnrollmentTypesInternalController(imported.service).getEnrollmentType('school-1', 'year-1', 'a', req),
    ).resolves.toEqual({ studentId: 'a', enrollmentType: 'new', entryDate: '2026-09-01', entrySource: 'import' });

    const legacy = makeService([], undefined, { studentId: 'a', enrollmentType: 'transfer', enrollmentDate: '2026-05-02' });
    await expect(
      new EnrollmentTypesInternalController(legacy.service).getEnrollmentType('school-1', 'year-1', 'a', req),
    ).resolves.toEqual({ studentId: 'a', enrollmentType: 'transfer', entryDate: '2026-05-02' });
  });
});
