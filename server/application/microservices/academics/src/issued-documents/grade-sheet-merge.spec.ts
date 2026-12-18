/**
 * #1932 C1.5 — a classroom's issued grade-sheets as one PDF: the flag, who may
 * print, the section scope, the window, only live ready sheets of the exam's
 * card, one view audit row per sheet, and the size guard.
 */
import { PDFDocument } from 'pdf-lib';
import { classGradeSheetsQuerySchema } from '@aibrains/shared-types';
import { SCHOOL } from '../../../../test/access-harness';
import { GradeSheetMergeService } from './grade-sheet-merge.service';

let mergedSize: number | undefined;
jest.mock('@aibrains/pdf-renderer', () => {
  const actual = jest.requireActual('@aibrains/pdf-renderer');
  return { ...actual, mergePdfBuffers: async (...a: unknown[]) => (mergedSize === undefined ? actual.mergePdfBuffers(...a) : Buffer.alloc(mergedSize)) };
});
beforeEach(() => { mergedSize = undefined; });

const SECTION = 'dddddddd-0000-4000-8000-000000000001';
const EXAM = 'eeeeeeee-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
beforeEach(() => flags({ acadResultPapers: 'on' }));
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const query = (o: Record<string, unknown> = {}) => classGradeSheetsQuerySchema.parse({ schoolId: SCHOOL, examId: EXAM, ...o });
const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i + 1}`);

async function pdf(pages = 1): Promise<Uint8Array> {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage();
  return d.save();
}

function build(o: { role?: string; inSection?: boolean; students?: string[]; noCard?: string[]; rows?: Record<string, any[]>; stored?: Record<string, Uint8Array | null>; section?: any } = {}) {
  const students = o.students ?? ids(3);
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue('section' in o ? o.section : { isActive: true }),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => {
      const sid = prefix.replace('ISSUED_DOCUMENT#', '').replace('#', '');
      const rows = o.rows?.[sid] ?? [{ issuedDocumentId: `doc-${sid}`, serialNumber: `GS-${sid}`, isActive: true, documentType: 'grade_sheet', resultCardId: `card-${sid}`, status: 'ready', storageKey: `k/${sid}` }];
      return { items: rows, hasMore: false };
    }),
  };
  const scope: any = { resolveScope: jest.fn().mockResolvedValue({ role: o.role ?? 'Principal' }), isSectionInScope: jest.fn().mockReturnValue(o.inSection ?? true) };
  const cards: any = { members: jest.fn().mockResolvedValue(students.map((studentId) => ({ studentId }))) };
  const results: any = { cardIdForExam: jest.fn(async (_c: unknown, _s: string, sid: string) => ((o.noCard ?? []).includes(sid) ? undefined : `card-${sid}`)) };
  const storage: any = { read: jest.fn(async (_j: string, key: string) => { const sid = key.replace('k/', ''); return o.stored && sid in o.stored ? o.stored[sid] : pdf(); }) };
  const audit: any = { commit: jest.fn().mockResolvedValue(undefined) };
  return { svc: new GradeSheetMergeService(ddb, scope, cards, results, storage, audit), storage, audit };
}

describe('class grade-sheets query', () => {
  it('needs the exam; window defaults to the first ten and never exceeds ten', () => {
    expect(query()).toMatchObject({ offset: 0, limit: 10 });
    expect(classGradeSheetsQuerySchema.safeParse({ schoolId: SCHOOL }).success).toBe(false);
    expect(classGradeSheetsQuerySchema.safeParse({ schoolId: SCHOOL, examId: EXAM, limit: '11' }).success).toBe(false);
    expect(classGradeSheetsQuerySchema.safeParse({ schoolId: SCHOOL, examId: EXAM, offset: '-1' }).success).toBe(false);
  });
});

describe('GradeSheetMergeService', () => {
  it('is off until acadResultPapers is on', async () => {
    flags({});
    expect(await code(build().svc.render(SECTION, query(), ctx))).toBe('RESULT_PAPERS_DISABLED');
  });

  it.each(['Teacher', 'Accountant', 'Staff', 'Student', 'Parent'])('a %s cannot print a classroom\'s sheets', async (role) => {
    expect(await code(build({ role }).svc.render(SECTION, query(), ctx))).toBe('GRADE_SHEETS_FORBIDDEN');
  });

  it('refuses a missing or out-of-scope section', async () => {
    expect(await code(build({ section: undefined }).svc.render(SECTION, query(), ctx))).toBe('SECTION_NOT_FOUND');
    expect(await code(build({ inSection: false }).svc.render(SECTION, query(), ctx))).toBe('SECTION_OUT_OF_SCOPE');
  });

  it('merges the window into one PDF and writes one view audit row per sheet', async () => {
    const { svc, audit } = build({ students: ids(4) });
    const out = await svc.render(SECTION, query({ offset: 1, limit: 2 }), ctx);
    expect((await PDFDocument.load(out.buffer)).getPageCount()).toBe(2);
    expect(out.fileName).toBe('grade-sheets-2-3.pdf');
    const rows = audit.commit.mock.calls[0][3];
    expect(rows.map((r: any) => r.target.id)).toEqual(['doc-s2', 'doc-s3']);
    expect(rows.every((r: any) => r.action === 'ISSUED_DOCUMENT_VIEWED')).toBe(true);
  });

  it('leaves out students with no card, no live original of that card, or a sheet that is not ready or not readable', async () => {
    const live = (sid: string) => ({ issuedDocumentId: `doc-${sid}`, isActive: true, documentType: 'grade_sheet', resultCardId: `card-${sid}`, status: 'ready', storageKey: `k/${sid}` });
    const { svc, audit } = build({
      students: ids(6), noCard: ['s1'],
      rows: {
        s2: [{ ...live('s2'), revokedAt: '2026-12-01' }],
        s3: [{ ...live('s3'), duplicateOf: 'x' }],
        s4: [{ ...live('s4'), status: 'scanning' }],
        s5: [live('s5')],
        s6: [live('s6')],
      },
      stored: { s6: null },
    });
    const out = await svc.render(SECTION, query(), ctx);
    expect((await PDFDocument.load(out.buffer)).getPageCount()).toBe(1);
    expect(audit.commit.mock.calls[0][3].map((r: any) => r.target.id)).toEqual(['doc-s5']);
  });

  it('answers GRADE_SHEETS_NONE, and writes no audit row, when the window holds nothing to print', async () => {
    const { svc, audit } = build({ noCard: ids(3) });
    expect(await code(svc.render(SECTION, query(), ctx))).toBe('GRADE_SHEETS_NONE');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('checks the merged file, not the inputs: 4.4 MB goes, one byte more is refused before any audit row (base64 would pass Lambda\'s 6 MB)', async () => {
    mergedSize = 4_400_000;
    const ok = build();
    expect((await ok.svc.render(SECTION, query(), ctx)).buffer.length).toBe(4_400_000);
    expect(ok.audit.commit).toHaveBeenCalledTimes(1);
    mergedSize = 4_400_001;
    const over = build();
    expect(await code(over.svc.render(SECTION, query(), ctx))).toBe('GRADE_SHEETS_TOO_LARGE');
    expect(over.audit.commit).not.toHaveBeenCalled();
  });

  it('refuses before merging when the sheets read are far over the cap', async () => {
    const big = new Uint8Array(900 * 1024);
    const { svc, audit } = build({ students: ids(10), stored: Object.fromEntries(ids(10).map((s) => [s, big])) });
    expect(await code(svc.render(SECTION, query(), ctx))).toBe('GRADE_SHEETS_TOO_LARGE');
    expect(audit.commit).not.toHaveBeenCalled();
  });
});
