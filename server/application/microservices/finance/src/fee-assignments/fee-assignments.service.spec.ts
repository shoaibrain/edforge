/**
 * #1589 — FeeAssignmentsService: idempotent bulk assign and end, refusals,
 * and one ledger audit row per real change (none for a no-op). The table is
 * an in-memory map that applies the service's update expressions, so the
 * reserved words (`status`, `version`) must be aliased for a row to change.
 */

import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { FeeAssignmentsService } from './fee-assignments.service';
import { FeeAssignmentResolver } from './fee-assignment.resolver';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import {
  assignmentCovers,
  feeAssignmentChainId,
} from '../common/entities/student-fee-assignment.entity';

const TENANT_ID = 'tenant-a';
const SCHOOL_ID = 'school-a';
const ctx = { tenantId: TENANT_ID, userId: 'user-1', email: 'op@example.test', jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL_ID } as any;

const BUS = { feeStructureId: 'fs-bus', schoolId: SCHOOL_ID, name: 'Bus Route A', assignmentMode: 'opt_in', isActive: true };
const BUS_V2 = { ...BUS, feeStructureId: 'fs-bus-v2', versionParentId: 'fs-bus' };
const TUITION = { feeStructureId: 'fs-tuition', schoolId: SCHOOL_ID, name: 'Tuition', isActive: true };
const DELETED = { ...BUS, feeStructureId: 'fs-gone', deletedAt: '2026-01-01T00:00:00.000Z' };

const RESERVED = new Set(['status', 'version']);

/** Applies `SET a = :x, #b = :y ... [REMOVE c]` to `item`, refusing unaliased reserved words. */
function applyUpdate(item: Record<string, any>, expr: string, values: Record<string, any>, names: Record<string, string> = {}) {
  const [setPart, removePart] = expr.replace(/^SET /, '').split(' REMOVE ');
  for (const clause of setPart.split(', ')) {
    const [lhs, rhs] = clause.split(' = ');
    if (RESERVED.has(lhs)) throw new Error(`ValidationException: reserved word ${lhs}`);
    const attr = names[lhs] ?? lhs;
    const plus = rhs.match(/^(\S+) \+ (\S+)$/);
    item[attr] = plus ? (item[names[plus[1]] ?? plus[1]] as number) + values[plus[2]] : values[rhs];
  }
  for (const attr of removePart?.split(', ') ?? []) delete item[attr];
}

function harness(opts: { students?: Record<string, string | null>; today?: string } = {}) {
  const table = new Map<string, Record<string, any>>();
  for (const f of [BUS, BUS_V2, TUITION, DELETED]) table.set(EntityKeyBuilder.feeStructure(SCHOOL_ID, f.feeStructureId), { ...f });
  const audits: any[] = [];

  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (table.has(key) ? { ...table.get(key) } : null)),
    putItemWithAudit: jest.fn(async (_c: unknown, item: any, audit: any, condition?: string) => {
      if (condition === 'attribute_not_exists(entityKey)' && table.has(item.entityKey)) throw new Error('ConditionalCheckFailed');
      table.set(item.entityKey, { ...item });
      audits.push(audit.Put.Item);
    }),
    updateItemWithAudit: jest.fn(async (_c: unknown, _t: string, key: string, expr: string, values: any, condition: string, names: any, audit: any) => {
      const item = table.get(key)!;
      if (condition === '#v = :current' && item.version !== values[':current']) throw new Error('Conflict');
      applyUpdate(item, expr, values, names);
      audits.push(audit.Put.Item);
      return { ...item };
    }),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({
      items: [...table.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => ({ ...v })),
      hasMore: false,
    })),
    queryGSI: jest.fn(async (_c: unknown, _index: string, pk: string, skPrefix: string) => ({
      items: [...table.values()].filter(v => v.gsi2pk === pk && String(v.gsi2sk).startsWith(skPrefix)).map(v => ({ ...v })),
      hasMore: false,
    })),
  };
  const students = opts.students ?? { 's-1': SCHOOL_ID, 's-2': SCHOOL_ID, 's-other': 'school-b' };
  const identityClient = {
    getStudentInfo: jest.fn(async (id: string) => (id in students ? { studentId: id, schoolId: students[id] ?? undefined } : null)),
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
  };
  const service = new FeeAssignmentsService(dynamoDBClient as any, identityClient as any, new FeeAssignmentResolver(dynamoDBClient as any));
  const row = (studentId: string, chain = 'fs-bus') => table.get(EntityKeyBuilder.feeAssignment(SCHOOL_ID, chain, studentId));
  return { service, dynamoDBClient, identityClient, table, audits, row };
}

const assign = (studentIds: string[], effectiveFrom = '2026-04-14', effectiveTo?: string) =>
  ({ action: 'assign', studentIds, effectiveFrom, ...(effectiveTo ? { effectiveTo } : {}) }) as any;
const end = (studentIds: string[], effectiveTo?: string) => ({ action: 'end', studentIds, ...(effectiveTo ? { effectiveTo } : {}) }) as any;

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('assignment coverage and keys', () => {
  it.each([
    ['before effectiveFrom', '2026-04-13', false],
    ['on effectiveFrom', '2026-04-14', true],
    ['on effectiveTo', '2026-07-15', true],
    ['after effectiveTo', '2026-07-16', false],
  ])('a bounded assignment %s', (_l, date, covers) => {
    expect(assignmentCovers({ effectiveFrom: '2026-04-14', effectiveTo: '2026-07-15', isActive: true }, date)).toBe(covers);
  });

  it('an open-ended assignment covers every later date; a soft-deleted one none', () => {
    expect(assignmentCovers({ effectiveFrom: '2026-04-14', isActive: true }, '2099-01-01')).toBe(true);
    expect(assignmentCovers({ effectiveFrom: '2026-04-14', isActive: false }, '2026-05-01')).toBe(false);
  });

  it('assignments are stored on the fee version-chain root', () => {
    expect(feeAssignmentChainId({ feeStructureId: 'fs-bus' })).toBe('fs-bus');
    expect(feeAssignmentChainId({ feeStructureId: 'fs-bus-v2', versionParentId: 'fs-bus' })).toBe('fs-bus');
  });
});

describe('bulk assign', () => {
  it('creates one row and one audit row per student, in the tenant partition and student GSI2', async () => {
    const h = harness();

    const res = await h.service.bulk(SCHOOL_ID, 'fs-bus', assign(['s-1', 's-2']), ctx);

    expect(res).toEqual({ action: 'assign', changed: ['s-1', 's-2'], unchanged: [], failed: [] });
    expect(h.row('s-1')).toMatchObject({
      tenantId: TENANT_ID,
      entityType: 'FEE_ASSIGNMENT',
      feeStructureId: 'fs-bus',
      status: 'active',
      isActive: true,
      effectiveFrom: '2026-04-14',
      gsi2pk: `TENANT#${TENANT_ID}#STUDENT#s-1`,
      gsi2sk: `FEE_ASSIGNMENT#${SCHOOL_ID}#fs-bus`,
      version: 1,
    });
    expect(h.audits.map(a => [a.action, a.subjectType, a.subjectId, a.studentId])).toEqual([
      ['fee_assignment.assigned', 'FEE_ASSIGNMENT', 'fs-bus', 's-1'],
      ['fee_assignment.assigned', 'FEE_ASSIGNMENT', 'fs-bus', 's-2'],
    ]);
  });

  it('is idempotent: the same request again changes nothing and writes no audit row', async () => {
    const h = harness();
    await h.service.bulk(SCHOOL_ID, 'fs-bus', assign(['s-1'], '2026-04-14', '2026-07-15'), ctx);

    const again = await h.service.bulk(SCHOOL_ID, 'fs-bus', assign(['s-1'], '2026-04-14', '2026-07-15'), ctx);

    expect(again).toEqual({ action: 'assign', changed: [], unchanged: ['s-1'], failed: [] });
    expect(h.audits).toHaveLength(1);
    expect(h.row('s-1')!.version).toBe(1);
  });

  it('new dates update the row in place (version +1), and an open end removes effectiveTo', async () => {
    const h = harness();
    await h.service.bulk(SCHOOL_ID, 'fs-bus', assign(['s-1'], '2026-04-14', '2026-07-15'), ctx);

    await h.service.bulk(SCHOOL_ID, 'fs-bus', assign(['s-1'], '2026-05-01'), ctx);

    expect(h.row('s-1')).toMatchObject({ effectiveFrom: '2026-05-01', status: 'active', version: 2 });
    expect(h.row('s-1')).not.toHaveProperty('effectiveTo');
    expect(h.audits[1]).toMatchObject({ action: 'fee_assignment.assigned', before: { effectiveTo: '2026-07-15' } });
  });

  it('re-assigning an ended student reactivates the same row', async () => {
    const h = harness();
    await h.service.bulk(SCHOOL_ID, 'fs-bus', assign(['s-1']), ctx);
    await h.service.bulk(SCHOOL_ID, 'fs-bus', end(['s-1'], '2026-06-30'), ctx);

    const res = await h.service.bulk(SCHOOL_ID, 'fs-bus', assign(['s-1'], '2026-09-01'), ctx);

    expect(res.changed).toEqual(['s-1']);
    expect(h.row('s-1')).toMatchObject({ status: 'active', effectiveFrom: '2026-09-01', version: 3 });
  });

  it('a later price version shares the assignments of its chain', async () => {
    const h = harness();
    await h.service.bulk(SCHOOL_ID, 'fs-bus-v2', assign(['s-1']), ctx);

    expect(h.row('s-1', 'fs-bus')).toBeDefined();
    expect((await h.service.listForFee(SCHOOL_ID, 'fs-bus', 'active', ctx)).items.map(i => i.studentId)).toEqual(['s-1']);
  });

  it('refuses a grade fee with FEE_NOT_OPT_IN and writes nothing', async () => {
    const h = harness();
    await expect(h.service.bulk(SCHOOL_ID, 'fs-tuition', assign(['s-1']), ctx)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'FEE_NOT_OPT_IN' }),
    });
    await expect(h.service.bulk(SCHOOL_ID, 'fs-tuition', assign(['s-1']), ctx)).rejects.toThrow(BadRequestException);
    expect(h.audits).toHaveLength(0);
  });

  it('a missing or deleted fee is 404', async () => {
    const h = harness();
    await expect(h.service.bulk(SCHOOL_ID, 'fs-nope', assign(['s-1']), ctx)).rejects.toThrow(NotFoundException);
    await expect(h.service.bulk(SCHOOL_ID, 'fs-gone', assign(['s-1']), ctx)).rejects.toThrow(NotFoundException);
  });

  it('a student academics cannot place at this school fails STUDENT_NOT_IN_SCHOOL; the rest are assigned', async () => {
    const h = harness();

    const res = await h.service.bulk(SCHOOL_ID, 'fs-bus', assign(['s-1', 's-other', 's-unknown']), ctx);

    expect(res).toEqual({
      action: 'assign',
      changed: ['s-1'],
      unchanged: [],
      failed: [
        { studentId: 's-other', code: 'STUDENT_NOT_IN_SCHOOL' },
        { studentId: 's-unknown', code: 'STUDENT_NOT_IN_SCHOOL' },
      ],
    });
    expect(h.identityClient.getStudentInfo).toHaveBeenCalledWith('s-1', expect.objectContaining({ schoolId: SCHOOL_ID }), { strict: true });
  });

  it('a student lookup that fails refuses the whole request before any write', async () => {
    const h = harness();
    h.identityClient.getStudentInfo.mockRejectedValueOnce(new Error('IDENTITY_UNAVAILABLE'));

    await expect(h.service.bulk(SCHOOL_ID, 'fs-bus', assign(['s-1', 's-2']), ctx)).rejects.toThrow('IDENTITY_UNAVAILABLE');
    expect(h.audits).toHaveLength(0);
  });
});

describe('end (bulk action and DELETE)', () => {
  it('ends on the given day, audits once, and ending again on a later day changes nothing', async () => {
    const h = harness();
    await h.service.bulk(SCHOOL_ID, 'fs-bus', assign(['s-1']), ctx);

    const res = await h.service.bulk(SCHOOL_ID, 'fs-bus', end(['s-1', 's-2'], '2026-06-30'), ctx);
    const again = await h.service.bulk(SCHOOL_ID, 'fs-bus', end(['s-1'], '2026-07-31'), ctx);

    expect(res).toEqual({ action: 'end', changed: ['s-1'], unchanged: [], failed: [{ studentId: 's-2', code: 'FEE_ASSIGNMENT_NOT_FOUND' }] });
    expect(again.unchanged).toEqual(['s-1']);
    expect(h.row('s-1')).toMatchObject({ status: 'ended', effectiveTo: '2026-06-30', version: 2 });
    expect(h.audits.map(a => a.action)).toEqual(['fee_assignment.assigned', 'fee_assignment.ended']);
    expect(h.audits[1]).toMatchObject({ studentId: 's-1', after: { status: 'ended', effectiveTo: '2026-06-30' } });
  });

  it('ending never lengthens a planned end', async () => {
    const h = harness();
    await h.service.bulk(SCHOOL_ID, 'fs-bus', assign(['s-1'], '2026-04-14', '2026-05-31'), ctx);

    await h.service.bulk(SCHOOL_ID, 'fs-bus', end(['s-1'], '2026-06-30'), ctx);

    expect(h.row('s-1')).toMatchObject({ status: 'ended', effectiveTo: '2026-05-31' });
  });

  it('DELETE ends the assignment on the school\'s today and returns the row without isActive or keys', async () => {
    const h = harness();
    await h.service.bulk(SCHOOL_ID, 'fs-bus', assign(['s-1'], '2020-01-01'), ctx);

    const ended = await h.service.end(SCHOOL_ID, 'fs-bus', 's-1', ctx);

    expect(ended).toMatchObject({ studentId: 's-1', feeStructureId: 'fs-bus', status: 'ended', version: 2 });
    expect(ended.effectiveTo).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(ended).not.toHaveProperty('isActive');
    expect(ended).not.toHaveProperty('entityKey');
    expect(ended).not.toHaveProperty('gsi2pk');
  });

  it('DELETE of a student who was never assigned is 404 FEE_ASSIGNMENT_NOT_FOUND', async () => {
    const h = harness();
    await expect(h.service.end(SCHOOL_ID, 'fs-bus', 's-1', ctx)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'FEE_ASSIGNMENT_NOT_FOUND' }),
    });
  });
});

describe('lists', () => {
  it('lists a fee\'s students and a student\'s fees, filtered by status', async () => {
    const h = harness();
    await h.service.bulk(SCHOOL_ID, 'fs-bus', assign(['s-1', 's-2']), ctx);
    await h.service.bulk(SCHOOL_ID, 'fs-bus', end(['s-2'], '2026-06-30'), ctx);

    const ids = (r: { items: Array<{ studentId: string }> }) => r.items.map(i => i.studentId).sort();
    expect(ids(await h.service.listForFee(SCHOOL_ID, 'fs-bus', 'active', ctx))).toEqual(['s-1']);
    expect(ids(await h.service.listForFee(SCHOOL_ID, 'fs-bus', 'ended', ctx))).toEqual(['s-2']);
    expect(ids(await h.service.listForFee(SCHOOL_ID, 'fs-bus', 'all', ctx))).toEqual(['s-1', 's-2']);

    const forStudent = await h.service.listForStudent(SCHOOL_ID, 's-1', 'active', ctx);
    expect(forStudent.items).toEqual([expect.objectContaining({ feeStructureId: 'fs-bus', status: 'active' })]);
    expect(h.dynamoDBClient.queryGSI).toHaveBeenCalledWith(
      {}, 'GSI2', `TENANT#${TENANT_ID}#STUDENT#s-1`, `FEE_ASSIGNMENT#${SCHOOL_ID}#`, 'begins_with',
      undefined, undefined, undefined, undefined, true, undefined,
    );
  });
});

describe('#1948 — targeting a saved academics group', () => {
  const byGroup = (action: 'assign' | 'end', groupId = 'g-1') =>
    ({ action, groupId, ...(action === 'assign' ? { effectiveFrom: '2026-04-14' } : {}) }) as any;

  it('assigns the group members academics returns on effectiveFrom, without a per-student lookup', async () => {
    const h = harness();
    (h.identityClient as any).getGroupStudentIds = jest.fn().mockResolvedValue({ kind: 'ok', studentIds: ['s-1', 's-2'] });
    const result = await h.service.bulk(SCHOOL_ID, 'fs-bus', byGroup('assign'), ctx);
    expect(result.changed).toEqual(['s-1', 's-2']);
    expect((h.identityClient as any).getGroupStudentIds).toHaveBeenCalledWith('g-1', SCHOOL_ID, '2026-04-14', ctx);
    expect(h.identityClient.getStudentInfo).not.toHaveBeenCalled();
    expect(h.row('s-1')).toBeDefined();
  });

  it('ends the group members; an unknown group is 404 and an oversized one is refused before any write', async () => {
    const h = harness();
    (h.identityClient as any).getGroupStudentIds = jest.fn().mockResolvedValue({ kind: 'ok', studentIds: ['s-1'] });
    await h.service.bulk(SCHOOL_ID, 'fs-bus', byGroup('assign'), ctx);
    expect((await h.service.bulk(SCHOOL_ID, 'fs-bus', byGroup('end'), ctx)).changed).toEqual(['s-1']);

    (h.identityClient as any).getGroupStudentIds = jest.fn().mockResolvedValue({ kind: 'not_found' });
    await expect(h.service.bulk(SCHOOL_ID, 'fs-bus', byGroup('assign'), ctx)).rejects.toMatchObject({ response: { code: 'FEE_GROUP_NOT_FOUND' } });

    const writes = h.dynamoDBClient.putItemWithAudit.mock.calls.length;
    (h.identityClient as any).getGroupStudentIds = jest.fn().mockResolvedValue({ kind: 'ok', studentIds: Array.from({ length: 501 }, (_, i) => `s-${i}`) });
    await expect(h.service.bulk(SCHOOL_ID, 'fs-bus', byGroup('assign'), ctx)).rejects.toMatchObject({ response: { code: 'FEE_GROUP_TOO_LARGE' } });
    expect(h.dynamoDBClient.putItemWithAudit.mock.calls.length).toBe(writes);
  });

  it('the schema takes studentIds or groupId, not both and not neither', async () => {
    const { bulkStudentFeeAssignmentSchema } = await import('@aibrains/shared-types');
    expect(bulkStudentFeeAssignmentSchema.safeParse({ action: 'end', groupId: 'g' }).success).toBe(true);
    expect(bulkStudentFeeAssignmentSchema.safeParse({ action: 'end', groupId: 'g', studentIds: ['s'] }).success).toBe(false);
    expect(bulkStudentFeeAssignmentSchema.safeParse({ action: 'end' }).success).toBe(false);
  });
});
