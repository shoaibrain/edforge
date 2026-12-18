/**
 * #1932 C1.5 — a classroom's grade-sheets, a batch at a time: the flag, who may
 * print, the section scope, the cap per call, already-printed cards counted not
 * reissued, and a failing student not stopping the rest.
 */
import { bulkGradeSheetsSchema } from '@aibrains/shared-types';
import { SCHOOL } from '../../../../test/access-harness';
import { GradeSheetBatchService } from './grade-sheet-batch.service';

const SECTION = 'dddddddd-0000-4000-8000-000000000001';
const EXAM = 'eeeeeeee-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
beforeEach(() => flags({ acadResultPapers: 'on' }));
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i + 1}`);

function build(o: { role?: string; inSection?: boolean; students?: string[]; noCard?: string[]; printed?: string[]; failing?: string[]; section?: any } = {}) {
  const students = o.students ?? ids(3);
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue('section' in o ? o.section : { isActive: true }),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => {
      const sid = prefix.replace('ISSUED_DOCUMENT#', '').replace('#', '');
      return { items: (o.printed ?? []).includes(sid) ? [{ isActive: true, documentType: 'grade_sheet', resultCardId: `card-${sid}` }] : [], hasMore: false };
    }),
  };
  const scope: any = { resolveScope: jest.fn().mockResolvedValue({ role: o.role ?? 'Principal' }), isSectionInScope: jest.fn().mockReturnValue(o.inSection ?? true) };
  const cards: any = { members: jest.fn().mockResolvedValue(students.map((studentId) => ({ studentId }))) };
  const results: any = { cardIdForExam: jest.fn(async (_c: unknown, _s: string, sid: string) => ((o.noCard ?? []).includes(sid) ? undefined : `card-${sid}`)) };
  const documents: any = {
    issue: jest.fn(async (_s: string, sid: string) => {
      if ((o.failing ?? []).includes(sid)) throw Object.assign(new Error('x'), { response: { code: 'SERIAL_BUSY' } });
      return { issuedDocumentId: `doc-${sid}`, serialNumber: `GS-${sid}` };
    }),
  };
  return { svc: new GradeSheetBatchService(ddb, scope, cards, results, documents), documents, results };
}
const body = (limit = 20) => ({ examId: EXAM, limit });

describe('bulk grade-sheets body', () => {
  it('needs the exam; limit defaults to 20 and never exceeds it; no other keys', () => {
    expect(bulkGradeSheetsSchema.parse({ examId: EXAM }).limit).toBe(20);
    expect(bulkGradeSheetsSchema.safeParse({ examId: EXAM, limit: 21 }).success).toBe(false);
    expect(bulkGradeSheetsSchema.safeParse({ limit: 5 }).success).toBe(false);
    expect(bulkGradeSheetsSchema.safeParse({ examId: EXAM, students: ['s1'] }).success).toBe(false);
  });
});

describe('GradeSheetBatchService', () => {
  it('is off until acadResultPapers is on', async () => {
    flags({});
    expect(await code(build().svc.run(SECTION, SCHOOL, body(), ctx))).toBe('RESULT_PAPERS_DISABLED');
  });

  it.each(['Teacher', 'Accountant', 'Staff', 'Student', 'Parent'])('a %s cannot print a classroom\'s sheets', async (role) => {
    const { svc, documents } = build({ role });
    expect(await code(svc.run(SECTION, SCHOOL, body(), ctx))).toBe('GRADE_SHEETS_FORBIDDEN');
    expect(documents.issue).not.toHaveBeenCalled();
  });

  it('refuses a missing section and a section outside the caller\'s scope', async () => {
    expect(await code(build({ section: null }).svc.run(SECTION, SCHOOL, body(), ctx))).toBe('SECTION_NOT_FOUND');
    expect(await code(build({ inSection: false }).svc.run(SECTION, SCHOOL, body(), ctx))).toBe('SECTION_OUT_OF_SCOPE');
  });

  it('issues a sheet per member with a published card; the rest are skipped by name', async () => {
    const { svc, documents } = build({ noCard: ['s2'] });
    const out = await svc.run(SECTION, SCHOOL, body(), ctx);
    expect(out.issued.map((i) => i.studentId)).toEqual(['s1', 's3']);
    expect(out.skipped).toEqual([{ studentId: 's2', code: 'RESULT_CARD_NOT_PUBLISHED' }]);
    expect(out).toMatchObject({ alreadyIssued: 0, remaining: 0 });
    expect(documents.issue).toHaveBeenCalledWith(SCHOOL, 's1', { documentType: 'grade_sheet', resultCardId: 'card-s1' }, ctx);
  });

  it('stops at the limit and reports what remains; a repeat call continues, counting printed ones', async () => {
    const first = await build({ students: ids(5) }).svc.run(SECTION, SCHOOL, body(2), ctx);
    expect(first.issued.map((i) => i.studentId)).toEqual(['s1', 's2']);
    expect(first.remaining).toBe(3);
    const second = await build({ students: ids(5), printed: ['s1', 's2'] }).svc.run(SECTION, SCHOOL, body(2), ctx);
    expect(second).toMatchObject({ alreadyIssued: 2, remaining: 1 });
    expect(second.issued.map((i) => i.studentId)).toEqual(['s3', 's4']);
  });

  it('a revoked, duplicate or other-card sheet does not count as printed', async () => {
    const { svc, documents } = build({ students: ['s1'] });
    (svc as any).dynamoDb.query.mockResolvedValue({ items: [
      { isActive: true, documentType: 'grade_sheet', resultCardId: 'card-s1', revokedAt: '2026-12-01' },
      { isActive: true, documentType: 'grade_sheet', resultCardId: 'card-s1', duplicateOf: 'x' },
      { isActive: true, documentType: 'grade_sheet', resultCardId: 'card-other' },
      { isActive: true, documentType: 'transcript', resultCardId: 'card-s1' },
    ], hasMore: false });
    await svc.run(SECTION, SCHOOL, body(), ctx);
    expect(documents.issue).toHaveBeenCalledTimes(1);
  });

  it('one student failing to issue is reported and does not stop the class', async () => {
    const out = await build({ failing: ['s2'] }).svc.run(SECTION, SCHOOL, body(), ctx);
    expect(out.issued.map((i) => i.studentId)).toEqual(['s1', 's3']);
    expect(out.skipped).toEqual([{ studentId: 's2', code: 'SERIAL_BUSY' }]);
  });
});
