/**
 * ACAD-8.B09 (#1260.5, #1262.2) — student documents and the transfer
 * certificate: the bodies, the document lifecycle, the scope check, the TC
 * claim and the role table. Over DynamoDB Local: student-documents.integration.spec.ts.
 */
import { addStudentDocumentSchema, studentDocumentLegalHoldSchema, transferStudentSchema, withdrawStudentSchema } from '@aibrains/shared-types';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { StudentDocumentsController } from './student-documents.controller';
import { REPLACEMENT_CLAIM_MS, StudentDocumentsService, replacementPending, supersededBy } from './student-documents.service';
import { transferCertificateClaimKey, transferCertificateConflict, transferCertificateWrite } from '../enrollment/transfer-certificate';

const STUDENT = 'cccccccc-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'office-1', jwtToken: 'j', role: 'User' } as any;
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]);
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

describe('bodies', () => {
  it('a document is a PDF or image; a photo is an image without a number; a TC rides on withdraw and transfer', () => {
    expect(addStudentDocumentSchema.safeParse({ documentType: 'birth_certificate', fileName: 'bc.pdf', fileType: 'application/pdf', fileSize: 1000, issuerDocumentIdentificationCode: '12-34-5678' }).success).toBe(true);
    expect(addStudentDocumentSchema.safeParse({ documentType: 'photo', fileName: 'p.pdf', fileType: 'application/pdf', fileSize: 1000 }).success).toBe(false);
    expect(addStudentDocumentSchema.safeParse({ documentType: 'photo', fileName: 'p.jpg', fileType: 'image/jpeg', fileSize: 1000, issuerDocumentIdentificationCode: 'x' }).success).toBe(false);
    expect(addStudentDocumentSchema.safeParse({ documentType: 'other', fileName: 'x.docx', fileType: 'application/msword', fileSize: 1 }).success).toBe(false);
    const tc = { transferCertificateNumber: 'TC-2081-014', issueDate: '2026-11-20' };
    expect(withdrawStudentSchema.safeParse({ withdrawalDate: '2026-11-20', reason: 'Moving', exitWithdrawTypeDescriptor: 'Transferred', transferCertificate: tc }).success).toBe(true);
    expect(transferStudentSchema.safeParse({ newSchoolId: SCHOOL, effectiveDate: '2026-11-20', transferCertificate: tc }).success).toBe(true);
  });
});

describe('transfer certificate writes', () => {
  it('off: refused; on: SET on the association and a claim on the school\'s number that the same student may repeat', async () => {
    flags({});
    expect(await code(transferCertificateWrite('table', 't', SCHOOL, STUDENT, { transferCertificateNumber: 'TC-1', issueDate: '2026-11-20' }, 'now'))).toBe('TRANSFER_CERTIFICATE_DISABLED');
    expect(await transferCertificateWrite('table', 't', SCHOOL, STUDENT, undefined, 'now')).toBeUndefined();
    flags({ acadTransferCertificate: 'on' });
    const w = (await transferCertificateWrite('table', 't', SCHOOL, STUDENT, { transferCertificateNumber: ' tc-1 ', issueDate: '2026-11-20' }, 'now'))!;
    expect(w.set).toContain('transferCertificateNumber = :tcNumber');
    expect(w.claim.Put!.Item!.entityKey).toBe(transferCertificateClaimKey(SCHOOL, 'TC-1'));
    expect(w.claim.Put!.ConditionExpression).toBe('attribute_not_exists(entityKey) OR studentId = :sid');
    const cancelled = Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }] });
    expect(transferCertificateConflict(cancelled, 2, 'TC-1')?.getResponse()).toMatchObject({ code: 'TRANSFER_CERTIFICATE_NUMBER_TAKEN' });
    expect(transferCertificateConflict(cancelled, 0, 'TC-1')).toBeUndefined();
  });
});

describe('StudentDocumentsService', () => {
  const body = { documentType: 'birth_certificate' as const, fileName: 'bc.pdf', fileType: 'application/pdf' as const, fileSize: 1000, issuerDocumentIdentificationCode: '12-34-5678' };
  function build(row?: any, inScope = true, role = 'Principal', scopeType = 'school', readOnlyGrant?: boolean, student: any = { studentId: STUDENT, guardians: [{ userId: 'office-1' }] }) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      putItem: jest.fn().mockResolvedValue(undefined),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === `STUDENT#${STUDENT}` ? student : (row ?? null))),
      updateItem: jest.fn(async (_c: unknown, _t: string, _k: string, _e: string, values: Record<string, unknown>) => ({ ...row, status: values[':status'] ?? row?.status })),
      query: jest.fn().mockResolvedValue({ items: row ? [row] : [], hasMore: false }),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: scopeType, schoolId: SCHOOL, role, readOnlyGrant }), checkStudentInScope: jest.fn().mockResolvedValue(inScope) };
    const storage: any = {
      uploadUrl: jest.fn().mockResolvedValue('https://upload.example.test/put'),
      downloadUrl: jest.fn().mockResolvedValue('https://upload.example.test/get'),
      inspect: jest.fn().mockResolvedValue({ contentType: 'application/pdf', contentLength: 1000, scan: 'clean' }),
      firstBytes: jest.fn().mockResolvedValue(PDF_BYTES),
    };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    return { svc: new StudentDocumentsService(ddb, scope, storage, audit), ddb, storage, audit };
  }
  const stored = { documentId: 'd1', studentId: STUDENT, schoolId: SCHOOL, documentType: 'birth_certificate', fileName: 'bc.pdf', fileType: 'application/pdf', fileSize: 1000, status: 'pending', storageKey: 'k', isActive: true, version: 1, entityKey: 'STUDENT_DOCUMENT#x', createdAt: '2026-11-20T00:00:00.000Z', createdBy: 'office-1' };

  it('writes need acadStudentDocuments and the student in scope; reads need the scope too', async () => {
    flags({});
    expect(await code(build().svc.add(SCHOOL, STUDENT, body, ctx))).toBe('STUDENT_DOCUMENTS_DISABLED');
    flags({ acadStudentDocuments: 'on' });
    expect(await code(build(undefined, false).svc.add(SCHOOL, STUDENT, body, ctx))).toBe('STUDENT_NOT_IN_SCOPE');
    expect(await code(build(undefined, false).svc.list(SCHOOL, STUDENT, ctx))).toBe('STUDENT_NOT_IN_SCOPE');
  });

  it('own-photo paths take only a photo: other types are refused before anything is stored or settled', async () => {
    flags({ acadStudentDocuments: 'on' });
    const { svc, ddb, storage } = build(undefined, true, 'Student');
    expect(await code(svc.addOwnPhoto(SCHOOL, STUDENT, body, ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
    expect(ddb.putItem).not.toHaveBeenCalled();
    const photo = { ...body, documentType: 'photo' as const, fileName: 'me.jpg', fileType: 'image/jpeg' as const };
    expect(await code(svc.addOwnPhoto(SCHOOL, STUDENT, photo, ctx))).toBe('ok');
    expect(ddb.putItem.mock.calls[0][1]).toMatchObject({ documentType: 'photo', studentId: STUDENT });
    expect(storage.uploadUrl).toHaveBeenCalledTimes(1);
    const other = build({ documentId: 'd1', studentId: STUDENT, schoolId: SCHOOL, documentType: 'birth_certificate', status: 'pending', isActive: true, storageKey: 'k' }, true, 'Student');
    expect(await code(other.svc.completeOwnPhoto(SCHOOL, STUDENT, 'd1', ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
    expect(other.storage.inspect).not.toHaveBeenCalled();
  });

  it('add stores the document pending under the tenant\'s documents prefix with a signed upload', async () => {
    flags({ acadStudentDocuments: 'on' });
    const { svc, ddb, storage } = build();
    const res = await svc.add(SCHOOL, STUDENT, body, ctx);
    expect(res).toMatchObject({ uploadUrl: 'https://upload.example.test/put', document: { status: 'pending', issuerDocumentIdentificationCode: '12-34-5678' } });
    const [, entity, condition] = ddb.putItem.mock.calls[0];
    expect(entity.storageKey).toMatch(new RegExp(`^tenants/t/documents/${SCHOOL}/student/${STUDENT}/[0-9a-f-]+/v1/original$`));
    expect(condition).toBe('attribute_not_exists(entityKey)');
    expect(storage.uploadUrl).toHaveBeenCalledWith('j', entity.storageKey, 'application/pdf', 1000);
  });

  it('complete: nothing uploaded is a conflict; no scan tag yet is scanning; infected is quarantined; clean needs the announced size and type and the real type to match', async () => {
    flags({ acadStudentDocuments: 'on' });
    const status = async (patch: Record<string, unknown>, bytes?: Uint8Array) => {
      const b = build(stored);
      b.storage.inspect.mockResolvedValue({ contentType: 'application/pdf', contentLength: 1000, scan: 'clean', ...patch });
      if (bytes) b.storage.firstBytes.mockResolvedValue(bytes);
      return (await b.svc.complete(SCHOOL, STUDENT, 'd1', ctx)).status;
    };
    expect(await status({})).toBe('ready');
    expect(await status({ scan: 'pending' })).toBe('scanning');
    expect(await status({ scan: 'infected' })).toBe('quarantined');
    expect(await status({ scan: 'rejected' })).toBe('quarantined');
    expect(await status({}, new Uint8Array([0x4d, 0x5a, 0, 0]))).toBe('quarantined');
    const missing = build(stored);
    missing.storage.inspect.mockResolvedValue(null);
    expect(await code(missing.svc.complete(SCHOOL, STUDENT, 'd1', ctx))).toBe('DOCUMENT_NOT_UPLOADED');
    expect(await status({ contentType: 'image/png' })).toBe('quarantined');
    expect(await status({ contentLength: 999 })).toBe('quarantined');
  });

  it('the list shows only ready documents with a two-minute signed read and one audit row each; scanning shows no link; another school\'s id is not found', async () => {
    flags({ acadStudentDocuments: 'on' });
    expect((await build(stored).svc.list(SCHOOL, STUDENT, ctx)).items).toEqual([]);
    const ready = build({ ...stored, status: 'ready' });
    const list = await ready.svc.list(SCHOOL, STUDENT, ctx);
    expect(list.items.map((d) => [d.documentId, d.downloadUrl])).toEqual([['d1', 'https://upload.example.test/get']]);
    expect(ready.audit.commit).toHaveBeenCalledWith(expect.anything(), ctx, [], [expect.objectContaining({ action: 'student_document.viewed', target: { type: 'student_document', id: 'd1' } })]);
    expect(JSON.stringify(list)).not.toContain('storageKey');
    const scanning = build({ ...stored, status: 'scanning' });
    scanning.storage.inspect.mockResolvedValue({ scan: 'pending' });
    const waiting = await scanning.svc.list(SCHOOL, STUDENT, ctx);
    expect(waiting.items.map((d) => [d.status, d.downloadUrl])).toEqual([['scanning', undefined]]);
    expect(scanning.audit.commit).not.toHaveBeenCalled();
    expect(await code(build({ ...stored, schoolId: 'other' }).svc.remove(SCHOOL, STUDENT, 'd1', ctx))).toBe('DOCUMENT_NOT_FOUND');
  });

  it('a view-only review grant is shown no care document', async () => {
    flags({ acadStudentDocuments: 'on' });
    for (const documentType of ['medical', 'counselor_note']) {
      const row = { ...stored, documentType, status: 'ready' };
      expect((await build(row).svc.list(SCHOOL, STUDENT, ctx)).items).toHaveLength(1);
      const reviewer = build(row, true, 'Principal', 'school', true);
      expect((await reviewer.svc.list(SCHOOL, STUDENT, ctx)).items).toEqual([]);
      expect(reviewer.audit.commit).not.toHaveBeenCalled();
    }
  });

  it('#1850 removing a document records when, for the retention sweep', async () => {
    flags({ acadStudentDocuments: 'on' });
    const b = build({ ...stored, status: 'ready' });
    await b.svc.remove(SCHOOL, STUDENT, 'd1', ctx);
    const values = b.ddb.updateItem.mock.calls[0][4];
    expect(values[':isActive']).toBe(false);
    expect(Date.parse(values[':removedAt'])).not.toBeNaN();
  });

  it('#1850 legal hold: a reason to place it; the principal or tenant admin only; works on a removed document; audited', async () => {
    flags({ acadStudentDocuments: 'on' });
    expect(studentDocumentLegalHoldSchema.safeParse({ legalHold: true }).success).toBe(false);
    expect(studentDocumentLegalHoldSchema.safeParse({ legalHold: true, reason: 'Court request' }).success).toBe(true);
    expect(studentDocumentLegalHoldSchema.safeParse({ legalHold: false }).success).toBe(true);
    expect(studentDocumentLegalHoldSchema.safeParse({ legalHold: false, extra: 1 }).success).toBe(false);
    const hold = { legalHold: true, reason: 'Court request' };
    for (const role of ['VicePrincipal', 'Teacher', 'Accountant']) {
      const b = build({ ...stored, status: 'ready' }, true, role);
      expect(await code(b.svc.setLegalHold(SCHOOL, STUDENT, 'd1', hold, ctx))).toBe('LEGAL_HOLD_NOT_ALLOWED');
      expect(b.ddb.updateItem).not.toHaveBeenCalled();
    }
    const removed = build({ ...stored, status: 'ready', isActive: false, removedAt: '2026-11-25T00:00:00.000Z' }, true, 'TenantAdmin');
    await removed.svc.setLegalHold(SCHOOL, STUDENT, 'd1', hold, ctx);
    const [, , , expr, values] = removed.ddb.updateItem.mock.calls[0];
    expect(expr).toContain('#legalHold = :legalHold');
    expect(values).toMatchObject({ ':legalHold': true, ':legalHoldBy': 'office-1', ':v': 1 });
    expect(removed.audit.commit).toHaveBeenCalledWith(expect.anything(), ctx, [], [expect.objectContaining({
      action: 'student_document.legal_hold_placed', after: { legalHold: true, reason: 'Court request' },
    })]);
    const already = build({ ...stored, status: 'ready', legalHold: true });
    expect(await already.svc.setLegalHold(SCHOOL, STUDENT, 'd1', hold, ctx)).toMatchObject({ legalHold: true });
    expect(already.ddb.updateItem).not.toHaveBeenCalled();
    const release = build({ ...stored, status: 'ready', legalHold: true });
    await release.svc.setLegalHold(SCHOOL, STUDENT, 'd1', { legalHold: false }, ctx);
    expect(release.ddb.updateItem.mock.calls[0][4][':legalHold']).toBe(false);
    expect(release.audit.commit.mock.calls[0][3][0].action).toBe('student_document.legal_hold_released');
  });

  it('#1850 a held document cannot be removed', async () => {
    flags({ acadStudentDocuments: 'on' });
    const b = build({ ...stored, status: 'ready', legalHold: true });
    expect(await code(b.svc.remove(SCHOOL, STUDENT, 'd1', ctx))).toBe('DOCUMENT_ON_LEGAL_HOLD');
    expect(b.ddb.updateItem).not.toHaveBeenCalled();
  });

  it('no audit row, no link: a failed audit write refuses the list', async () => {
    flags({ acadStudentDocuments: 'on' });
    const b = build({ ...stored, status: 'ready' });
    b.audit.commit.mockRejectedValue(new Error('ddb down'));
    await expect(b.svc.list(SCHOOL, STUDENT, ctx)).rejects.toThrow('ddb down');
    expect(b.storage.downloadUrl).not.toHaveBeenCalled();
  });

  it('the type catalog gates by role and relation: a teacher sees only the photo, a parent not the guardian ID, a Vice Principal cannot upload a medical file', async () => {
    flags({ acadStudentDocuments: 'on' });
    const rows = [
      { ...stored, documentId: 'a', documentType: 'photo', status: 'ready' },
      { ...stored, documentId: 'b', documentType: 'birth_certificate', status: 'ready' },
      { ...stored, documentId: 'c', documentType: 'guardian_id', status: 'ready' },
    ];
    const ids = async (role: string, type: string) => {
      const b = build(undefined, true, role, type);
      b.ddb.query.mockResolvedValue({ items: rows, hasMore: false });
      return (await b.svc.list(SCHOOL, STUDENT, ctx)).items.map((d) => d.documentId).sort();
    };
    expect(await ids('Teacher', 'section')).toEqual(['a']);
    expect(await ids('Parent', 'student')).toEqual(['a', 'b']);
    expect(await ids('Principal', 'school')).toEqual(['a', 'b', 'c']);
    expect(await ids('Accountant', 'school')).toEqual([]);
    expect(await code(build(undefined, true, 'VicePrincipal').svc.add(SCHOOL, STUDENT, { ...body, documentType: 'medical' }, ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
    expect(await code(build(undefined, true, 'Parent', 'student').svc.add(SCHOOL, STUDENT, body, ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
  });

  it('a contactRestricted or record-blocked guardian (or unreadable student) is refused before listing documents (#2842)', async () => {
    flags({ acadStudentDocuments: 'on' });
    for (const student of [
      { studentId: STUDENT, guardians: [{ userId: 'office-1', contactRestricted: true }] },
      { studentId: STUDENT, guardians: [{ userId: 'office-1' }], recordAccessBlocks: [{ userId: 'office-1' }] },
      null,
    ]) {
      const b = build({ ...stored, status: 'ready' }, true, 'Parent', 'student', undefined, student);
      expect(await code(b.svc.list(SCHOOL, STUDENT, ctx))).toBe('STUDENT_NOT_IN_SCOPE');
      expect(b.ddb.query).not.toHaveBeenCalled();
      expect(b.audit.commit).not.toHaveBeenCalled();
      expect(b.storage.downloadUrl).not.toHaveBeenCalled();
    }
  });

  it('replace adds the new file pending beside the live old one, under a check on the old one, and signs the upload after (#1845)', async () => {
    flags({ acadStudentDocuments: 'on' });
    const b = build({ ...stored, status: 'ready' });
    b.ddb.getTableName = jest.fn(() => 'tbl');
    const order: string[] = [];
    b.audit.commit.mockImplementation(async () => { order.push('commit'); return 'committed'; });
    b.storage.uploadUrl.mockImplementation(async () => { order.push('sign'); return 'https://upload.example.test/put'; });
    const res = await b.svc.replace(SCHOOL, STUDENT, 'd1', body, ctx);
    expect(order).toEqual(['commit', 'sign']);
    expect(res.document).toMatchObject({ status: 'pending', replacesDocumentId: 'd1', documentType: 'birth_certificate' });
    expect(res.document.documentId).not.toBe('d1');
    const [, , items, events] = b.audit.commit.mock.calls[0];
    expect(items[0].Put).toMatchObject({ TableName: 'tbl', ConditionExpression: 'attribute_not_exists(entityKey)', Item: expect.objectContaining({ replacesDocumentId: 'd1' }) });
    expect(items[1].Update.Key).toEqual({ tenantId: 't', entityKey: 'STUDENT_DOCUMENT#x' });
    expect(items[1].Update.ConditionExpression).toContain('#version = :v AND isActive = :on');
    expect(items[1].Update.ConditionExpression).toContain('(attribute_not_exists(pendingReplacementId) OR pendingReplacementAt < :stale)');
    expect(items[1].Update.UpdateExpression).toContain('SET pendingReplacementId = :new, pendingReplacementAt = :at');
    expect(items[1].Update.ExpressionAttributeValues[':new']).toBe(res.document.documentId);
    expect(events).toEqual([expect.objectContaining({ action: 'student_document.replacement_added', target: { type: 'student_document', id: 'd1' } })]);
    expect(b.ddb.putItem).not.toHaveBeenCalled();
  });

  it('a replacement that passes its checks becomes ready and removes the old one in one transaction (#1845)', async () => {
    flags({ acadStudentDocuments: 'on' });
    const pendingNew = { ...stored, documentId: 'd2', entityKey: 'STUDENT_DOCUMENT#y', replacesDocumentId: 'd1', status: 'scanning', version: 2 };
    const b = build(pendingNew);
    b.ddb.getTableName = jest.fn(() => 'tbl');
    const done = await b.svc.complete(SCHOOL, STUDENT, 'd2', ctx);
    expect(done.status).toBe('ready');
    const [, , items, events] = b.audit.commit.mock.calls[0];
    expect(items[0].Update).toMatchObject({ Key: { tenantId: 't', entityKey: 'STUDENT_DOCUMENT#y' }, ConditionExpression: '#version = :v' });
    expect(items[0].Update.ExpressionAttributeValues).toMatchObject({ ':ready': 'ready', ':v': 2 });
    expect(items[1].Update.Key.entityKey).toContain('d1');
    expect(items[1].Update.UpdateExpression).toContain('isActive = :off, removedAt = :now, replacedBy = :new');
    expect(items[1].Update.ConditionExpression).toContain('attribute_not_exists(replacedBy) AND pendingReplacementId = :new');
    expect(items[1].Update.UpdateExpression).toContain('REMOVE pendingReplacementId, pendingReplacementAt');
    expect(items[1].Update.ExpressionAttributeValues[':new']).toBe('d2');
    expect(events).toEqual([expect.objectContaining({ action: 'student_document.replaced', target: { type: 'student_document', id: 'd1' } })]);
    expect(b.ddb.updateItem).not.toHaveBeenCalled();
  });

  it('if the old document changed meanwhile (held, removed), the replacement still becomes ready and the old one is left (#1845)', async () => {
    flags({ acadStudentDocuments: 'on' });
    const pendingNew = { ...stored, documentId: 'd2', entityKey: 'STUDENT_DOCUMENT#y', replacesDocumentId: 'd1', status: 'scanning', version: 2 };
    const b = build(pendingNew);
    b.ddb.getTableName = jest.fn(() => 'tbl');
    b.ddb.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => (key.endsWith('#d1') ? { ...stored, status: 'ready', legalHold: true, pendingReplacementId: 'd2' } : pendingNew));
    b.audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }] }));
    expect((await b.svc.complete(SCHOOL, STUDENT, 'd2', ctx)).status).toBe('ready');
    expect(b.ddb.updateItem.mock.calls[0][4]).toMatchObject({ ':status': 'ready', ':v': 2 });
    const raced = build(pendingNew);
    raced.ddb.getTableName = jest.fn(() => 'tbl');
    raced.audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }] }));
    expect(await code(raced.svc.complete(SCHOOL, STUDENT, 'd2', ctx))).toBe('DOCUMENT_CHANGED');
  });

  it('replace refuses another kind, a held document, a role that cannot upload the kind, and a race (#1845)', async () => {
    flags({ acadStudentDocuments: 'on' });
    expect(await code(build({ ...stored, status: 'ready' }).svc.replace(SCHOOL, STUDENT, 'd1', { ...body, documentType: 'transfer_certificate' }, ctx))).toBe('DOCUMENT_TYPE_MISMATCH');
    expect(await code(build({ ...stored, legalHold: true }).svc.replace(SCHOOL, STUDENT, 'd1', body, ctx))).toBe('DOCUMENT_ON_LEGAL_HOLD');
    expect(await code(build(stored, true, 'Teacher', 'section').svc.replace(SCHOOL, STUDENT, 'd1', body, ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
    const raced = build(stored);
    raced.ddb.getTableName = jest.fn(() => 'tbl');
    raced.audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException' }));
    expect(await code(raced.svc.replace(SCHOOL, STUDENT, 'd1', body, ctx))).toBe('DOCUMENT_CHANGED');
    expect(await code(build({ ...stored, isActive: false }).svc.replace(SCHOOL, STUDENT, 'd1', body, ctx))).toBe('DOCUMENT_NOT_FOUND');
  });

  it('only one replacement of a document is under way at a time; a claim older than 24 hours no longer blocks (#1845)', async () => {
    flags({ acadStudentDocuments: 'on' });
    const fresh = build({ ...stored, status: 'ready', pendingReplacementId: 'd9', pendingReplacementAt: new Date(Date.now() - 60_000).toISOString() });
    expect(await code(fresh.svc.replace(SCHOOL, STUDENT, 'd1', body, ctx))).toBe('REPLACEMENT_PENDING');
    expect(fresh.audit.commit).not.toHaveBeenCalled();
    const stale = build({ ...stored, status: 'ready', pendingReplacementId: 'd9', pendingReplacementAt: new Date(Date.now() - REPLACEMENT_CLAIM_MS - 60_000).toISOString() });
    stale.ddb.getTableName = jest.fn(() => 'tbl');
    expect(await code(stale.svc.replace(SCHOOL, STUDENT, 'd1', body, ctx))).toBe('ok');
    expect(replacementPending({ pendingReplacementId: 'd9', pendingReplacementAt: new Date().toISOString() })).toBe(true);
    expect(replacementPending({})).toBe(false);
  });

  it('a stale replacement that finishes after a newer one took over is set aside, never live beside it (#1845)', async () => {
    flags({ acadStudentDocuments: 'on' });
    const pendingNew = { ...stored, documentId: 'd2', entityKey: 'STUDENT_DOCUMENT#y', replacesDocumentId: 'd1', status: 'scanning', version: 2 };
    const b = build(pendingNew);
    b.ddb.getTableName = jest.fn(() => 'tbl');
    b.ddb.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => (key.endsWith('#d1') ? { ...stored, status: 'ready', pendingReplacementId: 'd3' } : pendingNew));
    b.audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }] }));
    expect(await code(b.svc.complete(SCHOOL, STUDENT, 'd2', ctx))).toBe('REPLACEMENT_SUPERSEDED');
    expect(b.ddb.updateItem.mock.calls[0][4]).toMatchObject({ ':status': 'ready', ':isActive': false });
  });

  it('a late replacement is set aside after another replaced the document, or after another released its claim (#1845)', async () => {
    flags({ acadStudentDocuments: 'on' });
    const pendingNew = { ...stored, documentId: 'd2', entityKey: 'STUDENT_DOCUMENT#y', replacesDocumentId: 'd1', status: 'scanning', version: 2 };
    const cancelled = Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }] });
    for (const oldNow of [
      { ...stored, status: 'ready', isActive: false, replacedBy: 'd3' },
      { ...stored, status: 'ready', isActive: true },
    ]) {
      const b = build(pendingNew);
      b.ddb.getTableName = jest.fn(() => 'tbl');
      b.ddb.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => (key.endsWith('#d1') ? oldNow : pendingNew));
      b.audit.commit.mockRejectedValue(cancelled);
      expect(await code(b.svc.complete(SCHOOL, STUDENT, 'd2', ctx))).toBe('REPLACEMENT_SUPERSEDED');
      expect(b.ddb.updateItem.mock.calls[0][4]).toMatchObject({ ':isActive': false });
    }
    expect(supersededBy({ isActive: false }, 'd2')).toBe(false);
    expect(supersededBy({ isActive: true, pendingReplacementId: 'd2' }, 'd2')).toBe(false);
    expect(supersededBy({ isActive: false, replacedBy: 'd2' }, 'd2')).toBe(false);
  });

  it('two replaces racing: the loser is told a replacement is under way (#1845)', async () => {
    flags({ acadStudentDocuments: 'on' });
    const b = build({ ...stored, status: 'ready' });
    b.ddb.getTableName = jest.fn(() => 'tbl');
    b.ddb.getItem.mockResolvedValueOnce({ ...stored, status: 'ready' }).mockResolvedValueOnce({ ...stored, status: 'ready', pendingReplacementId: 'd9', pendingReplacementAt: new Date().toISOString() });
    b.audit.commit.mockRejectedValue(Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }] }));
    expect(await code(b.svc.replace(SCHOOL, STUDENT, 'd1', body, ctx))).toBe('REPLACEMENT_PENDING');
  });

  it('a refused replacement frees the document for another, only if it still holds the claim (#1845)', async () => {
    flags({ acadStudentDocuments: 'on' });
    const pendingNew = { ...stored, documentId: 'd2', entityKey: 'STUDENT_DOCUMENT#y', replacesDocumentId: 'd1', status: 'scanning', version: 2 };
    const b = build(pendingNew);
    b.storage.inspect.mockResolvedValue({ scan: 'infected' });
    expect((await b.svc.complete(SCHOOL, STUDENT, 'd2', ctx)).status).toBe('quarantined');
    const release = b.ddb.updateItem.mock.calls[1];
    expect(release[2]).toContain('d1');
    expect(release[3]).toBe('REMOVE pendingReplacementId, pendingReplacementAt');
    expect(release[4]).toEqual({ ':me': 'd2' });
    expect(release[5]).toBe('pendingReplacementId = :me');
  });

  it('restore is refused while the replacement is live (#1845)', async () => {
    flags({ acadStudentDocuments: 'on' });
    const old = { ...stored, status: 'ready', isActive: false, removedAt: '2026-12-01T00:00:00.000Z', replacedBy: 'd2' };
    const b = build(old);
    b.ddb.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => (key.includes('d2') ? { ...stored, documentId: 'd2', isActive: true } : old));
    expect(await code(b.svc.restore(SCHOOL, STUDENT, 'd1', ctx))).toBe('DOCUMENT_REPLACED');
    expect(b.ddb.updateItem).not.toHaveBeenCalled();
  });

  it('restore brings back a removed document, drops removedAt and replacedBy, and audits it; a live one is returned as is (#1845)', async () => {
    flags({ acadStudentDocuments: 'on' });
    const removed = { ...stored, status: 'ready', isActive: false, removedAt: '2026-12-01T00:00:00.000Z', replacedBy: 'd2' };
    const b = build(removed);
    b.ddb.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => (key.includes('d2') ? { ...stored, documentId: 'd2', isActive: false } : removed));
    await b.svc.restore(SCHOOL, STUDENT, 'd1', ctx);
    const [, , , expr, values] = b.ddb.updateItem.mock.calls[0];
    expect(expr).toMatch(/^SET #isActive = :isActive, .* REMOVE removedAt, replacedBy$/);
    expect(values).toMatchObject({ ':isActive': true, ':v': 1 });
    expect(b.audit.commit.mock.calls[0][3]).toEqual([expect.objectContaining({ action: 'student_document.restored' })]);
    const live = build({ ...stored, status: 'ready' });
    expect((await live.svc.restore(SCHOOL, STUDENT, 'd1', ctx)).documentId).toBe('d1');
    expect(live.ddb.updateItem).not.toHaveBeenCalled();
    expect(await code(build({ ...stored, isActive: false }, true, 'Parent', 'student').svc.restore(SCHOOL, STUDENT, 'd1', ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
  });
});

describe('student documents role table', () => {
  const allowed = (out: Record<string, unknown>) => Object.keys(out).filter((p) => out[p] === 'allow').sort();
  const run = (handler: (...args: never[]) => unknown, extra: Record<string, unknown> = {}) =>
    roleTable(createAccessHarness({ service: 'academics' }), { controller: StudentDocumentsController, handler, params: { studentId: STUDENT, documentId: 'd1' }, query: { schoolId: SCHOOL }, ...extra }, async () => undefined);

  it('the list needs students:view (a guardian or student then only their own, by scope); add, complete and remove students:edit', async () => {
    expect(allowed(await run(StudentDocumentsController.prototype.list))).toEqual(['Accountant', 'Counselor', 'Nurse', 'Parent', 'Principal', 'Staff', 'Student', 'Teacher', 'TenantAdmin', 'VicePrincipal']);
    const writers = ['Principal', 'TenantAdmin', 'VicePrincipal'];
    expect(allowed(await run(StudentDocumentsController.prototype.add, { body: {} }))).toEqual(writers);
    expect(allowed(await run(StudentDocumentsController.prototype.complete))).toEqual(writers);
    expect(allowed(await run(StudentDocumentsController.prototype.remove))).toEqual(writers);
    expect(allowed(await run(StudentDocumentsController.prototype.replace, { body: {} }))).toEqual(writers);
    expect(allowed(await run(StudentDocumentsController.prototype.restore))).toEqual(writers);
  });
});
