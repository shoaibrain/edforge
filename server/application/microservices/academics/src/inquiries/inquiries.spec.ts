/**
 * #1938 (C7, slice 1) — inquiry rules and the service's writes against a mocked table.
 */
import { InquiryKeys, likelyDuplicates, normalisePhone, phoneMatchKey, stageChangeProblem } from './inquiry-rules';
import { addInquiryActivitySchema, createInquirySchema, inquiryActivityResponseSchema, inquiryListQuerySchema, inquiryResponseSchema, publicInquirySubmitSchema, updateInquirySchema } from '@aibrains/shared-types';
import { InquiriesService, type Inquiry } from './inquiries.service';
import { InquiryPublicLinkService, INQLINK_PARTITION, PUBLIC_FORM_ACTOR, hashToken } from './inquiry-public-link.service';
import { PublicInquiriesController } from './public-inquiries.controller';
import { PUBLIC_ROUTE_KEY } from '@app/auth';
import { INQUIRY_FOLLOW_UP, InquiryFollowUpHandler, followUpDueAt, inquiryFollowUpItem } from './inquiry-follow-up';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const INQ = 'bbbbbbbb-0000-4000-8000-000000000001';
const YEAR = 'cccccccc-0000-4000-8000-000000000001';
const STUDENT = 'dddddddd-0000-4000-8000-000000000001';
const STAFF = 'eeeeeeee-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'office-1', jwtToken: 'j', role: 'User', email: '' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
const cancelled = (index: number) => Object.assign(new Error('cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: Array.from({ length: index + 1 }, (_, i) => ({ Code: i === index ? 'ConditionalCheckFailed' : 'None' })),
});
afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.useRealTimers(); });

const inquiry = (over: Partial<Inquiry> = {}): Inquiry => ({
  tenantId: 't', entityKey: InquiryKeys.inquiry(SCHOOL, INQ), entityType: 'INQUIRY', schoolId: SCHOOL, inquiryId: INQ,
  child: { givenName: 'Aarav', familyName: 'Shrestha' }, gradeSought: '3', guardian: { name: 'Sita Shrestha', phone: '+9779800000001' },
  source: 'walk_in', stage: 'inquiry', activityCount: 0, createdAt: '2026-12-01T00:00:00Z', createdBy: 'u', updatedAt: 'u', updatedBy: 'u', version: 3, ...over,
});
const createBody = { schoolId: SCHOOL, child: { givenName: 'Aarav', familyName: 'Shrestha' }, gradeSought: '3', guardian: { name: 'Sita', phone: '980-000-0001' }, source: 'walk_in' as const };
const admission = { enrollment: { gradeLevel: '3' }, student: { schoolId: SCHOOL, firstName: 'Aarav', lastName: 'Shrestha' } } as any;

describe('rules and bodies', () => {
  it('phones, stages, duplicates and bodies', () => {
    expect(normalisePhone(' (980) 000-0001 ')).toBe('9800000001');
    expect(() => normalisePhone('12ab')).toThrow();
    expect(phoneMatchKey('+9779800000001')).toBe(phoneMatchKey('9800000001'));
    expect(stageChangeProblem('inquiry', 'offer')).toBeNull();
    expect(stageChangeProblem('lost', 'inquiry')).toBeNull();
    expect(stageChangeProblem('admitted', 'lost')).toContain('admitted');
    expect(stageChangeProblem('offer', 'admitted')).toContain('Admit');
    const existing = [
      { inquiryId: 'a', stage: 'visit' as const, childGivenName: 'AARAV ', guardianPhone: '+9779800000001' },
      { inquiryId: 'b', stage: 'inquiry' as const, childGivenName: 'Anaya', guardianPhone: '9800000001' },
      { inquiryId: 'c', stage: 'lost' as const, childGivenName: 'Aarav', guardianPhone: '9800000001' },
    ];
    expect(likelyDuplicates(existing, 'aarav', '9800000001').map((d) => d.inquiryId)).toEqual(['a']);
    expect(createInquirySchema.safeParse({ ...createBody, source: 'billboard' }).success).toBe(false);
    expect(createInquirySchema.safeParse({ ...createBody, extra: 1 }).success).toBe(false);
    expect(updateInquirySchema.safeParse({ stage: 'lost', version: 1 }).success).toBe(false);
    expect(updateInquirySchema.safeParse({ stage: 'lost', lostReasonCode: 'fees', lostReason: 'chose another school', version: 1 }).success).toBe(true);
    expect(updateInquirySchema.safeParse({ stage: 'lost', lostReasonCode: 'fees', version: 1 }).success).toBe(true);
    expect(updateInquirySchema.safeParse({ stage: 'lost', lostReason: 'free text only', version: 1 }).success).toBe(true);
    expect(updateInquirySchema.safeParse({ stage: 'lost', lostReasonCode: 'bored', version: 1 }).success).toBe(false);
    expect(updateInquirySchema.safeParse({ stage: 'offer', lostReasonCode: 'fees', version: 1 }).success).toBe(false);
    expect(updateInquirySchema.safeParse({ stage: 'offer', lostReason: 'x', version: 1 }).success).toBe(false);
    expect(updateInquirySchema.safeParse({ stage: 'admitted', version: 1 }).success).toBe(false);
    expect(addInquiryActivitySchema.safeParse({ kind: 'call', note: '' }).success).toBe(false);
  });
});

describe('InquiriesService', () => {
  function build(rows: Record<string, any>, opts: { commitError?: Error; scope?: any; queryItems?: unknown[]; staff?: boolean; timeZone?: string | null; admitResult?: any } = {}) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
      query: jest.fn().mockResolvedValue({ items: opts.queryItems ?? [], hasMore: false }),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue(opts.scope ?? { type: 'school', schoolId: SCHOOL, role: 'Principal' }) };
    const audit: any = { commit: jest.fn(async () => { if (opts.commitError) throw opts.commitError; return 'committed'; }) };
    const identity: any = {
      getTenantTimezone: jest.fn().mockResolvedValue(opts.timeZone === undefined ? 'Asia/Kathmandu' : opts.timeZone),
      getStaffIfExists: jest.fn().mockResolvedValue(opts.staff === false ? null : { staffId: STAFF }),
      getUserDisplayName: jest.fn().mockResolvedValue('Jordan Miller'),
    };
    const admissions: any = { admit: jest.fn().mockResolvedValue(opts.admitResult ?? { studentId: STUDENT, studentNumber: 'S-1', enrollmentId: 'en-1', outcome: 'admitted' }) };
    return { service: new InquiriesService(ddb, scope, audit, identity, admissions), ddb, audit, admissions, identity };
  }
  const at = (iso: string) => { jest.useFakeTimers({ now: new Date(iso), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }); };
  const row = { [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry() };

  it('everything is refused while acadInquiries is off, and for staff without the whole school', async () => {
    flags({});
    const off = build({});
    expect(await code(off.service.list({ schoolId: SCHOOL }, ctx))).toBe('INQUIRIES_DISABLED');
    expect(off.ddb.getClient).not.toHaveBeenCalled();
    flags({ acadInquiries: 'on' });
    expect(await code(build({}, { scope: { type: 'section', studentIds: [] } }).service.list({ schoolId: SCHOOL }, ctx))).toBe('INQUIRY_SCHOOL_ONLY');
  });

  it('create stores a normalised phone, logs the first note, keeps names out of the audit, and refuses a likely duplicate unless confirmed', async () => {
    flags({ acadInquiries: 'on' });
    const { service, audit } = build({});
    const i = await service.create({ ...createBody, note: 'Asked about the bus', assignedStaffId: STAFF }, ctx);
    expect(i).toMatchObject({ stage: 'inquiry', activityCount: 1, guardian: { phone: '9800000001' } });
    const [items, events] = [audit.commit.mock.calls[0][2], audit.commit.mock.calls[0][3]];
    expect(items.map((x: any) => x.Put.Item.entityType)).toEqual(['INQUIRY', 'INQUIRY_ACTIVITY']);
    expect(JSON.stringify(events)).not.toMatch(/Aarav|Sita|9800000001/);

    const dupes = [inquiry({ stage: 'test' })];
    expect(await code(build({}, { queryItems: dupes }).service.create(createBody, ctx))).toBe('INQUIRY_LIKELY_DUPLICATE');
    expect(await code(build({}, { queryItems: dupes }).service.create({ ...createBody, confirmNew: true }, ctx))).toBe('ok');
    expect(await code(build({}).service.create({ ...createBody, guardian: { name: 'S', phone: 'call me' } }, ctx))).toBe('INQUIRY_PHONE_INVALID');
    expect(await code(build({}, { staff: false }).service.create({ ...createBody, assignedStaffId: STAFF }, ctx))).toBe('INQUIRY_STAFF_NOT_FOUND');
  });

  it('update moves the stage under a version check, records why a lead was lost, and clears a field with null', async () => {
    flags({ acadInquiries: 'on' });
    const { service, audit } = build({ [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry({ nextFollowUpOn: '2026-12-20' }) });
    const r = await service.update(SCHOOL, INQ, { stage: 'lost', lostReasonCode: 'moved_away', lostReason: 'Moved away', nextFollowUpOn: null, version: 3 }, ctx);
    expect(r).toMatchObject({ stage: 'lost', lostReasonCode: 'moved_away', lostReason: 'Moved away', version: 4 });
    expect(r.nextFollowUpOn).toBeUndefined();
    expect(audit.commit.mock.calls[0][2][0].Put.ExpressionAttributeValues).toEqual({ ':v': 3 });
    expect(audit.commit.mock.calls[0][3][0].action).toBe('INQUIRY_STAGE_CHANGED');

    expect(await code(build(row).service.update(SCHOOL, INQ, { gradeSought: '4', version: 2 }, ctx))).toBe('INQUIRY_CHANGED');
    expect(await code(build(row, { commitError: cancelled(0) }).service.update(SCHOOL, INQ, { gradeSought: '4', version: 3 }, ctx))).toBe('INQUIRY_CHANGED');
    expect(await code(build({ [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry({ stage: 'admitted' }) }).service.update(SCHOOL, INQ, { gradeSought: '4', version: 3 }, ctx))).toBe('INQUIRY_ADMITTED');
    const reopened = await build({ [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry({ stage: 'lost', lostReason: 'x' }) }).service.update(SCHOOL, INQ, { stage: 'inquiry', version: 3 }, ctx);
    expect(reopened.lostReason).toBeUndefined();
  });

  it('an activity is dated on the school\'s day, never in the future, and moves the follow-up in the same write', async () => {
    flags({ acadInquiries: 'on' });
    at('2026-12-16T20:00:00Z');
    const { service, audit } = build(row);
    const a = await service.addActivity(SCHOOL, INQ, { kind: 'call', note: 'Will visit on Sunday', nextFollowUpOn: '2026-12-20' }, ctx);
    expect(a.occurredOn).toBe('2026-12-17');
    const update = audit.commit.mock.calls[0][2][1].Update;
    expect(update.UpdateExpression).toContain('nextFollowUpOn = :next');
    expect(update.UpdateExpression).toContain('lastActivityOn = :occ');
    expect(update.ConditionExpression).toBe('attribute_exists(entityKey)');
    expect(await code(build(row).service.addActivity(SCHOOL, INQ, { kind: 'note', note: 'x', occurredOn: '2026-12-18' }, ctx))).toBe('INQUIRY_ACTIVITY_FUTURE');
    const cleared = build(row);
    await cleared.service.addActivity(SCHOOL, INQ, { kind: 'note', note: 'x', nextFollowUpOn: null }, ctx);
    expect(cleared.audit.commit.mock.calls[0][2][1].Update.UpdateExpression).toMatch(/REMOVE nextFollowUpOn$/);
    expect(await code(build(row, { timeZone: null }).service.addActivity(SCHOOL, INQ, { kind: 'note', note: 'x' }, ctx))).toBe('INQUIRY_TIMEZONE_UNAVAILABLE');
    expect(await code(build({}).service.addActivity(SCHOOL, INQ, { kind: 'note', note: 'x' }, ctx))).toBe('INQUIRY_NOT_FOUND');
  });

  it('the follow-up list and the summary use the school\'s day and open stages only', async () => {
    flags({ acadInquiries: 'on' });
    at('2026-12-16T20:00:00Z');
    const items = [
      inquiry({ inquiryId: 'late', nextFollowUpOn: '2026-12-10', source: 'phone' }),
      inquiry({ inquiryId: 'today', nextFollowUpOn: '2026-12-17', stage: 'visit', createdAt: '2026-11-19T20:00:00.000Z' }),
      inquiry({ inquiryId: 'later', nextFollowUpOn: '2026-12-18' }),
      inquiry({ inquiryId: 'lost', nextFollowUpOn: '2026-12-01', stage: 'lost', createdAt: '2026-11-01T00:00:00.000Z' }),
      inquiry({ inquiryId: 'won', stage: 'admitted' }),
    ];
    const { service } = build({}, { queryItems: items });
    expect((await service.list({ schoolId: SCHOOL, due: 'true' }, ctx)).items.map((i) => i.inquiryId)).toEqual(['late', 'today']);
    expect((await service.list({ schoolId: SCHOOL, stage: 'visit' }, ctx)).items.map((i) => i.inquiryId)).toEqual(['today']);
    const s = await service.summary(SCHOOL, ctx);
    expect(s).toMatchObject({ total: 5, followUpsDue: 2, conversionRate: 0.5 });
    // Kathmandu is ahead of UTC, so 20:00Z on 19 November is the 20th there; the older lost inquiry is closed and ignored.
    expect(s.oldestOpenCreatedOn).toBe('2026-11-20');
    expect(s.byStage).toMatchObject({ inquiry: 2, visit: 1, admitted: 1, lost: 1, test: 0 });
    expect(s.bySource).toMatchObject({ walk_in: 4, phone: 1, referral: 0 });
  });

  it('admit runs the one-call admission keyed by the inquiry, then marks the lead admitted', async () => {
    flags({ acadInquiries: 'on' });
    const { service, audit, admissions } = build({ [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry({ stage: 'offer', nextFollowUpOn: '2026-12-20' }) });
    const r = await service.admit(SCHOOL, INQ, { academicYearId: YEAR, admission }, ctx);
    expect(r.guardianPickupToConfirm).toBe(false);
    expect(admissions.admit).toHaveBeenCalledWith(SCHOOL, YEAR, expect.objectContaining({ requestId: INQ }), expect.objectContaining({ schoolId: SCHOOL }));
    expect(r.inquiry).toMatchObject({ stage: 'admitted', admittedStudentId: STUDENT, admittedEnrollmentId: 'en-1', academicYearId: YEAR, version: 4 });
    expect(r.inquiry.nextFollowUpOn).toBeUndefined();
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'INQUIRY_ADMITTED', after: { studentId: STUDENT } });
  });

  it('admit: a retry of an admitted lead writes nothing more; a lost lead must be reopened; a race after the admission says so', async () => {
    flags({ acadInquiries: 'on' });
    const done = build({ [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry({ stage: 'admitted', admittedStudentId: STUDENT }) });
    const r = await done.service.admit(SCHOOL, INQ, { academicYearId: YEAR, admission }, ctx);
    expect(r.inquiry.stage).toBe('admitted');
    expect(done.admissions.admit).toHaveBeenCalledTimes(1);
    expect(done.audit.commit).not.toHaveBeenCalled();

    const lost = build({ [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry({ stage: 'lost' }) });
    expect(await code(lost.service.admit(SCHOOL, INQ, { academicYearId: YEAR, admission }, ctx))).toBe('INQUIRY_LOST');
    expect(lost.admissions.admit).not.toHaveBeenCalled();

    expect(await code(build(row, { commitError: cancelled(0) }).service.admit(SCHOOL, INQ, { academicYearId: YEAR, admission }, ctx))).toBe('INQUIRY_CHANGED');
  });
  it('admit fromLead builds the admission from the lead: student, enrollment and a family with the guardian as payer', async () => {
    flags({ acadInquiries: 'on' });
    const lead = inquiry({ stage: 'offer', child: { givenName: 'Aarav', familyName: 'Shrestha', dateOfBirth: '2018-05-01', gender: 'male' }, guardian: { name: 'Sita Shrestha', phone: '+9779800000001', email: 's@example.test' } });
    const { service, admissions } = build({ [InquiryKeys.inquiry(SCHOOL, INQ)]: lead });
    await service.admit(SCHOOL, INQ, { academicYearId: YEAR, fromLead: { enrollmentDate: '2027-04-14', sectionId: STAFF } }, ctx);
    const sent = admissions.admit.mock.calls[0][2];
    expect(sent).toMatchObject({
      requestId: INQ,
      student: { schoolId: SCHOOL, firstName: 'Aarav', lastName: 'Shrestha', dateOfBirth: '2018-05-01', gender: 'male', currentGradeLevel: '3' },
      enrollment: { gradeLevel: '3', enrollmentDate: '2027-04-14', sectionId: STAFF },
      family: { create: { name: 'Shrestha family', primaryContact: { name: 'Sita Shrestha', phone: '+9779800000001', email: 's@example.test' } } },
    });
  });

  it('admit fromLead: the body fills what the lead lacks, a sibling family is joined, and missing details are one 422 naming them', async () => {
    flags({ acadInquiries: 'on' });
    const bare = build({ [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry() });
    const err = await bare.service.admit(SCHOOL, INQ, { academicYearId: YEAR, fromLead: { enrollmentDate: '2027-04-14' } }, ctx).catch((e) => e.response);
    expect(err.code).toBe('INQUIRY_ADMIT_DETAILS_MISSING');
    expect(err.meta.fields).toEqual(expect.arrayContaining(['student.dateOfBirth', 'student.gender']));
    expect(bare.admissions.admit).not.toHaveBeenCalled();

    const filled = build({ [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry() });
    await filled.service.admit(SCHOOL, INQ, { academicYearId: YEAR, fromLead: { enrollmentDate: '2027-04-14', dateOfBirth: '2018-05-01', gender: 'female', gradeLevel: '4', familyId: YEAR } }, ctx);
    expect(filled.admissions.admit.mock.calls[0][2]).toMatchObject({ student: { dateOfBirth: '2018-05-01', gender: 'female', currentGradeLevel: '4' }, enrollment: { gradeLevel: '4' }, family: { familyId: YEAR } });
  });

  it('the list filters by source', async () => {
    flags({ acadInquiries: 'on' });
    const items = [inquiry({ inquiryId: 'web', source: 'website' }), inquiry({ inquiryId: 'walk' })];
    const { service } = build({}, { queryItems: items });
    expect((await service.list({ schoolId: SCHOOL, source: 'website' }, ctx)).items.map((i) => i.inquiryId)).toEqual(['web']);
    expect((await service.list({ schoolId: SCHOOL }, ctx)).items).toHaveLength(2);
    expect(inquiryListQuerySchema.safeParse({ schoolId: SCHOOL, source: 'billboard' }).success).toBe(false);
  });

  it('a lost reason survives an unrelated edit, an old free-text row still reads, and reopening clears both', async () => {
    flags({ acadInquiries: 'on' });
    const coded = build({ [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry({ stage: 'lost', lostReasonCode: 'fees', lostReason: 'Too high' }) });
    expect(await coded.service.update(SCHOOL, INQ, { gradeSought: '4', version: 3 }, ctx)).toMatchObject({ lostReasonCode: 'fees', lostReason: 'Too high' });
    const reopened = await coded.service.update(SCHOOL, INQ, { stage: 'visit', version: 3 }, ctx);
    expect(reopened.lostReasonCode).toBeUndefined();
    expect(reopened.lostReason).toBeUndefined();

    const old = build({ [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry({ stage: 'lost', lostReason: 'Old words' }) });
    expect(inquiryResponseSchema.parse(await old.service.get(SCHOOL, INQ, ctx))).toMatchObject({ lostReason: 'Old words' });
    expect(await old.service.update(SCHOOL, INQ, { gradeSought: '4', version: 3 }, ctx)).toMatchObject({ lostReason: 'Old words' });
  });

  it('each note and call carries who wrote it; a name that cannot be read is left out', async () => {
    flags({ acadInquiries: 'on' });
    const c = build({});
    await c.service.create({ ...createBody, note: 'Asked about the bus' }, ctx);
    expect(c.audit.commit.mock.calls[0][2][1].Put.Item).toMatchObject({ createdBy: 'office-1', createdByName: 'Jordan Miller' });
    const a = await build(row).service.addActivity(SCHOOL, INQ, { kind: 'call', note: 'Called back' }, ctx);
    expect(inquiryActivityResponseSchema.parse(a)).toMatchObject({ createdByName: 'Jordan Miller', createdAt: expect.any(String) });

    const unnamed = build(row);
    (unnamed.identity.getUserDisplayName as jest.Mock).mockResolvedValue(undefined);
    expect(await unnamed.service.addActivity(SCHOOL, INQ, { kind: 'note', note: 'x' }, ctx)).not.toHaveProperty('createdByName');
  });

  it('admit fromLead carries the guardian with relation, the source and the note taken with the inquiry', async () => {
    flags({ acadInquiries: 'on' });
    const lead = inquiry({ source: 'walk_in', child: { givenName: 'Ava', familyName: 'Carter', dateOfBirth: '2018-05-01', gender: 'female' }, guardian: { name: 'Mary Jane Carter', phone: '5550100200', email: 'mary@example.test', relation: 'Mum' } });
    const activities = [
      { createdAt: '2026-12-04T00:00:00Z', note: 'Earlier call' },
      { createdAt: lead.createdAt, note: 'Needs the bus' },
      { createdAt: '2026-12-05T00:00:00Z', note: 'Later call' },
    ];
    const { service, admissions } = build({ [InquiryKeys.inquiry(SCHOOL, INQ)]: lead }, { queryItems: activities });
    const res = await service.admit(SCHOOL, INQ, { academicYearId: YEAR, fromLead: { enrollmentDate: '2027-04-14' } }, ctx);
    const sent = admissions.admit.mock.calls[0][2];
    expect(sent.student.guardians).toEqual([expect.objectContaining({ firstName: 'Mary Jane', lastName: 'Carter', relationship: 'mother', phone: '5550100200', email: 'mary@example.test', isPrimary: true, hasPortalAccess: false, canPickup: false })]);
    expect(res.guardianPickupToConfirm).toBe(true);
    expect(sent.enrollment.notes).toBe('Inquiry source: walk-in\nNeeds the bus');

    const one = build({}).service.admissionFromLead(inquiry({ child: lead.child, guardian: { name: 'Mary', phone: '5550100200' } }), SCHOOL, { enrollmentDate: '2027-04-14' });
    expect(one.student!.guardians![0]).toMatchObject({ firstName: 'Mary', lastName: 'Carter', relationship: 'guardian' });
    expect(one.enrollment.notes).toBe('Inquiry source: walk-in');
  });

  it('admit body is either the full admission or fromLead, not both and not neither', async () => {
    const { admitInquirySchema } = await import('@aibrains/shared-types');
    expect(admitInquirySchema.safeParse({ academicYearId: YEAR }).success).toBe(false);
    expect(admitInquirySchema.safeParse({ academicYearId: YEAR, fromLead: { enrollmentDate: '2027-04-14' }, admission: { enrollment: { gradeLevel: '3', enrollmentDate: '2027-04-14' }, reEnrollStudentId: STUDENT } }).success).toBe(false);
    expect(admitInquirySchema.safeParse({ academicYearId: YEAR, fromLead: { enrollmentDate: '2027-04-14' } }).success).toBe(true);
  });
});

describe('#1938 follow-up reminders', () => {
  const outboxOf = (items: any[]) => items.filter((x) => x.Put?.Item?.entityType === 'OUTBOX').map((x) => x.Put.Item);
  function svc(rows: Record<string, any>) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
      query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    };
    const audit: any = { commit: jest.fn(async () => 'committed') };
    const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'), getStaffIfExists: jest.fn().mockResolvedValue({ staffId: STAFF }), getUserDisplayName: jest.fn().mockResolvedValue(undefined) };
    const service = new InquiriesService(ddb, { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }) } as any, audit, identity, {} as any);
    return { service, audit };
  }

  it('the reminder is due at 08:00 on the school clock of the follow-up day', () => {
    expect(followUpDueAt('2026-12-20', 'Asia/Kathmandu')).toBe('2026-12-20T02:15:00.000Z');
    expect(followUpDueAt('2026-12-20', 'America/Chicago')).toBe('2026-12-20T14:00:00.000Z');
    const item = inquiryFollowUpItem('t', { schoolId: SCHOOL, inquiryId: INQ, followUpOn: '2026-12-20', dueAt: '2026-12-20T02:15:00.000Z' });
    expect(item).toMatchObject({ kind: INQUIRY_FOLLOW_UP, nextAttemptAt: '2026-12-20T02:15:00.000Z', gsi15sk: '2026-12-20T02:15:00.000Z' });
  });

  it('a set or moved follow-up day writes one reminder with the inquiry; none while acadInquiryReminders is off or the day is unchanged', async () => {
    flags({ acadInquiries: 'on', acadInquiryReminders: 'on' });
    const c = svc({});
    await c.service.create({ ...createBody, nextFollowUpOn: '2026-12-20' }, ctx);
    expect(outboxOf(c.audit.commit.mock.calls[0][2])).toEqual([expect.objectContaining({ kind: INQUIRY_FOLLOW_UP, payload: { schoolId: SCHOOL, inquiryId: expect.any(String), followUpOn: '2026-12-20', dueAt: '2026-12-20T02:15:00.000Z' } })]);

    const u = svc({ [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry({ nextFollowUpOn: '2026-12-20' }) });
    await u.service.update(SCHOOL, INQ, { nextFollowUpOn: '2026-12-22', version: 3 }, ctx);
    expect(outboxOf(u.audit.commit.mock.calls[0][2])).toHaveLength(1);
    expect(u.audit.commit.mock.calls[0][2][0].Put.Item.entityType).toBe('INQUIRY');
    await u.service.update(SCHOOL, INQ, { gradeSought: '4', version: 3 }, ctx);
    expect(outboxOf(u.audit.commit.mock.calls[1][2])).toHaveLength(0);
    await u.service.update(SCHOOL, INQ, { assignedStaffId: STAFF, version: 3 }, ctx);
    expect(outboxOf(u.audit.commit.mock.calls[2][2])).toHaveLength(1);

    flags({ acadInquiries: 'on' });
    const off = svc({});
    await off.service.create({ ...createBody, nextFollowUpOn: '2026-12-20' }, ctx);
    expect(outboxOf(off.audit.commit.mock.calls[0][2])).toHaveLength(0);
  });

  it('an activity that moves the follow-up day writes the reminder after the activity and the inquiry update', async () => {
    flags({ acadInquiries: 'on', acadInquiryReminders: 'on' });
    jest.useFakeTimers({ now: new Date('2026-12-18T06:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const a = svc({ [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry({ nextFollowUpOn: '2026-12-19' }) });
    await a.service.addActivity(SCHOOL, INQ, { kind: 'call', note: 'Will visit', nextFollowUpOn: '2026-12-21' }, ctx);
    const items = a.audit.commit.mock.calls[0][2];
    expect(items).toHaveLength(3);
    expect(items[2].Put.Item.payload.followUpOn).toBe('2026-12-21');
  });

  it('the handler reminds the assigned staff member once, and skips a closed, moved or unassigned lead', async () => {
    const payload = { schoolId: SCHOOL, inquiryId: INQ, followUpOn: '2026-12-20', dueAt: '2026-12-20T02:15:00.000Z' };
    const item = inquiryFollowUpItem('t', payload);
    const run = (lead: any, now = '2026-12-20T03:00:00Z') => {
      const messages = { send: jest.fn().mockResolvedValue({ status: 'queued', sendId: 's', recipients: 1 }) };
      const ddb = { getSystemClient: () => ({}) as any, getItem: jest.fn().mockResolvedValue(lead) };
      return { messages, h: new InquiryFollowUpHandler(ddb as any, messages as any, () => new Date(now)) };
    };
    flags({ acadInquiryReminders: 'on' });
    const ok = run(inquiry({ nextFollowUpOn: '2026-12-20', assignedStaffId: STAFF }));
    expect(await ok.h.handle(item)).toBe('reminded');
    expect(ok.messages.send.mock.calls[0][1]).toMatchObject({ source: 'inquiries.follow_up', dedupeKey: `${INQ}:2026-12-20`, recipients: [`staff:${STAFF}`], channels: ['in_app'] });
    expect(ok.messages.send.mock.calls[0][1].body).not.toMatch(/Sita|9800000001|Shrestha/);

    await expect(run(inquiry({ nextFollowUpOn: '2026-12-20', assignedStaffId: STAFF }), '2026-12-20T01:00:00Z').h.handle(item)).rejects.toThrow('not yet');
    for (const lead of [inquiry({ nextFollowUpOn: '2026-12-21', assignedStaffId: STAFF }), inquiry({ nextFollowUpOn: '2026-12-20', stage: 'lost', assignedStaffId: STAFF }), inquiry({ nextFollowUpOn: '2026-12-20' }), null]) {
      const r = run(lead);
      expect(await r.h.handle(item)).toBe('skipped');
      expect(r.messages.send).not.toHaveBeenCalled();
    }
    flags({});
    expect(await run(inquiry({ nextFollowUpOn: '2026-12-20', assignedStaffId: STAFF })).h.handle(item)).toBe('skipped');
  });
});

describe('#1938 public inquiry link', () => {
  const TOKEN = 'A'.repeat(43);
  const ON = { acadInquiries: 'on', acadInquiryPublicLink: 'on' };
  const tokenRow = (over: Record<string, unknown> = {}) => ({ tenantId: INQLINK_PARTITION, entityKey: `TOKEN#${hashToken(TOKEN)}`, entityType: 'INQUIRY_LINK_TOKEN', linkTenantId: 't', schoolId: SCHOOL, schoolName: 'Scoggins', grades: ['1', '2', '3'], createdAt: 'x', ...over });
  const body = { child: { givenName: 'Aarav', familyName: 'Shrestha' }, gradeSought: '3', guardian: { name: 'Sita', phone: '980-000-0001' }, elapsedMs: 20_000 };

  function build(rows: Record<string, any>, opts: { counts?: [number, number, number]; open?: unknown[]; school?: any; scope?: any; identity?: Record<string, any> } = {}) {
    let n = 0;
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({ tenant: true }),
      getSystemClient: jest.fn().mockReturnValue({ system: true }),
      getTableName: jest.fn().mockReturnValue('edforge-academics-basic'),
      getItem: jest.fn(async (_c: unknown, pk: string, key: string) => rows[`${pk}|${key}`] ?? null),
      putItem: jest.fn().mockResolvedValue(undefined),
      updateItem: jest.fn().mockResolvedValue(undefined),
      atomicIncrement: jest.fn(async () => (opts.counts ?? [1, 1, 1])[n++ % 3]),
      query: jest.fn().mockResolvedValue({ items: opts.open ?? [], hasMore: false }),
    };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue(opts.scope ?? { type: 'school' }) };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    const identity: any = { getSchool: jest.fn().mockResolvedValue(opts.school === undefined ? { name: 'Scoggins', enabledGradeLevels: ['1', '2'], status: 'active' } : opts.school) };
    const svc = new InquiryPublicLinkService(ddb, scope, audit, identity);
    const identityRows = { [`SCHOOL#${SCHOOL}`]: { status: 'active' }, METADATA: { status: 'active' }, ...opts.identity };
    svc.identityRead = jest.fn(async (_t: string, key: string) => identityRows[key]);
    return { svc, ddb, audit, identity };
  }

  it('makes a link storing only the hash, rotates it and revokes it; flag off or a class-only caller is refused', async () => {
    flags(ON);
    const { svc, ddb, audit } = build({});
    const made = await svc.createOrRotate(SCHOOL, ctx);
    expect(made.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.path).toBe(`/public-inquiries/${made.token}`);
    const stored = ddb.putItem.mock.calls[0][1];
    expect(stored).toMatchObject({ tenantId: INQLINK_PARTITION, entityKey: `TOKEN#${hashToken(made.token)}`, linkTenantId: 't', schoolName: 'Scoggins', grades: ['1', '2'] });
    expect(JSON.stringify(ddb.putItem.mock.calls)).not.toContain(made.token);
    expect(audit.commit.mock.calls[0][3][0].action).toBe('INQUIRY_LINK_CREATED');

    const live = { tenantId: 't', entityKey: `INQUIRY_LINK#${SCHOOL}`, entityType: 'INQUIRY_LINK', schoolId: SCHOOL, tokenHash: 'old', grades: [], createdAt: 'c', createdBy: 'u' };
    const rot = build({ [`t|INQUIRY_LINK#${SCHOOL}`]: live });
    await rot.svc.createOrRotate(SCHOOL, ctx);
    expect(rot.ddb.updateItem).toHaveBeenCalledWith({ system: true }, INQLINK_PARTITION, 'TOKEN#old', 'SET revokedAt = :now', expect.any(Object));
    expect(rot.audit.commit.mock.calls[0][3][0].action).toBe('INQUIRY_LINK_ROTATED');
    expect(rot.audit.commit.mock.calls[0][2][0].Put.Item).toMatchObject({ createdAt: 'c', lastRotatedAt: expect.any(String) });
    expect(await rot.svc.status(SCHOOL, ctx)).toMatchObject({ active: true, createdAt: 'c' });
    await rot.svc.revoke(SCHOOL, ctx);
    expect(rot.audit.commit.mock.calls[1][3][0].action).toBe('INQUIRY_LINK_REVOKED');

    expect(await code(build({}, { school: { name: 'x', status: 'archived' } }).svc.createOrRotate(SCHOOL, ctx))).toBe('SCHOOL_NOT_FOUND');
    expect(await code(build({}, { scope: { type: 'section' } }).svc.status(SCHOOL, ctx))).toBe('INQUIRY_SCHOOL_ONLY');
    flags({ acadInquiries: 'on' });
    expect(await code(build({}).svc.status(SCHOOL, ctx))).toBe('INQUIRY_PUBLIC_LINK_DISABLED');
  });

  it('gives the form the school head: the letterhead first, else the school record, and nothing it does not have', async () => {
    flags(ON);
    const key = `${INQLINK_PARTITION}|TOKEN#${hashToken(TOKEN)}`;
    const formWith = (school: Record<string, unknown>, regional?: Record<string, unknown>) => build({ [key]: tokenRow() }, { identity: { [`SCHOOL#${SCHOOL}`]: { status: 'active', ...school }, 'SETTINGS#WORKSPACE': { regional } } }).svc.form(TOKEN);
    const base = { schoolName: 'Scoggins', grades: ['1', '2', '3'] };
    expect(await formWith({ phone: '111', address: { street1: '4 Mill Road', city: 'Ashford', state: 'OH' }, calendarSystem: 'bikram_sambat' }, { defaultCalendarSystem: 'gregorian' }))
      .toEqual({ ...base, addressLines: ['4 Mill Road', 'Ashford', 'OH'], phone: '111', calendarSystem: 'gregorian' });
    expect(await formWith({ phone: '111', address: { street1: 'x' }, branding: { addressLines: ['Ward 4, Sample Town'], phone: '222', colorPalette: { primary: '#1D4ED8', accent: '#000000' } } }))
      .toEqual({ ...base, addressLines: ['Ward 4, Sample Town'], phone: '222', color: '#1D4ED8' });
    expect(await formWith({})).toEqual(base);
  });

  it('answers the form only for a live token with both flags on, the same null otherwise', async () => {
    flags(ON);
    const key = `${INQLINK_PARTITION}|TOKEN#${hashToken(TOKEN)}`;
    expect(await build({ [key]: tokenRow() }).svc.form(TOKEN)).toEqual({ schoolName: 'Scoggins', grades: ['1', '2', '3'] });
    expect(await build({ [key]: tokenRow({ revokedAt: 'r' }) }).svc.form(TOKEN)).toBeNull();
    expect(await build({}).svc.form(TOKEN)).toBeNull();
    const bad = build({ [key]: tokenRow() });
    expect(await bad.svc.form('short')).toBeNull();
    expect(bad.ddb.getItem).not.toHaveBeenCalled();
    flags({ acadInquiries: 'on' });
    expect(await build({ [key]: tokenRow() }).svc.form(TOKEN)).toBeNull();
  });

  it('a school archived or gone after the link was made, or a deprovisioned tenant, reads as not found', async () => {
    flags(ON);
    const key = `${INQLINK_PARTITION}|TOKEN#${hashToken(TOKEN)}`;
    const live = build({ [key]: tokenRow() });
    expect(await live.svc.form(TOKEN)).not.toBeNull();
    expect(live.svc.identityRead).toHaveBeenCalledWith('t', `SCHOOL#${SCHOOL}`);
    for (const identity of [{ [`SCHOOL#${SCHOOL}`]: { status: 'archived' } }, { [`SCHOOL#${SCHOOL}`]: { status: 'active', archivedAt: '2026-12-01' } }, { [`SCHOOL#${SCHOOL}`]: undefined }, { METADATA: undefined }]) {
      const b = build({ [key]: tokenRow() }, { identity });
      expect(await b.svc.form(TOKEN)).toBeNull();
      expect(await b.svc.submit(TOKEN, body, 'ip')).toBe('not-found');
      expect(b.ddb.atomicIncrement).not.toHaveBeenCalled();
      expect(b.audit.commit).not.toHaveBeenCalled();
    }
    const down = build({ [key]: tokenRow() });
    down.svc.identityRead = jest.fn().mockRejectedValue(new Error('ddb down'));
    await expect(down.svc.form(TOKEN)).rejects.toThrow('ddb down');
  });

  it('a website inquiry is in Call back today and followUpsDue on the school day, with a reminder when reminders are on', async () => {
    const key = `${INQLINK_PARTITION}|TOKEN#${hashToken(TOKEN)}`;
    const identity = { 'SETTINGS#WORKSPACE': { regional: { defaultTimezone: 'America/Chicago' } } };
    const now = new Date('2026-12-22T03:00:00Z');
    flags({ ...ON, acadInquiryReminders: 'on' });
    const on = build({ [key]: tokenRow() }, { identity });
    await on.svc.submit(TOKEN, body, 'ip', now);
    const items = on.audit.commit.mock.calls[0][2];
    expect(items[0].Put.Item.nextFollowUpOn).toBe('2026-12-21');
    expect(items[2].Put.Item).toMatchObject({ kind: INQUIRY_FOLLOW_UP, payload: { followUpOn: '2026-12-21', dueAt: '2026-12-21T14:00:00.000Z' } });

    jest.useFakeTimers({ now, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const desk = new InquiriesService(
      { getClient: jest.fn(), query: jest.fn().mockResolvedValue({ items: [items[0].Put.Item] }) } as any,
      { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }) } as any,
      {} as any,
      { getTenantTimezone: jest.fn().mockResolvedValue('America/Chicago') } as any,
      {} as any,
    );
    expect((await desk.list({ schoolId: SCHOOL, due: 'true', source: 'website' }, ctx)).items).toHaveLength(1);
    expect((await desk.summary(SCHOOL, ctx)).followUpsDue).toBe(1);

    flags(ON);
    const off = build({ [key]: tokenRow() }, { identity });
    await off.svc.submit(TOKEN, body, 'ip', now);
    expect(off.audit.commit.mock.calls[0][2]).toHaveLength(2);
  });

  it('records a website inquiry under the system actor, joins a likely duplicate, drops bots quietly and limits per caller and link', async () => {
    flags(ON);
    const key = `${INQLINK_PARTITION}|TOKEN#${hashToken(TOKEN)}`;
    const ok = build({ [key]: tokenRow() });
    expect(await ok.svc.submit(TOKEN, body, '203.0.113.9')).toBe('accepted');
    const [client, context, items, events] = ok.audit.commit.mock.calls[0];
    expect(client).toEqual({ system: true });
    expect(context).toMatchObject({ tenantId: 't', userId: PUBLIC_FORM_ACTOR, jwtToken: '' });
    expect(items[0].Put.Item).toMatchObject({ tenantId: 't', source: 'website', stage: 'inquiry', guardian: { phone: '9800000001' }, createdBy: PUBLIC_FORM_ACTOR });
    expect(items[0].Put.Item.nextFollowUpOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(items[1].Put.Item).toMatchObject({ entityType: 'INQUIRY_ACTIVITY', kind: 'message' });
    expect(events[0]).toMatchObject({ action: 'INQUIRY_CREATED', after: { source: 'website' } });
    expect(JSON.stringify(ok.ddb.atomicIncrement.mock.calls)).not.toContain('203.0.113.9');

    // Q65: school timezone (e.g. Asia/Kathmandu at 20:00Z = next day locally) drives default nextFollowUpOn.
    const ktm = build({ [key]: tokenRow() }, { identity: { 'SETTINGS#WORKSPACE': { regional: { defaultTimezone: 'Asia/Kathmandu' } } } });
    expect(await ktm.svc.submit(TOKEN, body, '203.0.113.10', new Date('2026-12-21T20:00:00Z'))).toBe('accepted');
    expect(ktm.audit.commit.mock.calls[0][2][0].Put.Item.nextFollowUpOn).toBe('2026-12-22');

    const dup = build({ [key]: tokenRow() }, { open: [inquiry({ guardian: { name: 'S', phone: '+9779800000001' } })] });
    expect(await dup.svc.submit(TOKEN, { ...body, note: 'Any bus from Baneshwor?' }, 'ip')).toBe('accepted');
    const dupItems = dup.audit.commit.mock.calls[0][2];
    expect(dupItems[0].Put.Item.note).toContain('Baneshwor');
    expect(dupItems[1].Update.Key.entityKey).toBe(InquiryKeys.inquiry(SCHOOL, INQ));

    for (const bot of [{ ...body, website: 'http://spam' }, { ...body, elapsedMs: 500 }]) {
      const b = build({ [key]: tokenRow() });
      expect(await b.svc.submit(TOKEN, bot, 'ip')).toBe('accepted');
      expect(b.audit.commit).not.toHaveBeenCalled();
    }
    expect(await build({ [key]: tokenRow() }, { counts: [1, 1, 6] }).svc.submit(TOKEN, body, 'ip')).toBe('limited');
    expect(await build({ [key]: tokenRow() }, { counts: [61, 1, 1] }).svc.submit(TOKEN, body, 'ip')).toBe('limited');
    expect(await build({ [key]: tokenRow() }, { counts: [1, 121, 1] }).svc.submit(TOKEN, body, 'ip')).toBe('limited');
    expect(await build({ [key]: tokenRow() }).svc.submit(TOKEN, { ...body, guardian: { name: 'S', phone: 'abcdefg' } }, 'ip')).toBe('bad-phone');
    const none = build({});
    expect(await none.svc.submit(TOKEN, body, 'ip')).toBe('not-found');
    expect(none.ddb.atomicIncrement).not.toHaveBeenCalled();
    expect(publicInquirySubmitSchema.safeParse({ ...body, source: 'x' }).success).toBe(false);
  });

  it('both public handlers carry @PublicRoute so the token-derived guards skip them', () => {
    for (const m of ['form', 'submit']) expect(Reflect.getMetadata(PUBLIC_ROUTE_KEY, PublicInquiriesController.prototype[m])).toBe(true);
  });

  it('the public controller answers by hand: bare 404, 400 fields, 429, 202, no-store', async () => {
    const res = () => { const r: any = { headers: {} as Record<string, string> }; r.setHeader = (k: string, v: string) => { r.headers[k] = v; }; r.status = (s: number) => { r.code = s; return r; }; r.json = (b: unknown) => { r.body = b; return r; }; return r; };
    const req = { headers: {}, socket: { remoteAddress: '10.0.0.1' } } as any;
    const link: any = { form: jest.fn().mockResolvedValue(null), submit: jest.fn() };
    const c = new PublicInquiriesController(link);
    let r = res();
    await c.form(TOKEN, r);
    expect([r.code, r.body.errorCode, r.headers['Cache-Control']]).toEqual([404, 'NOT_FOUND', 'no-store']);
    r = res();
    await c.submit(TOKEN, { child: {} }, req, r);
    expect(r.code).toBe(404);
    link.form.mockResolvedValue({ schoolName: 'S', grades: [] });
    r = res();
    await c.submit(TOKEN, { child: {} }, req, r);
    expect([r.code, r.body.meta.fields]).toEqual([400, expect.arrayContaining(['child.givenName', 'gradeSought', 'guardian'])]);
    for (const [outcome, status] of [['limited', 429], ['accepted', 202], ['not-found', 404], ['bad-phone', 400]] as const) {
      link.submit.mockResolvedValueOnce(outcome);
      r = res();
      await c.submit(TOKEN, body, req, r);
      expect(r.code).toBe(status);
    }
    expect(link.submit).toHaveBeenLastCalledWith(TOKEN, expect.objectContaining({ gradeSought: '3' }), '10.0.0.1');
    link.submit.mockRejectedValueOnce(new Error('ddb down'));
    r = res();
    await c.submit(TOKEN, body, req, r);
    expect(r.code).toBe(503);
    r = res();
    await c.submit(TOKEN, body, { headers: { 'content-length': '9000' } } as any, r);
    expect(r.code).toBe(413);
  });
});

describe('the list is paged when asked (#2584)', () => {
  const rows = ['2026-12-01', '2026-12-03', '2026-12-02', '2026-12-03', '2026-12-04'].map((day, n) =>
    inquiry({ inquiryId: `id-${n}`, createdAt: `${day}T00:00:00Z`, nextFollowUpOn: day, entityKey: `k${n}` }));

  function build(items: Inquiry[]) {
    flags({ acadInquiries: 'on' });
    const ddb: any = { getClient: jest.fn().mockResolvedValue({}), query: jest.fn(async () => ({ items, hasMore: false })) };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: 'Principal' }) };
    const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
    return new InquiriesService(ddb, scope, {} as any, identity, {} as any);
  }
  const walk = async (service: InquiriesService, extra: Record<string, unknown> = {}) => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.list({ schoolId: SCHOOL, limit: 2, cursor, ...extra } as any, ctx);
      seen.push(...page.items.map((i) => i.inquiryId));
      cursor = page.lastEvaluatedKey;
      expect(page.hasMore).toBe(!!cursor);
    } while (cursor);
    return seen;
  };

  it('without limit or cursor the answer is the whole list and nothing else', async () => {
    const res = await build([...rows]).list({ schoolId: SCHOOL } as any, ctx);
    expect(Object.keys(res)).toEqual(['items']);
    expect(res.items.map((i) => i.inquiryId)).toEqual(['id-4', 'id-3', 'id-1', 'id-2', 'id-0']);
  });

  it('pages give every row once, in the same order, newest or due first', async () => {
    expect(await walk(build([...rows]))).toEqual(['id-4', 'id-3', 'id-1', 'id-2', 'id-0']);
    expect(await walk(build([...rows]), { due: 'true' })).toEqual(['id-0', 'id-2', 'id-1', 'id-3', 'id-4']);
  });

  it('an inquiry added between pages does not repeat a row', async () => {
    const items = [...rows];
    const service = build(items);
    const first = await service.list({ schoolId: SCHOOL, limit: 2 } as any, ctx);
    items.push(inquiry({ inquiryId: 'new', createdAt: '2026-12-09T00:00:00Z', entityKey: 'kn' }));
    const second = await service.list({ schoolId: SCHOOL, limit: 2, cursor: first.lastEvaluatedKey } as any, ctx);
    expect(second.items.map((i) => i.inquiryId)).toEqual(['id-1', 'id-2']);
  });

  it('a cursor this list did not give out answers 400, and the limit is bounded', async () => {
    await expect(build([...rows]).list({ schoolId: SCHOOL, cursor: 'nonsense' } as any, ctx)).rejects.toMatchObject({ status: 400 });
    expect(inquiryListQuerySchema.safeParse({ schoolId: SCHOOL, limit: '25' }).success).toBe(true);
    expect(inquiryListQuerySchema.safeParse({ schoolId: SCHOOL, limit: '101' }).success).toBe(false);
  });
});
