/**
 * #1848 D8: a guardian reads their own child's documents, read-only. Uses the
 * real DataScopeService over a mocked table, so the guardian link and the
 * student row decide scope exactly as in production. That a Parent has no
 * write route is pinned by the role table in student-documents.spec.ts.
 */
import { DataScopeService } from '../common/services/data-scope.service';
import { StudentDocumentsService } from './student-documents.service';
import { SCHOOL } from '../../../../test/access-harness';

const OTHER_SCHOOL = 'bbbbbbbb-0000-4000-8000-000000000099';
const PARENT = 'parent-1';
const CHILD = 'cccccccc-0000-4000-8000-000000000001';
const SIBLING = 'cccccccc-0000-4000-8000-000000000002';
const OTHER_FAMILY = 'cccccccc-0000-4000-8000-000000000003';
const OTHER_SCHOOL_CHILD = 'cccccccc-0000-4000-8000-000000000004';
const REVOKED = 'cccccccc-0000-4000-8000-000000000005';
const ctx = { tenantId: 't', userId: PARENT, jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.status);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const student = (studentId: string, schoolId: string, guardianUserIds: string[]) => ({ studentId, primarySchoolId: schoolId, guardians: guardianUserIds.map((userId) => ({ userId })) });
const doc = (studentId: string, documentType: string, n: number, schoolId = SCHOOL) => ({
  documentId: `${studentId.slice(-1)}-${n}`, studentId, schoolId, documentType, fileName: `${documentType}.pdf`, fileType: 'application/pdf', fileSize: 10,
  status: 'ready', storageKey: `tenants/t/documents/${schoolId}/student/${studentId}/${n}/v1/original`, isActive: true, version: 1, entityKey: 'x', createdAt: `2026-12-0${n}T00:00:00.000Z`, createdBy: 'office-1',
});

function build() {
  const students: Record<string, unknown> = {
    [`STUDENT#${CHILD}`]: student(CHILD, SCHOOL, [PARENT]),
    [`STUDENT#${SIBLING}`]: student(SIBLING, SCHOOL, [PARENT]),
    [`STUDENT#${OTHER_FAMILY}`]: student(OTHER_FAMILY, SCHOOL, ['parent-2']),
    [`STUDENT#${OTHER_SCHOOL_CHILD}`]: student(OTHER_SCHOOL_CHILD, OTHER_SCHOOL, [PARENT]),
    // The link row is still there, but the student no longer names this guardian.
    [`STUDENT#${REVOKED}`]: student(REVOKED, SCHOOL, ['parent-2']),
  };
  const links = [CHILD, SIBLING, OTHER_SCHOOL_CHILD, REVOKED].map((studentId) => ({ studentId }));
  const docs: Record<string, unknown[]> = {
    [CHILD]: [doc(CHILD, 'birth_certificate', 1), doc(CHILD, 'guardian_id', 2), doc(CHILD, 'counselor_note', 3), doc(CHILD, 'photo', 4), doc(CHILD, 'birth_certificate', 5, OTHER_SCHOOL)],
    [SIBLING]: [doc(SIBLING, 'transfer_certificate', 1)],
  };
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => students[key] ?? null),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => {
      if (prefix === `GUARDIAN_LINK#${PARENT}#`) return { items: links, hasMore: false };
      const m = /^STUDENT_DOCUMENT#(.+)#$/.exec(prefix);
      return { items: (m && docs[m[1]]) || [], hasMore: false };
    }),
    queryGSI: jest.fn().mockResolvedValue({ items: [] }),
  };
  const identity: any = { getUserRole: jest.fn().mockResolvedValue({ role: 'Parent' }) };
  const storage: any = { downloadUrl: jest.fn(async (_j: string, key: string) => `https://get.example.test/${key.split('/')[6]}`) };
  const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
  const svc = new StudentDocumentsService(ddb, new DataScopeService(identity, ddb), storage, audit);
  return { svc, storage, audit };
}

describe('guardian document reads (#1848)', () => {
  it('are on unless acadGuardianDocuments is off, so deploying removes no read', async () => {
    flags({});
    expect((await build().svc.list(SCHOOL, CHILD, ctx)).items.length).toBe(2);
  });

  it('the kill switch (globally, or for the tenant) refuses before any document read, URL or audit row', async () => {
    for (const f of [{ acadGuardianDocuments: 'off' }, { acadGuardianDocuments: 'false' }, { acadGuardianDocuments: 'on', 'acadGuardianDocuments@tenant:t': 'off' }]) {
      flags(f);
      const { svc, storage, audit } = build();
      expect(await code(svc.list(SCHOOL, CHILD, ctx))).toBe('GUARDIAN_DOCUMENTS_DISABLED');
      expect(storage.downloadUrl).not.toHaveBeenCalled();
      expect(audit.commit).not.toHaveBeenCalled();
    }
  });

  it('own child: only the types a guardian may read, at this school, each with a signed read and its own audit row', async () => {
    flags({});
    const { svc, audit } = build();
    const res = await svc.list(SCHOOL, CHILD, ctx);
    expect(res.items.map((d) => d.documentType)).toEqual(['photo', 'birth_certificate']);
    expect(res.items.every((d) => typeof d.downloadUrl === 'string')).toBe(true);
    const rows = audit.commit.mock.calls.flatMap((c: any[]) => c[3]);
    expect(rows.map((r: any) => [r.action, r.target.id])).toEqual([['student_document.viewed', '1-4'], ['student_document.viewed', '1-1']]);
    expect(JSON.stringify(rows)).not.toContain('https://');
  });

  it('a sibling the same guardian is linked to is readable on its own request', async () => {
    flags({});
    const res = await build().svc.list(SCHOOL, SIBLING, ctx);
    expect(res.items.map((d) => d.documentType)).toEqual(['transfer_certificate']);
  });

  it('another family, a child at another school and a revoked link are all out of scope, with no URL and no audit row', async () => {
    flags({});
    for (const id of [OTHER_FAMILY, OTHER_SCHOOL_CHILD, REVOKED]) {
      const { svc, storage, audit } = build();
      expect(await code(svc.list(SCHOOL, id, ctx))).toBe('STUDENT_NOT_IN_SCOPE');
      expect(storage.downloadUrl).not.toHaveBeenCalled();
      expect(audit.commit).not.toHaveBeenCalled();
    }
  });

  it('staff reads ignore the guardian switch', async () => {
    flags({ acadGuardianDocuments: 'off' });
    const { svc } = build();
    const principal = { ...ctx, userId: 'p-1' };
    (svc as any).dataScope.identityClient.getUserRole.mockResolvedValue({ role: 'Principal' });
    expect((await svc.list(SCHOOL, CHILD, principal)).items.length).toBe(4);
  });
});
