/**
 * #1777 — a student's photo at /academics/students/:studentId/photo: the
 * newest ready `photo` document, the catalog's read rule, the 96px copy
 * without an audit row, and a signed read with one audit row otherwise.
 */
import { studentPhotoQuerySchema } from '@aibrains/shared-types';
import { thumbnailKey } from '@app/common-utils';
import { SCHOOL } from '../../../../test/access-harness';
import { StudentDocumentPhotoService } from './student-document-photo.service';
import { sendPhoto } from './student-document-photo.controller';

const STUDENT = 'cccccccc-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'u-1', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
beforeEach(() => flags({ acadStudentDocuments: 'on' }));
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const doc = (over: Record<string, unknown> = {}) => ({
  documentId: 'd-new', studentId: STUDENT, schoolId: SCHOOL, documentType: 'photo', status: 'ready', isActive: true,
  fileName: 'face.jpg', createdAt: '2026-12-10T00:00:00Z', storageKey: `tenants/t/documents/${SCHOOL}/student/${STUDENT}/d-new/v1/original`, ...over,
});

function build(rows: any[], { role = 'Principal', scopeType = 'school', inScope = true, thumb = Buffer.from([1, 2, 3]) as Buffer | null, student = { studentId: STUDENT, guardians: [{ userId: 'u-1' }] } as any } = {}) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(student),
    query: jest.fn().mockResolvedValue({ items: rows, hasMore: false }),
  };
  const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: scopeType, schoolId: SCHOOL, role }), checkStudentInScope: jest.fn().mockResolvedValue(inScope) };
  const storage: any = { readSmall: jest.fn().mockResolvedValue(thumb), downloadUrl: jest.fn().mockResolvedValue('https://docs.example.test/signed') };
  const audit: any = { commit: jest.fn().mockResolvedValue(undefined) };
  return { service: new StudentDocumentPhotoService(ddb, scope, storage, audit), ddb, scope, storage, audit };
}

describe('student photo query', () => {
  it('needs the school; size is 96 or nothing; no other keys', () => {
    expect(studentPhotoQuerySchema.safeParse({ schoolId: SCHOOL, size: '96', v: 'd-new' }).success).toBe(true);
    expect(studentPhotoQuerySchema.safeParse({ size: '96' }).success).toBe(false);
    expect(studentPhotoQuerySchema.safeParse({ schoolId: SCHOOL, size: '512' }).success).toBe(false);
    expect(studentPhotoQuerySchema.safeParse({ schoolId: SCHOOL, key: 'tenants/x' }).success).toBe(false);
  });
});

describe('StudentDocumentPhotoService (#1777)', () => {
  it('size=96 streams the newest ready photo\'s copy and writes no audit row', async () => {
    const { service, storage, audit } = build([
      doc({ documentId: 'd-old', createdAt: '2026-01-01T00:00:00Z', storageKey: 'tenants/t/documents/s/student/x/d-old/v1/original' }),
      doc(),
      doc({ documentId: 'd-scanning', status: 'scanning', createdAt: '2026-12-15T00:00:00Z' }),
      doc({ documentId: 'd-removed', isActive: false, createdAt: '2026-12-16T00:00:00Z' }),
      doc({ documentId: 'd-bc', documentType: 'birth_certificate', createdAt: '2026-12-17T00:00:00Z' }),
      doc({ documentId: 'd-other-school', schoolId: 'other', createdAt: '2026-12-17T00:00:00Z' }),
    ]);
    const out = await service.read(SCHOOL, STUDENT, '96', ctx);
    expect(out).toEqual({ kind: 'bytes', bytes: Buffer.from([1, 2, 3]), contentType: 'image/jpeg', version: 'd-new' });
    expect(storage.readSmall).toHaveBeenCalledWith('j', thumbnailKey(doc().storageKey), 256 * 1024);
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('no copy yet, or the full photo: one audit row, then a two-minute signed inline read', async () => {
    for (const size of ['96', undefined] as const) {
      const { service, storage, audit } = build([doc()], { thumb: null });
      const out = await service.read(SCHOOL, STUDENT, size, ctx);
      expect(out).toEqual({ kind: 'redirect', url: 'https://docs.example.test/signed', version: 'd-new' });
      expect(audit.commit.mock.calls[0][3]).toEqual([expect.objectContaining({ action: 'student_document.viewed', target: { type: 'student_document', id: 'd-new' } })]);
      expect(JSON.stringify(audit.commit.mock.calls[0])).not.toContain('signed');
      expect(storage.downloadUrl).toHaveBeenCalledWith('j', doc().storageKey, 'face.jpg', true);
      expect(audit.commit.mock.invocationCallOrder[0]).toBeLessThan(storage.downloadUrl.mock.invocationCallOrder[0]);
    }
  });

  it('the catalog decides: admins, the class teacher, the student and the guardian see it; others do not', async () => {
    const ok = [['Principal', 'school'], ['VicePrincipal', 'school'], ['TenantAdmin', 'school'], ['Teacher', 'section'], ['Student', 'self'], ['Parent', 'own_children']];
    for (const [role, scopeType] of ok) expect(await code(build([doc()], { role, scopeType }).service.read(SCHOOL, STUDENT, '96', ctx))).toBe('ok');
    const refused = [['Teacher', 'school'], ['Accountant', 'school'], ['Nurse', 'school'], ['Staff', 'school'], ['Janitor', 'school'], [null, 'school']];
    for (const [role, scopeType] of refused) {
      const b = build([doc()], { role: role as string, scopeType });
      expect([role, await code(b.service.read(SCHOOL, STUDENT, '96', ctx))]).toEqual([role, 'DOCUMENT_TYPE_NOT_ALLOWED']);
      expect(b.ddb.query).not.toHaveBeenCalled();
    }
  });

  it('a student outside the caller\'s scope (another family, another class, another school) is refused before any read', async () => {
    const b = build([doc()], { role: 'Parent', scopeType: 'own_children', inScope: false });
    expect(await code(b.service.read(SCHOOL, STUDENT, '96', ctx))).toBe('STUDENT_NOT_IN_SCOPE');
    expect(b.ddb.query).not.toHaveBeenCalled();
    expect(b.storage.readSmall).not.toHaveBeenCalled();
  });

  it('a contactRestricted or record-blocked guardian (or unreadable student) is refused before reading photo documents (#2842)', async () => {
    for (const student of [
      { studentId: STUDENT, guardians: [{ userId: 'u-1', contactRestricted: true }] },
      { studentId: STUDENT, guardians: [{ userId: 'u-1' }], recordAccessBlocks: [{ userId: 'u-1' }] },
      null,
    ]) {
      const b = build([doc()], { role: 'Parent', scopeType: 'own_children', student });
      expect(await code(b.service.read(SCHOOL, STUDENT, '96', ctx))).toBe('STUDENT_NOT_IN_SCOPE');
      expect(b.ddb.query).not.toHaveBeenCalled();
      expect(b.storage.readSmall).not.toHaveBeenCalled();
      expect(b.audit.commit).not.toHaveBeenCalled();
    }
  });

  it('no ready photo is 404; documents off is 409', async () => {
    expect(await code(build([doc({ status: 'quarantined' })]).service.read(SCHOOL, STUDENT, '96', ctx))).toBe('PHOTO_NOT_FOUND');
    flags({});
    const b = build([doc()]);
    expect(await code(b.service.read(SCHOOL, STUDENT, '96', ctx))).toBe('STUDENT_DOCUMENTS_DISABLED');
    expect(b.scope.resolveScope).not.toHaveBeenCalled();
  });
});

describe('sendPhoto', () => {
  function res() {
    const r: any = { headers: {} as Record<string, string> };
    r.set = jest.fn((h: Record<string, string>) => { Object.assign(r.headers, h); return r; });
    r.status = jest.fn((s: number) => { r.statusCode = s; return r; });
    r.type = jest.fn(() => r);
    r.send = jest.fn(() => r);
    r.end = jest.fn(() => r);
    r.redirect = jest.fn();
    return r;
  }
  const bytes = { kind: 'bytes' as const, bytes: Buffer.from([1]), contentType: 'image/jpeg' as const, version: 'd1' };

  it('private and cacheable for good only at the current version; 304 on a matching ETag', () => {
    const a = res();
    sendPhoto({ headers: {} }, a, bytes, 'd1');
    expect(a.headers).toMatchObject({ 'Cache-Control': 'private, max-age=31536000, immutable', ETag: '"d1-w96"', 'X-Content-Type-Options': 'nosniff' });
    const b = res();
    sendPhoto({ headers: {} }, b, bytes, 'old');
    expect(b.headers['Cache-Control']).toBe('private, no-cache');
    const c = res();
    sendPhoto({ headers: { 'if-none-match': 'W/"d1-w96"' } }, c, bytes);
    expect(c.statusCode).toBe(304);
    expect(c.send).not.toHaveBeenCalled();
  });

  it('a redirect to a signed read is never cached', () => {
    const r = res();
    sendPhoto({ headers: {} }, r, { kind: 'redirect', url: 'https://x.test/s', version: 'd1' });
    expect(r.headers['Cache-Control']).toBe('no-store');
    expect(r.redirect).toHaveBeenCalledWith(302, 'https://x.test/s');
  });

  it('a Parent is refused with the guardian kill switch off, in either form; staff are not', async () => {
    for (const off of [{ acadGuardianDocuments: 'off' }, { 'acadGuardianDocuments@tenant:t': 'false' }]) {
      flags({ acadStudentDocuments: 'on', ...off });
      const parent = build([doc()], { role: 'Parent', scopeType: 'own_children' });
      expect(await code(parent.service.read(SCHOOL, STUDENT, '96', ctx))).toBe('GUARDIAN_DOCUMENTS_DISABLED');
      expect(parent.audit.commit).not.toHaveBeenCalled();
      expect(await code(build([doc()]).service.read(SCHOOL, STUDENT, '96', ctx))).toBe('ok');
    }
    flags({ acadStudentDocuments: 'on' });
    expect(await code(build([doc()], { role: 'Parent', scopeType: 'own_children' }).service.read(SCHOOL, STUDENT, '96', ctx))).toBe('ok');
  });
});
