/**
 * CORE-3.B07/3.B08 — finance reads academic years from the identity table and
 * enrollment rows from the academics table through its tenant-tagged session.
 */

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DirectReads } from './direct-reads';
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
});

describe('DirectReads.termsForYear (#1515)', () => {
  it('reads the year\'s TERM rows in the caller\'s tenant, leaves out deleted and inactive ones, and orders them', async () => {
    const term = (termId: string, sequence: number, startDate: string, o: Record<string, unknown> = {}) => ({
      tenantId: 't1', entityKey: `SCHOOL#school-1#YEAR#ay-1#TERM#${termId}`, entityType: 'TERM', termId, name: termId, sequence, startDate, endDate: startDate, isActive: true, ...o,
    });
    const { send, clientFor } = fakeClient([{ Items: [
      term('final', 3, '2026-12-16T00:00:00.000Z'), term('first', 1, '2026-04-14', { shortName: 'T1' }), term('gone', 2, '2026-08-01', { deletedAt: 'x' }),
      term('off', 2, '2026-08-02', { isActive: false }), term('second', 2, '2026-08-16'), { entityType: 'TERM', termId: 'broken' },
    ] }]);
    const terms = await new DirectReads(clientFor).termsForYear('school-1', 'ay-1', ctx);
    expect(terms.map((t) => [t.termId, t.sequence, t.startDate])).toEqual([['first', 1, '2026-04-14'], ['second', 2, '2026-08-16'], ['final', 3, '2026-12-16']]);
    expect(terms[0].shortName).toBe('T1');
    expect(send.mock.calls[0][0].input ?? send.mock.calls[0][0].params).toMatchObject({
      ExpressionAttributeValues: { ':tenantId': 't1', ':skPrefix': 'SCHOOL#school-1#YEAR#ay-1#TERM#', ':entityType': 'TERM' },
    });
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
});

/** Answers the tenant-wide "no contact" query apart, so `send` sees only the per-student reads. */
const markless = (send: (cmd: never) => Promise<unknown>, students: unknown[] = []) =>
  ({ send: (cmd: never) => ((cmd as { type: string }).type === 'QueryCommand' ? Promise.resolve({ Items: students }) : send(cmd)) }) as unknown as DynamoDBDocumentClient;

describe('DirectReads.payerContacts', () => {
  afterEach(() => delete process.env.ACADEMICS_TABLE_NAME);

  const guardian = (over: Record<string, unknown>) => ({
    guardianId: 'g', relationship: 'mother', firstName: 'Gita', lastName: 'Rai', phone: '9811111111', isPrimary: false, ...over,
  });

  function reads(rows: Record<string, Record<string, unknown> | Error | undefined>) {
    const send = jest.fn(async (cmd: { type: string; params: { TableName: string; Key: { tenantId: string; entityKey: string } } }) => {
      const row = rows[cmd.params.Key.entityKey];
      if (row instanceof Error) throw row;
      return { Item: row };
    });
    const clientFor = jest.fn(async () => markless(send));
    return { send, reads: new DirectReads(clientFor), clientFor };
  }

  it('prefers the live Contact row of the primary guardian, by GetItem on the academics main table in the caller\'s tenant', async () => {
    process.env.ACADEMICS_TABLE_NAME = 'edforge-academics-basic';
    const { send, reads: r, clientFor } = reads({
      'STUDENT#s1': { guardians: [guardian({ guardianId: 'g1' }), guardian({ guardianId: 'g2', relationship: 'father', isPrimary: true, contactId: 'c2' })] },
      'CONTACT#c2': { firstName: 'Hari', lastName: 'Thapa', phone: '9822222222', isActive: true },
    });
    const result = await r.payerContacts(['s1'], ctx);
    expect(result.get('s1')).toEqual({ name: 'Hari Thapa', relationship: 'father', phone: '9822222222', source: 'contact' });
    expect(clientFor).toHaveBeenCalledWith('t1', 'jwt-1');
    for (const [cmd] of send.mock.calls) {
      expect(cmd.type).toBe('GetCommand');
      expect(cmd.params.TableName).toBe('edforge-academics-basic');
      expect(cmd.params.Key.tenantId).toBe('t1');
    }
  });

  it('falls back to the guardian row when there is no contact, or it is soft-deleted, or its read fails', async () => {
    const { reads: r } = reads({
      's-none': undefined,
      'STUDENT#s1': { guardians: [guardian({ isPrimary: true })] },
      'STUDENT#s2': { guardians: [guardian({ isPrimary: true, contactId: 'gone' })] },
      'CONTACT#gone': { firstName: 'Old', lastName: 'Name', phone: '9800000000', isActive: false },
      'STUDENT#s3': { guardians: [guardian({ isPrimary: true, contactId: 'err', phone: undefined })] },
      'CONTACT#err': new Error('throttled'),
    });
    const result = await r.payerContacts(['s1', 's2', 's3'], ctx);
    expect(result.get('s1')).toEqual({ name: 'Gita Rai', relationship: 'mother', phone: '9811111111', source: 'guardian' });
    expect(result.get('s2')).toEqual({ name: 'Gita Rai', relationship: 'mother', phone: '9811111111', source: 'guardian' });
    expect(result.get('s3')).toEqual({ name: 'Gita Rai', relationship: 'mother', source: 'guardian' });
  });

  it('skips contact-restricted guardians, takes the first usable one without a primary, and is null with none', async () => {
    const { reads: r } = reads({
      'STUDENT#s1': { guardians: [guardian({ isPrimary: true, contactRestricted: true }), guardian({ firstName: 'Second', relationship: 'aunt' })] },
      'STUDENT#s2': { guardians: [guardian({ isPrimary: true, contactRestricted: true })] },
      'STUDENT#s3': { guardians: [] },
      'STUDENT#s4': {},
    });
    const result = await r.payerContacts(['s1', 's2', 's3', 's4', 's5'], ctx);
    expect(result.get('s1')).toMatchObject({ name: 'Second Rai', relationship: 'aunt', source: 'guardian' });
    expect(result.get('s2')).toBeNull();
    expect(result.get('s3')).toBeNull();
    expect(result.get('s4')).toBeNull();
    expect(result.get('s5')).toBeNull();
  });

  it('skips a guardian marked no contact on a sibling', async () => {
    const mother = guardian({ guardianId: 'g1', isPrimary: true, email: 'gita@example.test' });
    const send = jest.fn(async (_cmd: never) => ({ Item: { guardians: [mother, guardian({ guardianId: 'g2', firstName: 'Hari', phone: '9822222222' })] } }));
    const r = new DirectReads(async () => markless(send, [{ guardians: [{ ...mother, contactRestricted: true }] }]));
    expect((await r.payerContacts(['s1'], ctx)).get('s1')).toMatchObject({ name: 'Hari Rai', phone: '9822222222' });
  });

  it('leaves out a student whose row could not be read, and reads at most eight at a time', async () => {
    let inFlight = 0;
    let peak = 0;
    const send = jest.fn(async (cmd: { params: { Key: { entityKey: string } } }) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight--;
      if (cmd.params.Key.entityKey === 'STUDENT#bad') throw new Error('throttled');
      return { Item: { guardians: [guardian({ isPrimary: true })] } };
    });
    const r = new DirectReads(async () => markless(send));
    const ids = [...Array.from({ length: 30 }, (_, i) => `s${i}`), 'bad', 's0'];
    const result = await r.payerContacts(ids, ctx);
    expect(result.has('bad')).toBe(false);
    expect(result.size).toBe(30);
    expect(send).toHaveBeenCalledTimes(31);
    expect(peak).toBeLessThanOrEqual(8);
  });
});
