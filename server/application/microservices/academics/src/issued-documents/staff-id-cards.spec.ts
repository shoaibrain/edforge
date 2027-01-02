/**
 * #1777 — staff ID cards: who may print, the active staff through identity,
 * choosing staff, photos through identity's read, and the audit row first.
 */
import 'reflect-metadata';
import { staffIdCardsQuerySchema } from '@aibrains/shared-types';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { StaffIdCardsService, designationOf, printedStaffNumber } from './staff-id-cards.service';
import { StaffIdCardsController } from './id-cards.controller';
import { IssuedDocumentsService } from './issued-documents.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const T1 = 'eeeeeeee-0000-4000-8000-000000000001';
const T2 = 'eeeeeeee-0000-4000-8000-000000000002';
const ctx = { tenantId: 't', userId: 'u-1', jwtToken: 'j', role: 'User' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

describe('staff ID card helpers', () => {
  it('the query takes staff ids, a role and the layout', () => {
    expect(staffIdCardsQuerySchema.parse({ schoolId: SCHOOL, staff: T1, role: 'teacher' })).toMatchObject({ staff: [T1], role: 'teacher', layout: 'sheet' });
    expect(staffIdCardsQuerySchema.safeParse({ schoolId: SCHOOL, role: 'janitor' }).success).toBe(false);
  });

  it('the route asks for teachers:view', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, StaffIdCardsController.prototype.getStaffIdCards)).toEqual({ resource: 'teachers', action: 'view' });
  });

  it('designation is the title, else the role in words', () => {
    expect(designationOf({ role: 'vice_principal' })).toBe('Vice principal');
    expect(designationOf({ role: 'teacher', title: ' Head of Science ' })).toBe('Head of Science');
  });
});

describe('StaffIdCardsService', () => {
  function build(opts: { role?: string; staff?: any[]; pages?: any[][] } = {}) {
    const staff = opts.staff ?? [
      { staffId: T2, firstName: 'Sita', lastSurname: 'Sharma', role: 'teacher', employmentStatus: 'active', staffUniqueId: 'EMP-2', photoVersion: 'v1' },
      { staffId: T1, firstName: 'Anil', lastSurname: 'KC', role: 'librarian', employmentStatus: 'active', staffUniqueId: 'EMP-1' },
      { staffId: 'gone', firstName: 'Old', lastSurname: 'Hand', role: 'teacher', employmentStatus: 'retired' },
    ];
    const pages = opts.pages ?? [staff];
    const ddb: any = { getClient: jest.fn().mockResolvedValue({}) };
    const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: opts.role ?? 'Principal' }) };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    const identity: any = {
      getSchoolStaff: jest.fn(async (_s: string, _c: unknown, f: { cursor?: string }) => {
        const i = f.cursor ? Number(f.cursor) : 0;
        return { items: pages[i], hasMore: i + 1 < pages.length, lastEvaluatedKey: i + 1 < pages.length ? String(i + 1) : undefined };
      }),
      getStaffPhoto: jest.fn().mockResolvedValue(PNG),
      getBranding: jest.fn().mockResolvedValue({ branding: { formalName: 'Sample School' }, urls: {} }),
      getCurrentTemplate: jest.fn().mockRejectedValue(new Error('none')),
      getSchool: jest.fn().mockResolvedValue({ name: 'Sample School' }),
      getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
      getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'y1', isCurrent: true, endDate: '2027-04-13' }]),
    };
    const issued = new IssuedDocumentsService(ddb, scope, {} as any, audit, identity, { docVerifyOn: async () => false, setStatus: async () => undefined } as any, {} as any, {} as never);
    const checks: any = { issue: jest.fn(async () => new Map()) };
    return { svc: new StaffIdCardsService(ddb, scope, audit, identity, issued, checks), identity, audit, checks };
  }
  const q = (over: Record<string, unknown> = {}) => staffIdCardsQuerySchema.parse({ schoolId: SCHOOL, ...over });

  it('is refused while acadIdCards is off and for roles outside the school administration', async () => {
    expect(await code(build().svc.render(q(), ctx))).toBe('ID_CARDS_DISABLED');
    flags({ acadIdCards: 'enforce' });
    expect(await code(build({ role: 'Teacher' }).svc.render(q(), ctx))).toBe('ID_CARDS_FORBIDDEN');
  });

  it('prints nothing and cancels nothing when the school year cannot be read', async () => {
    flags({ acadIdCards: 'enforce' });
    const { svc, identity, checks } = build();
    identity.getAcademicYears.mockRejectedValue(new Error('down'));
    expect(await code(svc.render(q({ staff: T1 }), ctx))).toBe('CARD_EXPIRY_UNAVAILABLE');
    expect(checks.issue).not.toHaveBeenCalled();
  });

  it('gives each card a check code, keyed by the staff member, and cancels only chosen lost cards', async () => {
    flags({ acadIdCards: 'enforce' });
    const { svc, checks } = build();
    await svc.render(q({ staff: T1 }), ctx, true);
    expect(checks.issue.mock.calls[0][1]).toEqual([{ holderId: T1, firstName: 'Anil', lastName: 'KC' }]);
    expect(checks.issue.mock.calls[0][2]).toMatchObject({ kind: 'staff_id_card', replace: true, scope: SCHOOL, validUntil: '2027-04-13' });
    expect(await code(svc.render(q({}), ctx, true))).toBe('REPLACE_NEEDS_CHOICE');
  });

  it('never prints an internal id as the staff number', () => {
    expect(printedStaffNumber({ staffUniqueId: 'EMP-2' })).toBe('EMP-2');
    expect(printedStaffNumber({ staffUniqueId: 'f1933d4a-0091-7052-3044-e5e98a1b2c3d' })).toBeUndefined();
  });

  it('prints the active staff by name, audits before reading photos, and reads photos through identity on the caller token', async () => {
    flags({ acadIdCards: 'enforce' });
    const { svc, identity, audit } = build({ pages: [[
      { staffId: T2, firstName: 'Sita', lastSurname: 'Sharma', role: 'teacher', employmentStatus: 'active', photoVersion: 'v1' },
    ], [
      { staffId: T1, firstName: 'Anil', lastSurname: 'KC', role: 'librarian', employmentStatus: 'active' },
      { staffId: 'gone', firstName: 'Old', lastSurname: 'Hand', employmentStatus: 'retired' },
    ]] });
    const order: string[] = [];
    audit.commit.mockImplementation(async () => { order.push('audit'); return 'committed'; });
    identity.getStaffPhoto.mockImplementation(async () => { order.push('photo'); return PNG; });
    const out = await svc.render(q({ role: 'teacher' }), ctx);
    expect(out.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(identity.getSchoolStaff).toHaveBeenCalledWith(SCHOOL, ctx, expect.objectContaining({ role: 'teacher', employmentStatus: 'active', limit: 100 }));
    expect(identity.getSchoolStaff).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['audit', 'photo']);
    expect(identity.getStaffPhoto).toHaveBeenCalledWith(T2, 'v1', ctx);
    expect(audit.commit.mock.calls[0][3][0]).toMatchObject({ action: 'STAFF_ID_CARDS_PRINTED', target: { type: 'school', id: SCHOOL }, after: { staffIds: [T1, T2], layout: 'sheet' } });
  }, 30_000);

  it('prints only the chosen staff, refuses one not active at the school, and a refused or non-image photo prints the box', async () => {
    flags({ acadIdCards: 'enforce' });
    const b = build();
    b.identity.getStaffPhoto.mockResolvedValueOnce(Buffer.from('RIFF....WEBP'));
    await b.svc.render(q({ staff: T2, layout: 'single' }), ctx);
    expect(b.audit.commit.mock.calls[0][3][0].after).toEqual({ staffIds: [T2], layout: 'single' });
    expect(await code(build().svc.render(q({ staff: `${T1},eeeeeeee-0000-4000-8000-000000000009` }), ctx))).toBe('STAFF_NOT_AT_SCHOOL');
    expect(await code(build({ staff: [] }).svc.render(q(), ctx))).toBe('NO_STAFF_TO_PRINT');
  }, 30_000);

  it('refuses rather than print a partial list when the staff list runs past 20 pages', async () => {
    flags({ acadIdCards: 'enforce' });
    const page = [{ staffId: T1, firstName: 'Anil', lastSurname: 'KC', role: 'teacher', employmentStatus: 'active' }];
    const { svc, identity } = build({ pages: Array.from({ length: 21 }, () => page) });
    expect(await code(svc.render(q(), ctx))).toBe('STAFF_LIST_TOO_LONG');
    expect(identity.getSchoolStaff).toHaveBeenCalledTimes(20);
  });
});
