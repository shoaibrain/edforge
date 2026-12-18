/**
 * #1777 / #2200 Q16 — a student uploads only their own profile photo, and only
 * when the school turned the setting on and the student is 13 to 18 on the
 * school's local date. Everything unreadable refuses.
 */
import { SCHOOL } from '../../../../test/access-harness';
import { StudentSelfPhotoService, schoolToday } from './student-self-photo.service';

const STUDENT = 'cccccccc-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'u-1', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
beforeEach(() => flags({ acadStudentDocuments: 'on' }));
afterEach(() => { jest.useRealTimers(); delete process.env.CORE_FLAGS_JSON; });

const body = { documentType: 'photo', fileName: 'me.jpg', fileType: 'image/jpeg', fileSize: 1000 } as any;

function build(o: { role?: string; inScope?: boolean; dob?: string | undefined; enabled?: boolean | undefined; config?: 'ok' | 'null' | 'throws'; student?: any; tz?: string | null | 'throws' } = {}) {
  const { role = 'Student', inScope = true, config = 'ok', tz = 'Asia/Kathmandu' } = o;
  const dob = 'dob' in o ? o.dob : '2011-06-01';
  const enabled = 'enabled' in o ? o.enabled : true;
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue('student' in o ? o.student : { schoolId: SCHOOL, dateOfBirth: dob }),
  };
  const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role }), checkStudentInScope: jest.fn().mockResolvedValue(inScope) };
  const identity: any = {
    getTenantTimezone: tz === 'throws' ? jest.fn().mockRejectedValue(new Error('down')) : jest.fn().mockResolvedValue(tz),
    getSchoolConfiguration: config === 'throws' ? jest.fn().mockRejectedValue(new Error('down')) : jest.fn().mockResolvedValue(config === 'null' ? null : { features: { studentSelfPhotoUpload: enabled } }),
  };
  const documents: any = { addOwnPhoto: jest.fn().mockResolvedValue({ document: { documentId: 'd' } }), completeOwnPhoto: jest.fn().mockResolvedValue({ documentId: 'd' }) };
  return { service: new StudentSelfPhotoService(ddb, scope, identity, documents), documents, identity };
}

describe('StudentSelfPhotoService', () => {
  beforeEach(() => { jest.useFakeTimers().setSystemTime(new Date('2026-12-17T12:00:00Z')); });

  it('lets a 15-year-old student add and complete their own photo when the school allows it', async () => {
    const { service, documents } = build();
    expect(await code(service.add(SCHOOL, STUDENT, body, ctx))).toBe('ok');
    expect(await code(service.complete(SCHOOL, STUDENT, 'd', ctx))).toBe('ok');
    expect(documents.addOwnPhoto).toHaveBeenCalledTimes(1);
    expect(documents.completeOwnPhoto).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['12 years old', { dob: '2014-12-18' }],
    ['19 years old', { dob: '2007-12-16' }],
    ['no birth date', { dob: undefined }],
    ['setting off', { enabled: false }],
    ['setting missing', { enabled: undefined }],
    ['school configuration unreadable', { config: 'throws' as const }],
    ['school configuration missing', { config: 'null' as const }],
    ['tenant time zone unreadable', { tz: null }],
    ['tenant time zone lookup failing', { tz: 'throws' as const }],
    ['tenant time zone not a real zone', { tz: 'Nope/Zone' }],
  ])('refuses: %s', async (_n, o) => {
    const { service, documents } = build(o as any);
    expect(await code(service.add(SCHOOL, STUDENT, body, ctx))).toBe('STUDENT_SELF_PHOTO_NOT_ALLOWED');
    expect(await code(service.complete(SCHOOL, STUDENT, 'd', ctx))).toBe('STUDENT_SELF_PHOTO_NOT_ALLOWED');
    expect(documents.addOwnPhoto).not.toHaveBeenCalled();
  });

  it('13th and 18th birthdays count on the school local date', async () => {
    expect(await code(build({ dob: '2013-12-17' }).service.add(SCHOOL, STUDENT, body, ctx))).toBe('ok');
    expect(await code(build({ dob: '2008-12-17' }).service.add(SCHOOL, STUDENT, body, ctx))).toBe('ok');
    expect(await code(build({ dob: '2007-12-17' }).service.add(SCHOOL, STUDENT, body, ctx))).toBe('STUDENT_SELF_PHOTO_NOT_ALLOWED');
  });

  it('the age is counted on the tenant local date, not UTC (turns 19 in Kathmandu before it does in UTC)', async () => {
    jest.setSystemTime(new Date('2026-12-17T19:00:00Z'));
    expect(await code(build({ dob: '2007-12-18' }).service.add(SCHOOL, STUDENT, body, ctx))).toBe('STUDENT_SELF_PHOTO_NOT_ALLOWED');
    expect(await code(build({ dob: '2007-12-18', tz: 'UTC' }).service.add(SCHOOL, STUDENT, body, ctx))).toBe('ok');
  });

  it.each(['Parent', 'Teacher', 'Principal', 'TenantAdmin'])('is not the way for a %s', async (role) => {
    const { service } = build({ role });
    expect(await code(service.add(SCHOOL, STUDENT, body, ctx))).toBe('STUDENT_SELF_PHOTO_NOT_ALLOWED');
  });

  it('a student cannot act for another student', async () => {
    const { service, documents } = build({ inScope: false });
    expect(await code(service.add(SCHOOL, STUDENT, body, ctx))).toBe('STUDENT_SELF_PHOTO_NOT_ALLOWED');
    expect(documents.addOwnPhoto).not.toHaveBeenCalled();
  });

  it('a missing student record is not found', async () => {
    const { service } = build({ student: null });
    expect(await code(service.add(SCHOOL, STUDENT, body, ctx))).toBe('STUDENT_NOT_FOUND');
  });

  it('refuses while student documents are off', async () => {
    flags({});
    expect(await code(build().service.add(SCHOOL, STUDENT, body, ctx))).toBe('STUDENT_DOCUMENTS_DISABLED');
  });
});

describe('schoolToday', () => {
  it('uses the tenant time zone; an invalid zone gives nothing', () => {
    const t = new Date('2026-12-17T20:00:00Z');
    expect(schoolToday(t, 'Asia/Kathmandu')).toBe('2026-12-18');
    expect(schoolToday(t, 'UTC')).toBe('2026-12-17');
    expect(schoolToday(t, 'Nope/Zone')).toBeUndefined();
  });
});
