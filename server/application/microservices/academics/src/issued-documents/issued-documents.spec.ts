/**
 * #1858 B3 + B5 — issued certificates: bodies, routes, serial numbers, the one
 * live TC, duplicates, revocation and audited downloads.
 */
import 'reflect-metadata';
import { issueDocumentSchema } from '@aibrains/shared-types';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { retireLeavingCertificate,
  IssuedDocumentsService, activeTransferCertificateKey, counterYear, fallbackTemplate, formatSerial, issuedDocumentKey, schoolToday, serialCounterKey, serialYear,
} from './issued-documents.service';
import { IssuedDocumentsController } from './issued-documents.controller';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const STUDENT = 'cccccccc-0000-4000-8000-000000000001';
const DOC = 'dddddddd-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'u-1', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const tc = { documentType: 'transfer_certificate' as const, issuedOn: '2026-12-17', leavingDate: '2026-12-10', leavingReason: 'Family moved', conduct: 'Good' };
const student = { studentId: STUDENT, studentNumber: 'S-1', firstName: 'Asha', lastName: 'Rai', dateOfBirth: '2012-05-01', currentGradeLevel: '8', fatherName: 'Ram Rai' };

describe('bodies', () => {
  it('a TC needs its leaving date and reason; other kinds take only their own lines', () => {
    expect(issueDocumentSchema.safeParse(tc).success).toBe(true);
    expect(issueDocumentSchema.safeParse({ documentType: 'transfer_certificate' }).success).toBe(false);
    expect(issueDocumentSchema.safeParse({ documentType: 'character_certificate', leavingDate: '2026-12-10' }).success).toBe(false);
    expect(issueDocumentSchema.safeParse({ documentType: 'bonafide_certificate', purpose: 'Bank account' }).success).toBe(true);
    expect(issueDocumentSchema.safeParse({ documentType: 'bonafide_certificate', conduct: 'Good' }).success).toBe(false);
    const rc = 'eeeeeeee-0000-4000-8000-000000000001';
    expect(issueDocumentSchema.safeParse({ documentType: 'grade_sheet', resultCardId: rc }).success).toBe(true);
    expect(issueDocumentSchema.safeParse({ documentType: 'grade_sheet' }).success).toBe(false);
    expect(issueDocumentSchema.safeParse({ documentType: 'transcript', resultCardId: rc }).success).toBe(false);
    expect(issueDocumentSchema.safeParse({ documentType: 'transcript', remarks: 'With distinction' }).success).toBe(true);
    expect(issueDocumentSchema.safeParse({ documentType: 'transcript', conduct: 'Good' }).success).toBe(false);
    expect(issueDocumentSchema.safeParse({ documentType: 'grade_sheet', resultCardId: rc, lastGradeLevel: '10' }).success).toBe(false);
    expect(issueDocumentSchema.safeParse({ documentType: 'character_certificate', purpose: 'x' }).success).toBe(false);
    expect(issueDocumentSchema.safeParse({ documentType: 'character_certificate', extra: 1 }).success).toBe(false);
  });
});

describe('routes', () => {
  const perm = (m: string) => Reflect.getMetadata(PERMISSION_KEY, (IssuedDocumentsController.prototype as any)[m]);
  it('reads need students:view, writes students:edit (the service then allows only the school administration)', () => {
    expect(perm('list')).toEqual({ resource: 'students', action: 'view' });
    expect(perm('download')).toEqual({ resource: 'students', action: 'view' });
    for (const m of ['issue', 'reissue', 'revoke']) expect(perm(m)).toEqual({ resource: 'students', action: 'edit' });
  });
});

describe('serials and dates', () => {
  it('formats the serial per kind, with the B.S. year unless the school prints Gregorian dates', () => {
    expect(formatSerial('transfer_certificate', 2083, 7)).toBe('TC-2083-0007');
    expect(formatSerial('bonafide_certificate', 2083, 12345)).toBe('BC-2083-12345');
    expect(serialYear('2026-12-17', { dateFormat: 'bikram_sambat' } as any)).toBe(2083);
    expect(serialYear('2026-12-17', { dateFormat: 'gregorian' } as any)).toBe(2026);
    expect(formatSerial('transfer_certificate', 2083, 7, { prefix: 'SXTC', includeYear: false, digits: 5 })).toBe('SXTC-00007');
    expect(counterYear('2026-12-17', { dateFormat: 'gregorian', numbering: { prefix: 'TC', includeYear: false, digits: 4 } } as any)).toBe(0);
    expect(counterYear('2026-12-17', { dateFormat: 'gregorian', numbering: { prefix: 'TC', includeYear: true, digits: 4 } } as any)).toBe(2026);
    expect(fallbackTemplate('TRANSFER_CERTIFICATE')).toMatchObject({ dateFormat: 'dual', signatories: ['principal'], showSeal: true, numbering: { prefix: 'TC' }, footer: { showPageNumbers: false } });
    expect(serialCounterKey(SCHOOL, 'character_certificate', 2083)).toBe(`ISSUED_DOCUMENT_SERIAL#${SCHOOL}#character_certificate#2083`);
  });

  it('today follows the tenant time zone', () => {
    const late = new Date('2026-12-16T20:00:00Z');
    expect(schoolToday('Asia/Kathmandu', late)).toBe('2026-12-17');
    expect(schoolToday(undefined, late)).toBe('2026-12-16');
  });
});

describe('IssuedDocumentsService', () => {
  beforeEach(() => { jest.useFakeTimers({ now: new Date('2026-12-17T06:00:00Z'), doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask', 'hrtime', 'performance'] }); });
  afterEach(() => { jest.useRealTimers(); });
  const row = (patch: Record<string, unknown> = {}) => ({
    entityType: 'ISSUED_DOCUMENT', issuedDocumentId: DOC, studentId: STUDENT, schoolId: SCHOOL, documentType: 'transfer_certificate',
    serialNumber: 'TC-2083-0001', issuedOn: '2026-12-17', content: { kind: 'transfer_certificate', serialNumber: 'TC-2083-0001', issuedOn: '2026-12-17', student: { name: 'Asha Rai' } },
    status: 'ready', storageKey: 'k', sha256: 'abc', isActive: true, version: 1, entityKey: issuedDocumentKey(STUDENT, DOC),
    createdAt: '2026-12-17T00:00:00.000Z', createdBy: 'u-1', ...patch,
  });

  const leftEnrollment = (patch: Record<string, unknown> = {}) => ({
    schoolId: SCHOOL, studentId: STUDENT, status: 'withdrawn', entryDate: '2026-04-14', gradeLevel: '8', entityKey: 'ENROLLMENT#left', ...patch,
  });

  function build(opts: { role?: string; items?: Record<string, any>; rows?: any[]; inScope?: boolean; verify?: any; results?: any; enrollments?: any[]; http?: any } = {}) {
    const items: Record<string, any> = { 'STUDENT#': student, ...opts.items };
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'tbl',
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
        if (key.startsWith('STUDENT#')) return items['STUDENT#'];
        return items[key] ?? null;
      }),
      query: jest.fn().mockResolvedValue({ items: opts.rows ?? [], hasMore: false }),
      updateItem: jest.fn(async (_c: unknown, _t: string, _k: string, _e: string, v: Record<string, unknown>) => ({ ...row(), status: v[':s'] })),
      queryGSI: jest.fn().mockResolvedValue({ items: opts.enrollments ?? [leftEnrollment()], hasMore: false }),
    };
    const scope: any = {
      resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: opts.role ?? 'Principal' }),
      checkStudentInScope: jest.fn().mockResolvedValue(opts.inScope ?? true),
    };
    const storage: any = {
      put: jest.fn().mockResolvedValue(undefined),
      inspect: jest.fn().mockResolvedValue({ scan: 'clean', contentType: 'application/pdf', contentLength: 1 }),
      downloadUrl: jest.fn().mockResolvedValue('https://get.example.test/x'),
    };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    const identity: any = {
      getBranding: jest.fn().mockResolvedValue({ branding: { formalName: 'Sample School' }, urls: {} }),
      getCurrentTemplate: jest.fn().mockRejectedValue(new Error('none')),
      getSchool: jest.fn().mockResolvedValue({ name: 'Sample School' }),
      getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    };
    const verify = opts.verify ?? { docVerifyOn: async () => false, setStatus: async () => undefined };
    const results = opts.results ?? {
      gradeSheet: jest.fn().mockResolvedValue({ format: 'see', term: { academicYear: '2083', gradeLevel: '10', subjects: [{ name: 'Science', creditHours: 4, grade: 'A', gradePoint: 3.6 }], gpa: 3.6, finalGrade: 'A' } }),
      transcript: jest.fn().mockResolvedValue({ years: [{ academicYear: '2082', subjects: [] }, { academicYear: '2083', subjects: [] }], cumulativeGpa: 3.4 }),
    };
    return { svc: new IssuedDocumentsService(ddb, scope, storage, audit, identity, verify, results, (opts.http ?? {}) as never), ddb, scope, storage, audit, verify, results, identity };
  }

  it('is refused while acadIssuedDocuments is off, and for roles outside the school administration', async () => {
    expect(await code(build().svc.list(SCHOOL, STUDENT, ctx))).toBe('ISSUED_DOCUMENTS_DISABLED');
    flags({ acadIssuedDocuments: 'enforce' });
    expect(await code(build({ role: 'Teacher' }).svc.list(SCHOOL, STUDENT, ctx))).toBe('ISSUED_DOCUMENTS_FORBIDDEN');
    expect(await code(build({ role: 'Staff' }).svc.issue(SCHOOL, STUDENT, tc, ctx))).toBe('ISSUED_DOCUMENTS_FORBIDDEN');
    expect(await code(build({ inScope: false }).svc.list(SCHOOL, STUDENT, ctx))).toBe('STUDENT_NOT_IN_SCOPE');
    expect(await code(build({ role: 'VicePrincipal' }).svc.list(SCHOOL, STUDENT, ctx))).toBe('ok');
  });

  it('issues the first TC of the year: stores the PDF, then counter, row, live-TC guard, TC number claim and audit in one transaction', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const { svc, storage, audit } = build();
    const out = await svc.issue(SCHOOL, STUDENT, tc, ctx);
    expect(out.serialNumber).toBe('TC-2083-0001');
    expect(out.status).toBe('scanning');
    expect(out.sha256).toMatch(/^[0-9a-f]{64}$/);
    const [, key, body, type] = storage.put.mock.calls[0];
    expect(key).toMatch(new RegExp(`^tenants/t/documents/${SCHOOL}/issued/${STUDENT}/`));
    expect(Buffer.from(body).subarray(0, 5).toString()).toBe('%PDF-');
    expect(type).toBe('application/pdf');
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items.map((i: any) => (i.Put ?? i.Update).ConditionExpression)).toEqual([
      'attribute_not_exists(entityKey)', 'attribute_not_exists(entityKey)', 'attribute_not_exists(entityKey)', 'attribute_not_exists(entityKey) OR studentId = :sid',
      'attribute_exists(entityKey)',
    ]);
    expect(items[4].Update).toMatchObject({ Key: { entityKey: 'ENROLLMENT#left' }, ExpressionAttributeValues: { ':n': 'TC-2083-0001', ':d': '2026-12-17' } });
    expect(items[0].Put.Item).toMatchObject({ entityKey: serialCounterKey(SCHOOL, 'transfer_certificate', 2083), last: 1 });
    expect(items[2].Put.Item).toMatchObject({ entityKey: activeTransferCertificateKey(STUDENT), issuedDocumentId: out.issuedDocumentId });
    expect(items[3].Put.Item).toMatchObject({ entityKey: `TC_NUMBER#${SCHOOL}#TC-2083-0001`, transferCertificateNumber: 'TC-2083-0001' });
    expect(events[0]).toMatchObject({ action: 'ISSUED_DOCUMENT_ISSUED', after: { serialNumber: 'TC-2083-0001', sha256: out.sha256 } });
  }, 30_000);

  it('refuses a transfer certificate until the student is recorded as leaving this school', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    for (const enrollments of [[], [leftEnrollment({ status: 'enrolled' })], [leftEnrollment({ schoolId: 'other' })], [leftEnrollment(), leftEnrollment({ status: 'enrolled', entryDate: '2026-06-01' })]]) {
      const { svc, storage } = build({ enrollments });
      expect(await code(svc.issue(SCHOOL, STUDENT, tc, ctx))).toBe('STUDENT_NOT_LEFT');
      expect(storage.put).not.toHaveBeenCalled();
    }
  });

  it('prints a number typed when the student left, without moving the counter, and never a revoked paper\'s number again', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const enrollments = [leftEnrollment({ transferCertificateNumber: '57/2083' })];
    const first = build({ enrollments });
    expect((await first.svc.issue(SCHOOL, STUDENT, tc, ctx)).serialNumber).toBe('57/2083');
    const items = first.audit.commit.mock.calls[0][2];
    expect(items.some((i: any) => i.Put?.Item?.entityType === 'ISSUED_DOCUMENT_SERIAL')).toBe(false);

    const again = build({ enrollments, rows: [row({ serialNumber: '57/2083', revokedAt: '2026-12-17T00:00:00.000Z' })] });
    expect((await again.svc.issue(SCHOOL, STUDENT, tc, ctx)).serialNumber).toBe('TC-2083-0001');
  }, 30_000);

  it('asks for a leader\'s reason when fees are owed or cannot be read, and audits it', async () => {
    flags({ acadIssuedDocuments: 'enforce', acadTransferCertificateDues: 'enforce' });
    const owes = { get: jest.fn().mockResolvedValue({ data: { items: [{ studentId: STUDENT, balance: 1200 }] } }) };
    const unread = { get: jest.fn().mockRejectedValue(new Error('down')) };
    for (const http of [owes, unread]) {
      expect(await code(build({ http }).svc.issue(SCHOOL, STUDENT, tc, ctx))).toBe('TRANSFER_CERTIFICATE_DUES_OUTSTANDING');
    }
    const { svc, audit } = build({ http: owes });
    await svc.issue(SCHOOL, STUDENT, { ...tc, duesOverrideReason: 'Payment plan agreed with the family' }, ctx);
    expect(audit.commit.mock.calls[0][3][0].after).toMatchObject({ duesBalance: 1200, duesOverrideReason: 'Payment plan agreed with the family' });
  }, 30_000);

  it('revokes the certificate when the student is admitted to the same school again', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const items = { [activeTransferCertificateKey(STUDENT)]: { issuedDocumentId: DOC, schoolId: SCHOOL }, [issuedDocumentKey(STUDENT, DOC)]: row() };
    const { ddb, audit, verify } = build({ items });
    await retireLeavingCertificate({ dynamoDb: ddb, audit, verify }, {} as never, ctx, 'another-school', STUDENT);
    expect(audit.commit).not.toHaveBeenCalled();
    await retireLeavingCertificate({ dynamoDb: ddb, audit, verify }, {} as never, ctx, SCHOOL, STUDENT);
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'ISSUED_DOCUMENT_REVOKED' });
  });

  it('skips past a TC number another student already holds, and says so when every try is held', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const counter = serialCounterKey(SCHOOL, 'transfer_certificate', 2083);
    const held = Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }] });
    const { svc, audit } = build({ items: { [counter]: { last: 6 } } });
    audit.commit.mockRejectedValueOnce(held);
    const out = await svc.issue(SCHOOL, STUDENT, tc, ctx);
    expect(out.serialNumber).toBe('TC-2083-0008');
    expect(audit.commit.mock.calls[1][2][0].Update.ExpressionAttributeValues).toMatchObject({ ':last': 6, ':next': 8 });

    const stuck = build({ items: { [counter]: { last: 6 } } });
    stuck.audit.commit.mockRejectedValue(held);
    expect(await code(stuck.svc.issue(SCHOOL, STUDENT, tc, ctx))).toBe('TRANSFER_CERTIFICATE_NUMBER_TAKEN');
    expect(stuck.audit.commit).toHaveBeenCalledTimes(5);
  });

  it('takes the next serial under a condition on the last one, and retries when another issue took it', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const counter = serialCounterKey(SCHOOL, 'character_certificate', 2083);
    const { svc, audit, storage } = build({ items: { [counter]: { last: 41 } } });
    const busy = Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }] });
    audit.commit.mockRejectedValueOnce(busy);
    const out = await svc.issue(SCHOOL, STUDENT, { documentType: 'character_certificate', issuedOn: '2026-12-17', conduct: 'Good' }, ctx);
    expect(out.serialNumber).toBe('CC-2083-0042');
    const update = audit.commit.mock.calls[1][2][0].Update;
    expect(update.ConditionExpression).toBe('#last = :last');
    expect(update.ExpressionAttributeValues).toMatchObject({ ':last': 41, ':next': 42 });
    expect(audit.commit.mock.calls[1][2]).toHaveLength(2);
    expect(storage.put).toHaveBeenCalledTimes(2);
    expect(storage.put.mock.calls[1][1]).toBe(storage.put.mock.calls[0][1]);
    expect(storage.put.mock.calls[0][1]).toContain(out.issuedDocumentId);
  }, 30_000);

  it('refuses an issue date later than today at the school', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const { svc, storage } = build();
    expect(await code(svc.issue(SCHOOL, STUDENT, { ...tc, issuedOn: '2026-12-18' }, ctx))).toBe('ISSUE_DATE_IN_FUTURE');
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('refuses a second live TC and a leaving date after the issue date', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    expect(await code(build({ items: { [activeTransferCertificateKey(STUDENT)]: { issuedDocumentId: DOC } } }).svc.issue(SCHOOL, STUDENT, tc, ctx))).toBe('TRANSFER_CERTIFICATE_ALREADY_ISSUED');
    expect(await code(build().svc.issue(SCHOOL, STUDENT, { ...tc, leavingDate: '2026-12-20' }, ctx))).toBe('LEAVING_DATE_AFTER_ISSUE');
  });

  it('reissues a duplicate of the original under the same serial and counts it on the original', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const { svc, audit } = build({ items: { [issuedDocumentKey(STUDENT, DOC)]: row({ duplicates: 1 }) } });
    const out = await svc.reissue(SCHOOL, STUDENT, DOC, { reason: 'Lost' }, ctx);
    expect(out).toMatchObject({ serialNumber: 'TC-2083-0001', duplicateOf: DOC, duplicateNumber: 2, reissueReason: 'Lost' });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items[1].Update.ConditionExpression).toBe('#version = :v AND attribute_not_exists(revokedAt)');
    expect(items[1].Update.ExpressionAttributeValues[':n']).toBe(2);
    expect(events[0]).toMatchObject({ action: 'ISSUED_DOCUMENT_REISSUED', after: { duplicateNumber: 2, reason: 'Lost' } });
  }, 30_000);

  it('a revoked certificate is not reissued', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const { svc } = build({ items: { [issuedDocumentKey(STUDENT, DOC)]: row({ revokedAt: '2026-12-17T01:00:00.000Z' }) } });
    expect(await code(svc.reissue(SCHOOL, STUDENT, DOC, { reason: 'Lost' }, ctx))).toBe('DOCUMENT_REVOKED');
  });

  it('revokes the original with its duplicates and frees the student for a new TC', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const copy = row({ issuedDocumentId: 'dddddddd-0000-4000-8000-000000000002', entityKey: issuedDocumentKey(STUDENT, 'dddddddd-0000-4000-8000-000000000002'), duplicateOf: DOC, duplicateNumber: 1 });
    const { svc, audit } = build({ items: { [issuedDocumentKey(STUDENT, DOC)]: row(), [copy.entityKey]: copy }, rows: [row(), copy] });
    const out = await svc.revoke(SCHOOL, STUDENT, copy.issuedDocumentId, { reason: 'Wrong leaving date' }, ctx);
    expect(out.revoked).toMatchObject({ by: 'u-1', reason: 'Wrong leaving date' });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items).toHaveLength(3);
    expect(items[0].Update.Key.entityKey).toBe(issuedDocumentKey(STUDENT, DOC));
    expect(items[1].Update.Key.entityKey).toBe(copy.entityKey);
    expect(items[2].Delete).toMatchObject({ Key: { entityKey: activeTransferCertificateKey(STUDENT) }, ConditionExpression: 'issuedDocumentId = :id' });
    expect(events[0]).toMatchObject({ action: 'ISSUED_DOCUMENT_REVOKED', after: { duplicatesRevoked: 1 } });
  });

  const verifyMock = (order: string[] = []): any => ({
    docVerifyOn: jest.fn(async () => true),
    mark: jest.fn(async (id: string) => ({ url: `https://verify.example.test/verify/${id}`, contentHash: 'f'.repeat(64) })),
    put: jest.fn(async () => { order.push('put'); }),
    setStatus: jest.fn(async (_ids: string[], _t: string, s: string) => { order.push(`status:${s}`); }),
    discard: jest.fn(async () => { order.push('discard'); }),
  });

  it('with verification on, prints the verify code, indexes the paper before the commit and keeps the content hash', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const order: string[] = [];
    const v = verifyMock(order);
    const { svc, audit } = build({ verify: v });
    audit.commit.mockImplementation(async () => { order.push('commit'); return 'committed'; });
    const out = await svc.issue(SCHOOL, STUDENT, tc, ctx);
    expect(order).toEqual(['put', 'commit']);
    expect(v.mark).toHaveBeenCalledWith(out.issuedDocumentId, expect.objectContaining({ serialNumber: 'TC-2083-0001' }));
    expect(v.mark.mock.calls[0][1]).not.toHaveProperty('verifyUrl');
    expect(v.put).toHaveBeenCalledWith(out.issuedDocumentId, 't', { schoolName: 'Sample School', documentType: 'transfer_certificate', issuedOn: '2026-12-17', contentHash: 'f'.repeat(64) });
    const stored = audit.commit.mock.calls[0][2][1].Put.Item;
    expect(stored.contentHash).toBe('f'.repeat(64));
    expect(stored.content).not.toHaveProperty('verifyUrl');
  }, 30_000);

  it('the public row carries the paper number and shortened name only while acadPaperCheckCodes is on (#2386)', async () => {
    flags({ acadIssuedDocuments: 'enforce', acadPaperCheckCodes: 'enforce' });
    const v = verifyMock();
    const { svc } = build({ verify: v });
    const out = await svc.issue(SCHOOL, STUDENT, tc, ctx);
    expect(v.put).toHaveBeenCalledWith(out.issuedDocumentId, 't', { schoolName: 'Sample School', documentType: 'transfer_certificate', issuedOn: '2026-12-17', contentHash: 'f'.repeat(64), paperNumber: 'TC-2083-0001', holderName: 'Asha R.' });
  }, 30_000);

  it('a reprint retires the codes on the earlier copies when check codes are on (#2386)', async () => {
    const copyId = 'dddddddd-0000-4000-8000-000000000002';
    const copy = row({ issuedDocumentId: copyId, entityKey: issuedDocumentKey(STUDENT, copyId), duplicateOf: DOC, duplicateNumber: 1 });
    for (const [flagOn, expected] of [[false, []], [true, [[DOC, copyId]]]] as const) {
      flags({ acadIssuedDocuments: 'enforce', ...(flagOn && { acadPaperCheckCodes: 'enforce' }) });
      const v = verifyMock();
      const { svc } = build({ verify: v, items: { [issuedDocumentKey(STUDENT, DOC)]: row({ duplicates: 1 }) }, rows: [row({ duplicates: 1 }), copy] });
      const out = await svc.reissue(SCHOOL, STUDENT, DOC, { reason: 'Lost' }, ctx);
      const row0 = v.put.mock.calls[0][2];
      if (flagOn) expect(row0).toMatchObject({ paperNumber: 'TC-2083-0001', holderName: 'Asha R.' });
      else {
        expect(row0).not.toHaveProperty('paperNumber');
        expect(row0).not.toHaveProperty('holderName');
      }
      const revoked = v.setStatus.mock.calls.filter((c: any[]) => c[2] === 'revoked').map((c: any[]) => [...c[0]].sort());
      expect(revoked).toEqual(expected.map((ids) => [...ids].sort()));
    }
  }, 30_000);

  it('removes the index row when the issue does not commit', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const v = verifyMock();
    const { svc, audit } = build({ verify: v });
    audit.commit.mockRejectedValueOnce(new Error('boom'));
    await expect(svc.issue(SCHOOL, STUDENT, tc, ctx)).rejects.toThrow('boom');
    expect(v.discard).toHaveBeenCalledWith(v.put.mock.calls[0][0], 't');
  }, 30_000);

  it('marks the original and its duplicates revoked before the commit, and restores them when it fails', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const copyId = 'dddddddd-0000-4000-8000-000000000002';
    const copy = row({ issuedDocumentId: copyId, entityKey: issuedDocumentKey(STUDENT, copyId), duplicateOf: DOC, duplicateNumber: 1 });
    const order: string[] = [];
    const v = verifyMock(order);
    const ok = build({ items: { [issuedDocumentKey(STUDENT, DOC)]: row(), [copy.entityKey]: copy }, rows: [row(), copy], verify: v });
    ok.audit.commit.mockImplementation(async () => { order.push('commit'); return 'committed'; });
    await ok.svc.revoke(SCHOOL, STUDENT, DOC, { reason: 'Wrong' }, ctx);
    expect(order).toEqual(['status:revoked', 'commit']);
    expect(v.setStatus).toHaveBeenCalledWith([DOC, copyId], 't', 'revoked');

    const v2 = verifyMock();
    const bad = build({ items: { [issuedDocumentKey(STUDENT, DOC)]: row() }, rows: [row()], verify: v2 });
    bad.audit.commit.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    expect(await code(bad.svc.revoke(SCHOOL, STUDENT, DOC, { reason: 'Wrong' }, ctx))).toBe('DOCUMENT_CHANGED');
    expect(v2.setStatus.mock.calls.map((c: any[]) => c[2])).toEqual(['revoked', 'valid']);
  });

  it('a download writes the audit row before it signs the link, and waits for the scan', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const ready = build({ items: { [issuedDocumentKey(STUDENT, DOC)]: row() } });
    const order: string[] = [];
    ready.audit.commit.mockImplementation(async () => { order.push('audit'); return 'committed'; });
    ready.storage.downloadUrl.mockImplementation(async () => { order.push('sign'); return 'https://get.example.test/x'; });
    expect(await ready.svc.download(SCHOOL, STUDENT, DOC, ctx)).toEqual({ downloadUrl: 'https://get.example.test/x', expiresIn: 120 });
    expect(order).toEqual(['audit', 'sign']);
    expect(ready.storage.downloadUrl.mock.calls[0][2]).toBe('TC-2083-0001.pdf');

    const scanning = build({ items: { [issuedDocumentKey(STUDENT, DOC)]: row({ status: 'scanning' }) } });
    scanning.storage.inspect.mockResolvedValue({ scan: 'pending' });
    expect(await code(scanning.svc.download(SCHOOL, STUDENT, DOC, ctx))).toBe('DOCUMENT_SCANNING');
    expect(scanning.audit.commit).not.toHaveBeenCalled();
  });

  it('a certificate from another school is not found', async () => {
    flags({ acadIssuedDocuments: 'enforce' });
    const { svc } = build({ items: { [issuedDocumentKey(STUDENT, DOC)]: row({ schoolId: 'aaaaaaaa-0000-4000-8000-000000000009' }) } });
    expect(await code(svc.download(SCHOOL, STUDENT, DOC, ctx))).toBe('ISSUED_DOCUMENT_NOT_FOUND');
  });

  describe('grade-sheets and transcripts (#1858 B7)', () => {
    const RC = 'eeeeeeee-0000-4000-8000-000000000001';
    it('are refused while acadResultPapers is off, and read nothing', async () => {
      flags({ acadIssuedDocuments: 'enforce' });
      const { svc, results } = build();
      expect(await code(svc.issue(SCHOOL, STUDENT, { documentType: 'grade_sheet', resultCardId: RC }, ctx))).toBe('RESULT_PAPERS_DISABLED');
      expect(results.gradeSheet).not.toHaveBeenCalled();
    });

    it('a grade-sheet prints the published card on its layout template, with a GS serial', async () => {
      flags({ acadIssuedDocuments: 'enforce', acadResultPapers: 'enforce' });
      const { svc, results, identity, audit } = build();
      const out = await svc.issue(SCHOOL, STUDENT, { documentType: 'grade_sheet', resultCardId: RC, issuedOn: '2026-12-17' }, ctx);
      expect(results.gradeSheet).toHaveBeenCalledWith(expect.anything(), SCHOOL, STUDENT, RC, ctx);
      expect(identity.getCurrentTemplate).toHaveBeenCalledWith(SCHOOL, 'SEE_GRADE_SHEET', ctx);
      expect(out.serialNumber).toBe('GS-2083-0001');
      const doc = audit.commit.mock.calls[0][2][1].Put.Item;
      expect(doc.content).toMatchObject({ kind: 'grade_sheet', format: 'see', gradeLevel: '10', gpa: 3.6, student: { name: 'Asha Rai', studentNumber: 'S-1' } });
      expect(doc.content.student.admissionDate).toBeUndefined();
      expect(doc.look.docType).toBe('SEE_GRADE_SHEET');
      expect(doc.resultCardId).toBe(RC);
    });

    it('a transcript prints every year with the cumulative GPA on the TRANSCRIPT template', async () => {
      flags({ acadIssuedDocuments: 'enforce', acadResultPapers: 'enforce' });
      const { svc, audit, identity } = build();
      const out = await svc.issue(SCHOOL, STUDENT, { documentType: 'transcript', issuedOn: '2026-12-17' }, ctx);
      expect(out.serialNumber).toBe('TR-2083-0001');
      const doc = audit.commit.mock.calls[0][2][1].Put.Item;
      expect(doc.content).toMatchObject({ kind: 'transcript', cumulativeGpa: 3.4 });
      expect(doc.content.years).toHaveLength(2);
      expect(identity.getCurrentTemplate).toHaveBeenCalledWith(SCHOOL, 'TRANSCRIPT', ctx);
    });

    it('the results service errors pass through unchanged', async () => {
      flags({ acadIssuedDocuments: 'enforce', acadResultPapers: 'enforce' });
      const err = Object.assign(new Error('x'), { response: { code: 'RESULT_CARD_NOT_PUBLISHED' } });
      const { svc, storage } = build({ results: { gradeSheet: jest.fn().mockRejectedValue(err), transcript: jest.fn() } });
      expect(await code(svc.issue(SCHOOL, STUDENT, { documentType: 'grade_sheet', resultCardId: RC }, ctx))).toBe('RESULT_CARD_NOT_PUBLISHED');
      expect(storage.put).not.toHaveBeenCalled();
    });
  });
});
