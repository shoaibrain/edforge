/**
 * ACAD-8.B09 (#1260.5, #1262.2) — student documents and the transfer
 * certificate: the bodies, the document lifecycle, the scope check, the TC
 * claim and the role table. Over DynamoDB Local: student-documents.integration.spec.ts.
 */
import { addStudentDocumentSchema, transferStudentSchema, withdrawStudentSchema } from '@aibrains/shared-types';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { StudentDocumentsController } from './student-documents.controller';
import { StudentDocumentsService } from './student-documents.service';
import { transferCertificateClaimKey, transferCertificateConflict, transferCertificateWrite } from '../enrollment/transfer-certificate';

const STUDENT = 'cccccccc-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'office-1', jwtToken: 'j', role: 'User' } as any;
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
  function build(row?: any, inScope = true) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      putItem: jest.fn().mockResolvedValue(undefined),
      getItem: jest.fn().mockResolvedValue(row ?? null),
      updateItem: jest.fn(async (_c: unknown, _t: string, _k: string, _e: string, values: Record<string, unknown>) => ({ ...row, status: values[':status'] ?? row?.status })),
      query: jest.fn().mockResolvedValue({ items: row ? [row] : [], hasMore: false }),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL }), checkStudentInScope: jest.fn().mockResolvedValue(inScope) };
    const storage: any = {
      uploadUrl: jest.fn().mockResolvedValue('https://upload.example.test/put'),
      downloadUrl: jest.fn().mockResolvedValue('https://upload.example.test/get'),
      head: jest.fn().mockResolvedValue({ contentType: 'application/pdf', contentLength: 1000 }),
    };
    return { svc: new StudentDocumentsService(ddb, scope, storage), ddb, storage };
  }
  const stored = { documentId: 'd1', studentId: STUDENT, schoolId: SCHOOL, documentType: 'birth_certificate', fileName: 'bc.pdf', fileType: 'application/pdf', fileSize: 1000, status: 'pending', storageKey: 'k', isActive: true, version: 1, entityKey: 'STUDENT_DOCUMENT#x', createdAt: '2026-11-20T00:00:00.000Z', createdBy: 'office-1' };

  it('writes need acadStudentDocuments and the student in scope; reads need the scope too', async () => {
    flags({});
    expect(await code(build().svc.add(SCHOOL, STUDENT, body, ctx))).toBe('STUDENT_DOCUMENTS_DISABLED');
    flags({ acadStudentDocuments: 'on' });
    expect(await code(build(undefined, false).svc.add(SCHOOL, STUDENT, body, ctx))).toBe('STUDENT_NOT_IN_SCOPE');
    expect(await code(build(undefined, false).svc.list(SCHOOL, STUDENT, ctx))).toBe('STUDENT_NOT_IN_SCOPE');
  });

  it('add stores the document pending under the tenant\'s academics prefix with a signed upload', async () => {
    flags({ acadStudentDocuments: 'on' });
    const { svc, ddb, storage } = build();
    const res = await svc.add(SCHOOL, STUDENT, body, ctx);
    expect(res).toMatchObject({ uploadUrl: 'https://upload.example.test/put', document: { status: 'pending', issuerDocumentIdentificationCode: '12-34-5678' } });
    const [, entity, condition] = ddb.putItem.mock.calls[0];
    expect(entity.storageKey).toMatch(new RegExp(`^tenants/t/academics/students/${SCHOOL}/${STUDENT}/`));
    expect(condition).toBe('attribute_not_exists(entityKey)');
    expect(storage.uploadUrl).toHaveBeenCalledWith('j', entity.storageKey, 'application/pdf', 1000);
  });

  it('complete checks the stored object; the list shows ready documents with a signed download; another school\'s id is not found', async () => {
    flags({ acadStudentDocuments: 'on' });
    expect((await build(stored).svc.complete(SCHOOL, STUDENT, 'd1', ctx)).status).toBe('ready');
    const missing = build(stored);
    missing.storage.head.mockResolvedValue(null);
    expect(await code(missing.svc.complete(SCHOOL, STUDENT, 'd1', ctx))).toBe('DOCUMENT_NOT_UPLOADED');
    expect((await build(stored).svc.list(SCHOOL, STUDENT, ctx)).items).toEqual([]);
    const list = await build({ ...stored, status: 'ready' }).svc.list(SCHOOL, STUDENT, ctx);
    expect(list.items.map((d) => [d.documentId, d.downloadUrl])).toEqual([['d1', 'https://upload.example.test/get']]);
    expect(JSON.stringify(list)).not.toContain('storageKey');
    expect(await code(build({ ...stored, schoolId: 'other' }).svc.remove(SCHOOL, STUDENT, 'd1', ctx))).toBe('DOCUMENT_NOT_FOUND');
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
  });
});
