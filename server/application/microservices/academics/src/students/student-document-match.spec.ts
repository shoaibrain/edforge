/** #1846 D5 — the bulk scan inbox's matcher: names to students and paper types, filing nothing. */
import { matchStudentDocumentsSchema } from '@aibrains/shared-types';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { StudentDocumentMatchController } from './student-document-match.controller';
import { StudentDocumentMatchService, nameWords } from './student-document-match.service';

const ctx = { tenantId: 't', userId: 'office-1', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const id = (n: number) => `cccccccc-0000-4000-8000-${String(n).padStart(12, '0')}`;
const student = (n: number, studentNumber: string, extra: Record<string, unknown> = {}) =>
  ({ entityType: 'STUDENT', studentId: id(n), studentNumber, firstName: 'Asha', lastName: `S${n}`, isActive: true, ...extra });
const STUDENTS = [
  student(1, 'SEBS-2026-00001'),
  student(2, 'ADM1234', { emisStudentId: '1708400128000841' }),
  student(3, 'DUP-1'),
  student(4, 'DUP-1'),
  student(5, 'GONE-1', { mergedIntoStudentId: id(1) }),
];

function build(role = 'Principal', scopeType = 'school', pages: any[][] = [STUDENTS.slice(0, 3), STUDENTS.slice(3)]) {
  let call = 0;
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn(async () => {
      const items = pages[call] ?? [];
      call += 1;
      return { items, hasMore: call < pages.length, ...(call < pages.length && { lastEvaluatedKey: Buffer.from(JSON.stringify({ k: call })).toString('base64') }) };
    }),
  };
  const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: scopeType, schoolId: SCHOOL, role }) };
  return { svc: new StudentDocumentMatchService(ddb, scope), ddb };
}
const files = (...names: string[]) => ({ files: names.map((name) => ({ name })) });

describe('body', () => {
  it('1 to 200 safe file names', () => {
    expect(matchStudentDocumentsSchema.safeParse(files('a.pdf')).success).toBe(true);
    expect(matchStudentDocumentsSchema.safeParse(files()).success).toBe(false);
    expect(matchStudentDocumentsSchema.safeParse(files(...Array.from({ length: 201 }, (_, i) => `${i}.pdf`))).success).toBe(false);
    expect(matchStudentDocumentsSchema.safeParse(files('../x.pdf')).success).toBe(false);
    expect(matchStudentDocumentsSchema.safeParse({ ...files('a.pdf'), schoolId: SCHOOL }).success).toBe(false);
  });
});

describe('nameWords', () => {
  const types = new Set(['TC', 'PHOTO']);
  it('splits on separators but not hyphens; a type word at either end of a hyphenated word frees the rest', () => {
    expect(nameWords('SEBS-2026-00001_tc.pdf', types)).toEqual(['SEBS-2026-00001', 'TC']);
    expect(nameWords('tc-SEBS-2026-00001.pdf', types)).toEqual(['TC-SEBS-2026-00001', 'TC', 'SEBS-2026-00001']);
    expect(nameWords('SEBS-2026-00001-photo.JPG', types)).toEqual(['SEBS-2026-00001-PHOTO', 'PHOTO', 'SEBS-2026-00001']);
    expect(nameWords('ADM1234 (TC).pdf', types)).toEqual(['ADM1234', 'TC']);
  });
});

describe('StudentDocumentMatchService', () => {
  it('needs the flag, the whole school, and a role that may add student papers', async () => {
    flags({});
    expect(await code(build().svc.match(SCHOOL, files('x.pdf'), ctx))).toBe('STUDENT_DOCUMENTS_DISABLED');
    flags({ acadStudentDocuments: 'on' });
    expect(await code(build('Teacher', 'section').svc.match(SCHOOL, files('x.pdf'), ctx))).toBe('SCHOOL_SCOPE_REQUIRED');
    expect(await code(build('Accountant').svc.match(SCHOOL, files('x.pdf'), ctx))).toBe('DOCUMENT_TYPE_NOT_ALLOWED');
    expect(await code(build('Principal').svc.match(SCHOOL, files('x.pdf'), ctx))).toBe('ok');
  });

  it('reads every page of the school\'s students once, and proposes without filing', async () => {
    flags({ acadStudentDocuments: 'on' });
    const { svc, ddb } = build();
    const out = await svc.match(SCHOOL, files(
      'SEBS-2026-00001_TC.pdf',
      'adm1234_birth.pdf',
      '1708400128000841_photo.jpg',
      'ADM1234.pdf',
      'ADM1234_TC_PHOTO.pdf',
      'DUP-1_TC.pdf',
      'GONE-1_TC.pdf',
      'random scan 3.pdf',
    ), ctx);
    expect(ddb.queryGSI).toHaveBeenCalledTimes(2);
    expect(ddb.queryGSI.mock.calls[0].slice(1, 6)).toEqual(['GSI1', expect.stringContaining(SCHOOL), 'STUDENT#', 'begins_with', 'entityType = :student']);
    expect(out.items.map((i) => [i.status, i.student?.studentId, i.documentType, i.matchedBy])).toEqual([
      ['matched', id(1), 'transfer_certificate', 'studentNumber'],
      ['matched', id(2), 'birth_certificate', 'studentNumber'],
      ['matched', id(2), 'photo', 'emisStudentId'],
      ['no_type', id(2), undefined, 'studentNumber'],
      ['no_type', id(2), undefined, 'studentNumber'],
      ['ambiguous_student', undefined, 'transfer_certificate', undefined],
      ['no_student', undefined, 'transfer_certificate', undefined],
      ['no_student', undefined, undefined, undefined],
    ]);
    expect(out.items[4].typeCandidates).toEqual(['transfer_certificate', 'photo']);
    expect(out.items[5].candidates!.map((c) => c.studentId)).toEqual([id(3), id(4)]);
    expect(out.items[0].student).toEqual({ studentId: id(1), studentNumber: 'SEBS-2026-00001', name: 'Asha S1' });
    expect(out).toMatchObject({ matched: 3, needsReview: 5 });
  });

  it('two files for the same student and type both go back for review', async () => {
    flags({ acadStudentDocuments: 'on' });
    const out = await build().svc.match(SCHOOL, files('ADM1234_TC.pdf', 'tc-ADM1234.pdf', 'ADM1234_photo.jpg'), ctx);
    expect(out.items.map((i) => i.status)).toEqual(['duplicate_in_batch', 'duplicate_in_batch', 'matched']);
    expect(out).toMatchObject({ matched: 1, needsReview: 2 });
  });

  it('a type the caller may not add is not proposed, but still makes the name ambiguous: a vice principal gets no medical match', async () => {
    flags({ acadStudentDocuments: 'on' });
    const out = await build('VicePrincipal').svc.match(SCHOOL, files('ADM1234_medical.pdf', 'ADM1234_TC.pdf', 'ADM1234_medical_TC.pdf'), ctx);
    expect(out.items.map((i) => [i.status, i.documentType, i.typeCandidates])).toEqual([
      ['no_type', undefined, undefined],
      ['matched', 'transfer_certificate', undefined],
      ['no_type', undefined, ['transfer_certificate']],
    ]);
  });
});

describe('matcher role table', () => {
  it('needs students:edit, like adding a paper', async () => {
    const out = await roleTable(createAccessHarness({ service: 'academics' }), { controller: StudentDocumentMatchController, handler: StudentDocumentMatchController.prototype.match, query: { schoolId: SCHOOL }, body: {} }, async () => undefined);
    expect(Object.keys(out).filter((p) => out[p] === 'allow').sort()).toEqual(['Principal', 'TenantAdmin', 'VicePrincipal']);
  });
});
