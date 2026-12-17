/** #1846 — the kinds of document each student has on file (missing-papers view). */
import { studentListIncludeSchema } from '@aibrains/shared-types';
import { StudentsService } from './students.service';
import { documentTypesByStudent, type DocumentPresenceRow } from './student-document-types';

const SCHOOL = 'school-1';
const doc = (studentId: string, documentType: string, extra: Partial<DocumentPresenceRow> = {}): DocumentPresenceRow =>
  ({ studentId, schoolId: SCHOOL, documentType, status: 'ready', isActive: true, ...extra }) as DocumentPresenceRow;

describe('documentTypesByStudent (#1846)', () => {
  const ids = new Set(['s1', 's2', 's3']);

  it('every student of the page gets a sorted list; documents on file only', () => {
    const rows = [
      doc('s1', 'transfer_certificate'), doc('s1', 'birth_certificate'), doc('s1', 'birth_certificate', { status: 'scanning' }),
      doc('s2', 'photo', { status: 'pending' }), doc('s2', 'birth_certificate', { status: 'quarantined' }), doc('s2', 'admission_form', { isActive: false }),
      doc('s2', 'photo', { schoolId: 'other' }), doc('outside', 'photo'),
    ];
    expect(Object.fromEntries(documentTypesByStudent(rows, SCHOOL, ids, 'Principal'))).toEqual({
      s1: ['birth_certificate', 'transfer_certificate'], s2: [], s3: [],
    });
  });

  it('reports only kinds the role may read, and nothing for an unknown role', () => {
    const rows = [doc('s1', 'counselor_note'), doc('s1', 'birth_certificate')];
    expect(documentTypesByStudent(rows, SCHOOL, ids, 'Teacher').get('s1')).not.toContain('counselor_note');
    expect(documentTypesByStudent(rows, SCHOOL, ids, undefined).get('s1')).toEqual([]);
  });

  it('documents is an accepted include', () => {
    expect(studentListIncludeSchema.safeParse('documents').success).toBe(true);
  });
});

describe('StudentsService document kinds read (#1846)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  function svc(rows: DocumentPresenceRow[]) {
    const query = jest.fn(async () => ({ items: rows, hasMore: false }));
    const s = Object.create(StudentsService.prototype) as any;
    s.dynamoDBClient = { query };
    return { s, query };
  }
  const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'User' } as any;

  it('one read per student on the page, kept to the school, with the role from the scope', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentDocuments: 'on' } });
    const { s, query } = svc([doc('s1', 'birth_certificate')]);
    const out = await s.loadDocumentTypes({}, SCHOOL, new Set(['s1']), { type: 'school', role: 'Principal' }, ctx);
    expect(out.get('s1')).toEqual(['birth_certificate']);
    expect(query).toHaveBeenCalledTimes(1);
    expect((query.mock.calls[0] as unknown[]).slice(1, 5)).toEqual(['t', 'STUDENT_DOCUMENT#s1#', 'schoolId = :school', { ':school': SCHOOL }]);
  });

  it('reads only the page students, never the whole tenant partition', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentDocuments: 'on' } });
    const query = jest.fn(async (_c: unknown, _t: string, prefix: string) => ({
      items: [doc(prefix.split('#')[1], 'birth_certificate')], hasMore: false,
    }));
    const s = Object.create(StudentsService.prototype) as any;
    s.dynamoDBClient = { query };
    const ids = Array.from({ length: 23 }, (_, i) => `s${i}`);
    const out = await s.loadDocumentTypes({}, SCHOOL, new Set(ids), { type: 'school', role: 'Principal' }, ctx);
    expect(query).toHaveBeenCalledTimes(23);
    expect(query.mock.calls.map((c) => c[2]).sort()).toEqual(ids.map((id) => `STUDENT_DOCUMENT#${id}#`).sort());
    expect(out.get('s22')).toEqual(['birth_certificate']);
  });

  it('documents off for the tenant: empty kinds and no read', async () => {
    const { s, query } = svc([doc('s1', 'birth_certificate')]);
    const out = await s.loadDocumentTypes({}, SCHOOL, new Set(['s1']), { type: 'school', role: 'Principal' }, ctx);
    expect(out.get('s1')).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });
});
