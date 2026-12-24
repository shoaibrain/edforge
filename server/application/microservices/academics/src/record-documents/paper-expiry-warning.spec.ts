/**
 * #2388 — papers that run out: the 60- and 30-day warnings written when a paper
 * is added, the handler's re-read at send time, and the expiring list's names
 * and warning stage.
 */
import 'reflect-metadata';
import { localIsoDate } from '@app/common-utils';
import { RecordDocumentsService, recordDocumentKey } from './record-documents.service';
import { PAPER_EXPIRY_WARNING, PaperExpiryWarningHandler, identityStaffRoles, paperExpiryItems, paperManagers, type PaperExpiryPayload } from './paper-expiry-warning';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const STAFF = 'bbbbbbbb-0000-4000-8000-000000000001';
const PRINCIPAL = 'bbbbbbbb-0000-4000-8000-000000000002';
const VP = 'bbbbbbbb-0000-4000-8000-000000000003';
const TEACHER = 'bbbbbbbb-0000-4000-8000-000000000004';
const DOC = 'dddddddd-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'u-1', jwtToken: 'j', role: 'User' } as any;
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.useRealTimers(); });

const staffRow = (staffId: string, role: string, patch: Record<string, unknown> = {}) => ({
  staffId, firstName: 'Ann', lastSurname: `Lee ${role}`, email: '', role, employmentStatus: 'active', primarySchoolId: SCHOOL, ...patch,
});
const ROSTER = [
  staffRow(STAFF, 'teacher', { firstName: 'Maria', lastSurname: 'Lopez' }),
  staffRow(PRINCIPAL, 'principal'),
  staffRow(VP, 'vice_principal'),
  staffRow(TEACHER, 'teacher'),
  staffRow('bbbbbbbb-0000-4000-8000-000000000005', 'principal', { employmentStatus: 'terminated' }),
  staffRow('bbbbbbbb-0000-4000-8000-000000000006', 'principal', { primarySchoolId: 'other-school' }),
];
const paper = { schoolId: SCHOOL, ownerType: 'staff', ownerId: STAFF, documentId: DOC, documentType: 'licence', expiresOn: '2027-03-01', managerStaffIds: [PRINCIPAL] };

describe('paperManagers', () => {
  it('names the active staff whose role at the school may upload the kind, per the catalog', () => {
    expect(paperManagers('licence', SCHOOL, ROSTER as any)).toEqual([PRINCIPAL, VP]);
    expect(paperManagers('agreement', SCHOOL, ROSTER as any)).toEqual([PRINCIPAL]);
    const assigned = staffRow('bbbbbbbb-0000-4000-8000-000000000007', 'teacher', { primarySchoolId: 'other-school', schoolAssignments: [{ schoolId: SCHOOL, isPrimary: false, role: 'principal' }] });
    expect(paperManagers('agreement', SCHOOL, [assigned] as any)).toEqual([assigned.staffId]);
  });

  it('a principal at another school does not manage papers here, whatever their role at this school', () => {
    const elsewhere = staffRow('bbbbbbbb-0000-4000-8000-000000000009', 'teacher', {
      schoolAssignments: [{ schoolId: 'other-school', isPrimary: false, role: 'principal' }, { schoolId: SCHOOL, isPrimary: true, role: 'teacher' }],
    });
    expect(paperManagers('agreement', SCHOOL, [elsewhere] as any)).toEqual([]);
    expect(paperManagers('agreement', 'other-school', [elsewhere] as any)).toEqual([elsewhere.staffId]);
  });
});

describe('identityStaffRoles', () => {
  it('reads every page of staff rows through the tenant session, projecting the role fields only', async () => {
    const sent: any[] = [];
    const pages = [
      { Items: [{ staffId: PRINCIPAL, role: 'principal' }], LastEvaluatedKey: { tenantId: 't', entityKey: 'STAFF#x' } },
      { Items: [{ staffId: VP, role: 'vice_principal' }] },
    ];
    const client = { send: jest.fn(async (cmd: any) => { sent.push(cmd.input ?? cmd.params); return pages[sent.length - 1]; }) };
    const ddb = { getClientForJob: jest.fn().mockResolvedValue(client) };
    const rows = await identityStaffRoles(ddb as any)('t');
    expect(ddb.getClientForJob).toHaveBeenCalledWith('t');
    expect(rows.map((r) => r.staffId)).toEqual([PRINCIPAL, VP]);
    expect(sent).toHaveLength(2);
    expect(sent[1].ExclusiveStartKey).toEqual(pages[0].LastEvaluatedKey);
    for (const input of sent) {
      expect(input).toMatchObject({ KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)', FilterExpression: 'entityType = :e' });
      expect(input.ExpressionAttributeValues).toEqual({ ':t': 't', ':p': 'STAFF#', ':e': 'STAFF' });
      expect(input.IndexName).toBeUndefined();
      const fields = String(input.ProjectionExpression).split(',').map((f: string) => input.ExpressionAttributeNames?.[f.trim()] ?? f.trim());
      expect(fields.sort()).toEqual(['employmentStatus', 'primarySchoolId', 'role', 'schoolAssignments', 'staffId']);
    }
  });
});

describe('paperExpiryItems', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  const tz = 'Asia/Kathmandu';
  it('a paper more than 60 days out gets both warnings at 08:00 on the school clock of their days', () => {
    const items = paperExpiryItems('t', paper, '2026-12-01', tz, now);
    expect(items.map((i) => [i.kind, i.payload.stage, i.payload.dueAt, i.nextAttemptAt === i.payload.dueAt, i.gsi15sk === i.payload.dueAt])).toEqual([
      [PAPER_EXPIRY_WARNING, 60, '2026-12-31T02:15:00.000Z', true, true],
      [PAPER_EXPIRY_WARNING, 30, '2027-01-30T02:15:00.000Z', true, true],
    ]);
    expect(items[0].entityKey).toBe(`OUTBOX#paper-expiry:${DOC}:2027-03-01:60`);
  });

  it('inside 60 days the 60-day warning goes out shortly and the 30-day one on its day; inside 30, the 30-day one alone', () => {
    const in45 = paperExpiryItems('t', { ...paper, expiresOn: '2027-01-15' }, '2026-12-01', tz, now);
    expect(in45.map((i) => [i.payload.stage, i.payload.dueAt])).toEqual([[60, '2026-12-01T00:15:00.000Z'], [30, '2026-12-16T02:15:00.000Z']]);
    const in10 = paperExpiryItems('t', { ...paper, expiresOn: '2026-12-11' }, '2026-12-01', tz, now);
    expect(in10.map((i) => [i.payload.stage, i.payload.dueAt])).toEqual([[30, '2026-12-01T00:15:00.000Z']]);
    expect(paperExpiryItems('t', { ...paper, expiresOn: '2026-12-01' }, '2026-12-01', tz, now).map((i) => i.payload.stage)).toEqual([30]);
  });

  it('an expired paper, or a kind with no end date, gets none', () => {
    expect(paperExpiryItems('t', { ...paper, expiresOn: '2026-11-30' }, '2026-12-01', tz, now)).toEqual([]);
    expect(paperExpiryItems('t', { ...paper, documentType: 'qualification' }, '2026-12-01', tz, now)).toEqual([]);
  });
});

describe('PaperExpiryWarningHandler', () => {
  const item = (patch: Partial<PaperExpiryPayload> = {}) => paperExpiryItems('t', paper, '2026-12-01', 'Asia/Kathmandu', new Date('2026-12-01T00:00:00Z'))
    .map((i) => ({ ...i, payload: { ...i.payload, ...patch } }))[1];
  const stored = (patch: Record<string, unknown> = {}) => ({ documentId: DOC, documentType: 'licence', schoolId: SCHOOL, expiresOn: '2027-03-01', status: 'ready', isActive: true, createdAt: '2026-12-01T00:00:00.000Z', ...patch });
  const run = (doc: any, siblings: any[] = [], now = '2027-01-30T03:00:00Z', roster: () => Promise<any[]> = async () => ROSTER) => {
    const messages = { send: jest.fn().mockResolvedValue({ status: 'queued', sendId: 's', recipients: 2 }) };
    const ddb = {
      getSystemClient: () => ({}) as any,
      getItem: jest.fn().mockResolvedValue(doc),
      query: jest.fn().mockResolvedValue({ items: [doc, ...siblings].filter(Boolean), hasMore: false }),
    };
    const staffRoles = jest.fn(roster);
    return { messages, ddb, staffRoles, h: new PaperExpiryWarningHandler(ddb as any, messages as any, () => new Date(now), staffRoles) };
  };

  it('warns the staff member and the managers once, in-app, naming the kind and date only', async () => {
    flags({ acadPaperExpiryWarnings: 'on' });
    const ok = run(stored({ issuerDocumentIdentificationCode: 'LIC-12345' }));
    expect(await ok.h.handle(item())).toBe('warned');
    expect(ok.ddb.getItem.mock.calls[0][2]).toBe(recordDocumentKey('staff', STAFF, DOC));
    expect(ok.staffRoles).toHaveBeenCalledWith('t');
    const sent = ok.messages.send.mock.calls[0][1];
    expect(sent).toMatchObject({
      schoolId: SCHOOL, source: 'record_documents.expiry_warning', dedupeKey: `${DOC}:2027-03-01:30`, category: 'reminder',
      recipients: [`staff:${STAFF}`, `staff:${PRINCIPAL}`, `staff:${VP}`], channels: ['in_app'], link: `/staff/${STAFF}`,
    });
    expect(`${sent.title} ${sent.body}`).toContain('2027-03-01');
    expect(`${sent.title} ${sent.body}`).toContain('licence');
    expect(`${sent.title} ${sent.body}`).not.toContain('LIC-12345');
  });

  it('a school paper goes to its managers alone; a manager who owns the paper is named once', async () => {
    flags({ acadPaperExpiryWarnings: 'on' });
    const school = run(stored({ documentType: 'agreement' }));
    await school.h.handle(item({ ownerType: 'school', ownerId: SCHOOL, documentType: 'agreement' }));
    expect(school.messages.send.mock.calls[0][1].recipients).toEqual([`staff:${PRINCIPAL}`]);
    expect(school.messages.send.mock.calls[0][1].link).toBeUndefined();
    const own = run(stored(), [], undefined, async () => [staffRow(STAFF, 'principal'), staffRow(PRINCIPAL, 'principal')]);
    await own.h.handle(item());
    expect(own.messages.send.mock.calls[0][1].recipients).toEqual([`staff:${STAFF}`, `staff:${PRINCIPAL}`]);
    const nobody = run(stored({ documentType: 'agreement' }), [], undefined, async () => [staffRow(TEACHER, 'teacher')]);
    expect(await nobody.h.handle(item({ ownerType: 'school', ownerId: SCHOOL, documentType: 'agreement' }))).toBe('skipped');
    expect(nobody.messages.send).not.toHaveBeenCalled();
  });

  it('picks the managers on the day it is sent, so a principal who started after the paper was added is warned', async () => {
    flags({ acadPaperExpiryWarnings: 'on' });
    const NEW_PRINCIPAL = 'bbbbbbbb-0000-4000-8000-000000000008';
    const today = [staffRow(PRINCIPAL, 'principal', { employmentStatus: 'terminated' }), staffRow(NEW_PRINCIPAL, 'principal')];
    const r = run(stored({ documentType: 'agreement' }), [], undefined, async () => today);
    expect(await r.h.handle(item({ ownerType: 'school', ownerId: SCHOOL, documentType: 'agreement', managerStaffIds: [PRINCIPAL] }))).toBe('warned');
    expect(r.messages.send.mock.calls[0][1].recipients).toEqual([`staff:${NEW_PRINCIPAL}`]);
  });

  it('falls back to the managers kept when the paper was added if the staff rows cannot be read', async () => {
    flags({ acadPaperExpiryWarnings: 'on' });
    const r = run(stored({ documentType: 'agreement' }), [], undefined, async () => { throw new Error('AccessDenied'); });
    expect(await r.h.handle(item({ ownerType: 'school', ownerId: SCHOOL, documentType: 'agreement', managerStaffIds: [PRINCIPAL] }))).toBe('warned');
    expect(r.messages.send.mock.calls[0][1].recipients).toEqual([`staff:${PRINCIPAL}`]);
  });

  it('skips a paper removed, never uploaded, refused by the scan, given another date, or replaced by a newer one', async () => {
    flags({ acadPaperExpiryWarnings: 'on' });
    const newer = stored({ documentId: 'dddddddd-0000-4000-8000-000000000002', expiresOn: '2029-03-01', createdAt: '2027-01-10T00:00:00.000Z' });
    const cases: Array<[any, any[]]> = [
      [null, []], [stored({ isActive: false }), []], [stored({ status: 'pending' }), []], [stored({ status: 'quarantined' }), []],
      [stored({ expiresOn: '2027-06-01' }), []], [stored({ schoolId: 'other-school' }), []], [stored(), [newer]],
    ];
    for (const [doc, siblings] of cases) {
      const r = run(doc, siblings);
      expect(await r.h.handle(item())).toBe('skipped');
      expect(r.messages.send).not.toHaveBeenCalled();
    }
    const older = run(stored(), [stored({ documentId: 'dddddddd-0000-4000-8000-000000000003', createdAt: '2026-01-01T00:00:00.000Z' }), { ...newer, isActive: false }]);
    expect(await older.h.handle(item())).toBe('warned');
    expect(await run(stored({ status: 'scanning' })).h.handle(item())).toBe('warned');
  });

  it('is not sent before its time, nor while acadPaperExpiryWarnings is off, nor from a malformed item', async () => {
    flags({ acadPaperExpiryWarnings: 'on' });
    await expect(run(stored(), [], '2027-01-30T02:00:00Z').h.handle(item())).rejects.toThrow('not yet');
    const bad = run(stored());
    expect(await bad.h.handle({ ...item(), payload: { schoolId: SCHOOL } })).toBe('skipped');
    flags({});
    const off = run(stored());
    expect(await off.h.handle(item())).toBe('skipped');
    expect(off.ddb.getItem).not.toHaveBeenCalled();
  });
});

describe('RecordDocumentsService — #2388', () => {
  const licence = { documentType: 'licence' as const, fileName: 'l.pdf', fileType: 'application/pdf' as const, fileSize: 1000, expiresOn: '2099-01-10' };
  const row = (patch: Record<string, unknown> = {}) => ({
    entityType: 'RECORD_DOCUMENT', documentId: DOC, ownerType: 'staff', ownerId: STAFF, schoolId: SCHOOL,
    documentType: 'licence', fileName: 'l.pdf', fileType: 'application/pdf', fileSize: 1000, status: 'ready', storageKey: 'k', isActive: true,
    version: 1, entityKey: 'RECORD_DOCUMENT#staff#x', createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'u-1', ...patch,
  });
  function build(opts: { rows?: any[]; staff?: () => Promise<any>; school?: () => Promise<any> } = {}) {
    const rows = opts.rows ?? [];
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'table',
      putItem: jest.fn().mockResolvedValue(undefined),
      queryGSI: jest.fn().mockResolvedValue({ items: rows, hasMore: false }),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: 'Principal' }) };
    const identity: any = {
      getStaffIfExists: jest.fn().mockResolvedValue({ staffId: STAFF, primarySchoolId: SCHOOL }),
      getOwnStaffId: jest.fn().mockResolvedValue({ staffId: undefined, failed: false }),
      getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
      getSchoolStaff: jest.fn(opts.staff ?? (async () => ({ items: ROSTER, hasMore: false }))),
      getSchool: jest.fn(opts.school ?? (async () => ({ schoolId: SCHOOL, name: 'Alder Ridge School' }))),
    };
    const storage: any = { uploadUrl: jest.fn().mockResolvedValue('https://upload.example.test/put') };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    return { svc: new RecordDocumentsService(ddb, scope, identity, storage, audit), ddb, identity, audit };
  }
  const staff = { ownerType: 'staff' as const, ownerId: STAFF };
  const outboxOf = (items: any[]) => items.map((i) => i.Put.Item);

  it('adding a paper with an end date writes both warnings with its audit row, naming the managers', async () => {
    flags({ acadRecordDocuments: 'on', acadPaperExpiryWarnings: 'on' });
    const { svc, audit } = build();
    const res = await svc.add(SCHOOL, staff, licence, ctx);
    const items = outboxOf(audit.commit.mock.calls[0][2]);
    expect(items.map((i) => [i.kind, i.payload.stage])).toEqual([[PAPER_EXPIRY_WARNING, 60], [PAPER_EXPIRY_WARNING, 30]]);
    expect(items[0].payload).toMatchObject({ schoolId: SCHOOL, ownerType: 'staff', ownerId: STAFF, documentId: res.document.documentId, documentType: 'licence', expiresOn: '2099-01-10', managerStaffIds: [PRINCIPAL, VP] });
    expect(audit.commit.mock.calls[0][2][0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
  });

  it('no end date, or the flag off, writes no warning; a failed staff read still warns the owner', async () => {
    flags({ acadRecordDocuments: 'on', acadPaperExpiryWarnings: 'on' });
    const none = build();
    await none.svc.add(SCHOOL, staff, { ...licence, expiresOn: undefined } as any, ctx);
    expect(none.audit.commit.mock.calls[0][2]).toEqual([]);
    expect(none.identity.getSchoolStaff).not.toHaveBeenCalled();
    const failed = build({ staff: async () => { throw new Error('identity down'); } });
    await failed.svc.add(SCHOOL, staff, licence, ctx);
    expect(outboxOf(failed.audit.commit.mock.calls[0][2]).map((i) => i.payload.managerStaffIds)).toEqual([[], []]);
    flags({ acadRecordDocuments: 'on' });
    const off = build();
    await off.svc.add(SCHOOL, staff, licence, ctx);
    expect(off.audit.commit.mock.calls[0][2]).toEqual([]);
  });

  it('the expiring list covers 60 days by default, soonest first, with owner names read in one batch and the warning stage', async () => {
    flags({ acadRecordDocuments: 'on' });
    const today = localIsoDate('Asia/Kathmandu');
    const plus = (n: number) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    const rows = [
      row({ documentId: 'dddddddd-0000-4000-8000-000000000004', expiresOn: plus(50) }),
      row({ documentId: 'dddddddd-0000-4000-8000-000000000002', ownerType: 'school', ownerId: SCHOOL, documentType: 'agreement', expiresOn: plus(10) }),
      row({ documentId: 'dddddddd-0000-4000-8000-000000000003', ownerId: TEACHER, expiresOn: plus(-1) }),
      row({ documentId: 'dddddddd-0000-4000-8000-000000000005', ownerId: 'bbbbbbbb-0000-4000-8000-000000000099', expiresOn: plus(55) }),
    ];
    const { svc, identity } = build({ rows });
    const res = await svc.expiring(SCHOOL, undefined, ctx);
    expect(res.through).toBe(plus(60));
    expect(res.items.map((d) => [d.ownerName, d.warnStage, d.expired])).toEqual([
      [`Ann Lee teacher`, 'expired', true],
      ['Alder Ridge School', '30', false],
      ['Maria Lopez', '60', false],
      [undefined, '60', false],
    ]);
    expect(identity.getSchoolStaff).toHaveBeenCalledTimes(1);
    expect(identity.getSchool).toHaveBeenCalledTimes(1);
    const wide = build({ rows: [row({ expiresOn: plus(90) })] });
    expect((await wide.svc.expiring(SCHOOL, 120, ctx)).items[0].warnStage).toBe('later');
  });

  it('a failed name lookup leaves the names out and keeps the list', async () => {
    flags({ acadRecordDocuments: 'on' });
    const { svc } = build({ rows: [row({ expiresOn: '2000-01-01' })], staff: async () => { throw new Error('down'); } });
    const res = await svc.expiring(SCHOOL, 10, ctx);
    expect(res.items).toHaveLength(1);
    expect(res.items[0].ownerName).toBeUndefined();
  });
});
