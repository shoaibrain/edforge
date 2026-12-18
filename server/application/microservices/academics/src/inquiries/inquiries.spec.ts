/**
 * #1938 (C7, slice 1) — inquiry rules and the service's writes against a mocked table.
 */
import { InquiryKeys, likelyDuplicates, normalisePhone, phoneMatchKey, stageChangeProblem } from './inquiry-rules';
import { addInquiryActivitySchema, createInquirySchema, updateInquirySchema } from '@aibrains/shared-types';
import { InquiriesService, type Inquiry } from './inquiries.service';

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
    expect(updateInquirySchema.safeParse({ stage: 'lost', lostReason: 'chose another school', version: 1 }).success).toBe(true);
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
    };
    const admissions: any = { admit: jest.fn().mockResolvedValue(opts.admitResult ?? { studentId: STUDENT, studentNumber: 'S-1', enrollmentId: 'en-1', outcome: 'admitted' }) };
    return { service: new InquiriesService(ddb, scope, audit, identity, admissions), ddb, audit, admissions };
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
    const r = await service.update(SCHOOL, INQ, { stage: 'lost', lostReason: 'Moved away', nextFollowUpOn: null, version: 3 }, ctx);
    expect(r).toMatchObject({ stage: 'lost', lostReason: 'Moved away', version: 4 });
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
      inquiry({ inquiryId: 'today', nextFollowUpOn: '2026-12-17', stage: 'visit' }),
      inquiry({ inquiryId: 'later', nextFollowUpOn: '2026-12-18' }),
      inquiry({ inquiryId: 'lost', nextFollowUpOn: '2026-12-01', stage: 'lost' }),
      inquiry({ inquiryId: 'won', stage: 'admitted' }),
    ];
    const { service } = build({}, { queryItems: items });
    expect((await service.list({ schoolId: SCHOOL, due: 'true' }, ctx)).items.map((i) => i.inquiryId)).toEqual(['late', 'today']);
    expect((await service.list({ schoolId: SCHOOL, stage: 'visit' }, ctx)).items.map((i) => i.inquiryId)).toEqual(['today']);
    const s = await service.summary(SCHOOL, ctx);
    expect(s).toMatchObject({ total: 5, followUpsDue: 2, conversionRate: 0.5 });
    expect(s.byStage).toMatchObject({ inquiry: 2, visit: 1, admitted: 1, lost: 1, test: 0 });
    expect(s.bySource).toMatchObject({ walk_in: 4, phone: 1, referral: 0 });
  });

  it('admit runs the one-call admission keyed by the inquiry, then marks the lead admitted', async () => {
    flags({ acadInquiries: 'on' });
    const { service, audit, admissions } = build({ [InquiryKeys.inquiry(SCHOOL, INQ)]: inquiry({ stage: 'offer', nextFollowUpOn: '2026-12-20' }) });
    const r = await service.admit(SCHOOL, INQ, { academicYearId: YEAR, admission }, ctx);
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

  it('admit body is either the full admission or fromLead, not both and not neither', async () => {
    const { admitInquirySchema } = await import('@aibrains/shared-types');
    expect(admitInquirySchema.safeParse({ academicYearId: YEAR }).success).toBe(false);
    expect(admitInquirySchema.safeParse({ academicYearId: YEAR, fromLead: { enrollmentDate: '2027-04-14' }, admission: { enrollment: { gradeLevel: '3', enrollmentDate: '2027-04-14' }, reEnrollStudentId: STUDENT } }).success).toBe(false);
    expect(admitInquirySchema.safeParse({ academicYearId: YEAR, fromLead: { enrollmentDate: '2027-04-14' } }).success).toBe(true);
  });
});
