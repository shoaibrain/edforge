/**
 * #1858 B6 — student ID cards for a classroom: who may print, which students,
 * the photo choice, the audit row before any photo read, and the PDF.
 */
import { renderIdCardPdf } from '@aibrains/pdf-renderer';
import 'reflect-metadata';
import { idCardsQuerySchema } from '@aibrains/shared-types';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { IdCardsService, ID_CARD_PHOTO_MAX_BYTES, latestPhoto, studentName } from './id-cards.service';
import { IdCardsController } from './id-cards.controller';
import { IssuedDocumentsService } from './issued-documents.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const SECTION = 'bbbbbbbb-0000-4000-8000-000000000001';
const S1 = 'cccccccc-0000-4000-8000-000000000001';
const S2 = 'cccccccc-0000-4000-8000-000000000002';
const ctx = { tenantId: 't', userId: 'u-1', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
jest.mock('@aibrains/pdf-renderer', () => {
  const actual = jest.requireActual('@aibrains/pdf-renderer');
  return { ...actual, renderIdCardPdf: jest.fn(actual.renderIdCardPdf) };
});

// 1x1 grayscale PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

const NO_CHECKS: any = { issue: jest.fn(async () => new Map()) };

describe('query', () => {
  it('parses students and defaults to the sheet layout; at most 100 students', () => {
    expect(idCardsQuerySchema.parse({ schoolId: SCHOOL, students: `${S1}, ${S2}` })).toMatchObject({ students: [S1, S2], layout: 'sheet' });
    expect(idCardsQuerySchema.safeParse({ schoolId: SCHOOL, layout: 'poster' }).success).toBe(false);
    expect(idCardsQuerySchema.safeParse({ schoolId: SCHOOL, students: Array.from({ length: 101 }, () => S1).join(',') }).success).toBe(false);
  });

  it('the route asks for students:view', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, IdCardsController.prototype.getIdCards)).toEqual({ resource: 'students', action: 'view' });
  });
});

describe('helpers', () => {
  it('latestPhoto takes the newest live photo at the school within the size limit', () => {
    const base = { documentType: 'photo', schoolId: SCHOOL, status: 'ready', isActive: true, storageKey: 'k1', fileSize: 1000, createdAt: '2026-01-01' };
    expect(latestPhoto([base, { ...base, storageKey: 'k2', createdAt: '2026-06-01' }], SCHOOL)?.storageKey).toBe('k2');
    expect(latestPhoto([{ ...base, isActive: false }], SCHOOL)).toBeUndefined();
    expect(latestPhoto([{ ...base, status: 'quarantined' }], SCHOOL)).toBeUndefined();
    expect(latestPhoto([{ ...base, schoolId: 'other' }], SCHOOL)).toBeUndefined();
    expect(latestPhoto([{ ...base, fileSize: ID_CARD_PHOTO_MAX_BYTES + 1 }], SCHOOL)).toBeUndefined();
    expect(latestPhoto([{ ...base, documentType: 'birth_certificate' }], SCHOOL)).toBeUndefined();
  });

  it('studentName joins the parts that are set', () => {
    expect(studentName({ firstName: 'Asha', middleName: ' ', lastName: 'Rai' })).toBe('Asha Rai');
  });
});

describe('IdCardsService', () => {
  function build(opts: { role?: string; inScope?: boolean; members?: any[]; photoRows?: Record<string, any[]>; section?: any ; checks?: any } = {}) {
    const members = opts.members ?? [
      { studentId: S2, studentName: 'B', rollNumber: '10' },
      { studentId: S1, studentName: 'A', rollNumber: '2' },
    ];
    const ddb: any = {
      getSystemClient: () => ({}),
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(opts.section === undefined ? { sectionId: SECTION, courseName: 'Class 5', sectionNumber: 'A', academicYearId: 'y1' } : opts.section),
      queryGSI: jest.fn().mockResolvedValue({ items: members, hasMore: false }),
      batchGetItems: jest.fn().mockResolvedValue([
        { studentId: S1, firstName: 'Asha', lastName: 'Rai', studentNumber: 'S-1', guardians: [{ firstName: 'Ram', lastName: 'Rai', phone: '9800', isPrimary: true }] },
        { studentId: S2, firstName: 'Bina', lastName: 'Gurung', studentNumber: 'S-2', guardians: [] },
      ]),
      query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: opts.photoRows?.[prefix] ?? [], hasMore: false })),
    };
    const scope: any = {
      resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: opts.role ?? 'Principal' }),
      isSectionInScope: jest.fn().mockReturnValue(opts.inScope ?? true),
    };
    const storage: any = { read: jest.fn().mockResolvedValue(new Uint8Array(PNG)) };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    const identity: any = {
      getBranding: jest.fn().mockResolvedValue({ branding: { formalName: 'Sample School' }, urls: {} }),
      getCurrentTemplate: jest.fn().mockRejectedValue(new Error('none')),
      getSchool: jest.fn().mockResolvedValue({ name: 'Sample School' }),
      getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
      getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'y1', endDate: '2027-04-13' }]),
    };
    const issued = new IssuedDocumentsService(ddb, scope, storage, audit, identity, { docVerifyOn: async () => false, setStatus: async () => undefined } as any, {} as any, {} as never);
    return { svc: new IdCardsService(ddb, scope, storage, audit, identity, issued, opts.checks ?? NO_CHECKS), ddb, scope, storage, audit, identity };
  }
  const q = (over: Record<string, unknown> = {}) => idCardsQuerySchema.parse({ schoolId: SCHOOL, ...over });

  it('is refused while acadIdCards is off, for roles outside the school administration, and outside the caller scope', async () => {
    expect(await code(build().svc.render(SECTION, q(), ctx))).toBe('ID_CARDS_DISABLED');
    flags({ acadIdCards: 'enforce' });
    expect(await code(build({ role: 'Teacher' }).svc.render(SECTION, q(), ctx))).toBe('ID_CARDS_FORBIDDEN');
    expect(await code(build({ inScope: false }).svc.render(SECTION, q(), ctx))).toBe('SECTION_OUT_OF_SCOPE');
    expect(await code(build({ section: null }).svc.render(SECTION, q(), ctx))).toBe('SECTION_NOT_FOUND');
  });

  it('prints the classroom in roll order, writes the audit row before reading photos, and reads only the newest photo', async () => {
    flags({ acadIdCards: 'enforce' });
    const photoRow = { documentType: 'photo', schoolId: SCHOOL, status: 'ready', isActive: true, storageKey: 'photo-s1', fileSize: 100, createdAt: '2026-01-01' };
    const { svc, audit, storage } = build({ photoRows: { [`STUDENT_DOCUMENT#${S1}#`]: [photoRow] } });
    const order: string[] = [];
    audit.commit.mockImplementation(async () => { order.push('audit'); return 'committed'; });
    storage.read.mockImplementation(async () => { order.push('read'); return new Uint8Array(PNG); });
    const out = await svc.render(SECTION, q(), ctx);
    expect(out.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(out.fileName).toBe('Class-5-A_id-cards.pdf');
    expect(order).toEqual(['audit', 'read']);
    expect(storage.read).toHaveBeenCalledWith('j', 'photo-s1', ID_CARD_PHOTO_MAX_BYTES);
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items).toEqual([]);
    expect(events[0]).toMatchObject({ schoolId: SCHOOL, action: 'STUDENT_ID_CARDS_PRINTED', target: { type: 'section', id: SECTION }, after: { studentIds: [S1, S2], layout: 'sheet' } });
  }, 30_000);

  it('prints only the chosen students, and refuses one who is not in the classroom', async () => {
    flags({ acadIdCards: 'enforce' });
    const { svc, audit } = build();
    await svc.render(SECTION, q({ students: S2, layout: 'single' }), ctx);
    expect(audit.commit.mock.calls[0][3][0].after).toEqual({ studentIds: [S2], layout: 'single' });
    expect(await code(build().svc.render(SECTION, q({ students: `${S1},dddddddd-0000-4000-8000-000000000009` }), ctx))).toBe('STUDENT_NOT_IN_SECTION');
  }, 30_000);

  it('a photo that cannot be read or is not an image prints the empty box', async () => {
    flags({ acadIdCards: 'enforce' });
    const photoRow = { documentType: 'photo', schoolId: SCHOOL, status: 'scanning', isActive: true, storageKey: 'p', fileSize: 100 };
    const failing = build({ photoRows: { [`STUDENT_DOCUMENT#${S1}#`]: [photoRow], [`STUDENT_DOCUMENT#${S2}#`]: [{ ...photoRow, storageKey: 'q' }] } });
    failing.storage.read.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' })).mockResolvedValueOnce(new Uint8Array(Buffer.from('%PDF-1.4')));
    const out = await failing.svc.render(SECTION, q(), ctx);
    expect(out.buffer.subarray(0, 5).toString()).toBe('%PDF-');
  }, 30_000);

  it('more than 100 students in the classroom must be chosen', async () => {
    flags({ acadIdCards: 'enforce' });
    const members = Array.from({ length: 101 }, (_, i) => ({ studentId: `s${i}`, rollNumber: String(i) }));
    expect(await code(build({ members }).svc.render(SECTION, q(), ctx))).toBe('ID_CARDS_TOO_MANY');
  });

  it('gives each card a check code for the year and prints it, when check codes are on (#2386)', async () => {
    flags({ acadIdCards: 'enforce' });
    const checks: any = { issue: jest.fn(async (_c: unknown, holders: Array<{ studentId: string }>) => new Map(holders.map((h, i) => [h.studentId, { verifyUrl: `https://check.example.test/verify/t${i}`, cardNumber: `C${i}` }]))) };
    const out = await build({ checks }).svc.render(SECTION, q(), ctx);
    expect(out.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    const [, holders, batch] = checks.issue.mock.calls[0];
    expect(holders.map((h: { holderId: string }) => h.holderId)).toEqual([S1, S2]);
    expect(batch).toMatchObject({ kind: 'student_id_card', schoolId: SCHOOL, validUntil: '2027-04-13' });
    expect(batch.issuedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  }, 30_000);

  it('prints nothing and cancels nothing when the school year cannot be read', async () => {
    flags({ acadIdCards: 'enforce' });
    const checks: any = { issue: jest.fn() };
    const { svc, identity } = build({ checks });
    identity.getAcademicYears.mockRejectedValue(new Error('down'));
    expect(await code(svc.render(SECTION, q(), ctx))).toBe('CARD_EXPIRY_UNAVAILABLE');
    expect(checks.issue).not.toHaveBeenCalled();
  });

  it.each([
    ['the next one', [{ firstName: 'No', lastName: 'Contact', phone: '1', isPrimary: true, contactRestricted: true }, { firstName: 'Sita', lastName: 'Rai', phone: '2' }], 'Sita Rai', '2'],
    ['blank', [{ firstName: 'No', lastName: 'Contact', phone: '1', isPrimary: true, contactRestricted: true }], undefined, undefined],
  ])('never prints a guardian marked no contact: %s', async (_n, guardians, name, phone) => {
    flags({ acadIdCards: 'enforce' });
    const { svc, ddb } = build({ members: [{ studentId: S1, rollNumber: '1' }] });
    ddb.batchGetItems.mockResolvedValue([{ studentId: S1, firstName: 'Asha', lastName: 'Rai', guardians }]);
    jest.mocked(renderIdCardPdf).mockClear();
    await svc.render(SECTION, q(), ctx);
    const card = jest.mocked(renderIdCardPdf).mock.calls[0][0].data.cards[0];
    expect([card.guardianName, card.guardianPhone]).toEqual([name, phone]);
  }, 30_000);

  it('never prints a guardian marked no contact on a sibling', async () => {
    flags({ acadIdCards: 'enforce' });
    const { svc, ddb } = build({ members: [{ studentId: S1, rollNumber: '1' }] });
    const mother = { firstName: 'Sita', lastName: 'Rai', phone: '9801234567', isPrimary: true };
    ddb.batchGetItems.mockResolvedValue([{ studentId: S1, firstName: 'Asha', lastName: 'Rai', guardians: [mother] }]);
    ddb.query.mockImplementation(async (_c: unknown, _t: string, prefix: string) => ({ items: prefix === 'STUDENT#' ? [{ guardians: [{ ...mother, contactRestricted: true }] }] : [], hasMore: false }));
    jest.mocked(renderIdCardPdf).mockClear();
    await svc.render(SECTION, q(), ctx);
    expect(jest.mocked(renderIdCardPdf).mock.calls[0][0].data.cards[0].guardianPhone).toBeUndefined();
  }, 30_000);
});
