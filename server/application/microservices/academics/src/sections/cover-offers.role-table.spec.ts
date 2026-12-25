/**
 * #2392 — who may read, offer, accept and withdraw cover, through the routes'
 * PermissionGuard and the service's own leader check, both on identity's real
 * role logic (access harness).
 */
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { RequestContext } from '../common/entities';
import { CoverOffersController } from './cover-offers.controller';
import { CoverOffersService } from './cover-offers.service';
import { encodeOfferId } from './cover-offer.entity';

const SECTION = 'eeeeeeee-0000-4000-8000-000000000001';
const TODAY = '2026-12-23';

const leadersOnly = {
  TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 403,
  Accountant: 403, Staff: 403, Counselor: 403, Nurse: 403, Parent: 403, Student: 403,
  NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
};
const schedulingView = {
  TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow',
  Accountant: 403, Staff: 'allow', Counselor: 'allow', Nurse: 403, Parent: 403, Student: 403,
  NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
};

/** The service over the harness's real permission check; every other source is a stub. */
function serviceOn(h: ReturnType<typeof createAccessHarness>) {
  const rows = new Map<string, any>();
  const table = {
    getClient: async () => ({}),
    getTableName: () => 'academics',
    getItem: async (_c: unknown, _t: string, key: string) => rows.get(key) ?? null,
    query: async () => ({ items: [], hasMore: false }),
    transactWrite: async (_c: unknown, items: any[]) => { for (const i of items) if (i.Put) rows.set(i.Put.Item.entityKey, i.Put.Item); },
  };
  const identity = {
    checkPermission: h.identityClient.checkPermission.bind(h.identityClient),
    getTenantTimezone: async () => 'Asia/Kathmandu',
    getOwnStaffId: async () => ({ staffId: undefined, failed: false }),
    listApprovedLeave: async () => ({ rows: [], truncated: false }),
    getStaffAttendanceDay: async () => ({ enabled: false, entries: null }),
    getSchoolStaff: async () => ({ items: [], hasMore: false }),
  };
  const timetable = {
    timetable: async () => ({
      periods: [{
        order: 1, classPeriodId: 'p1', periodName: null, startTime: null, endTime: null, sectionId: SECTION, sectionName: '7B', courseName: null,
        room: null, staff: [], cover: null, coverNeeded: null, attendanceTaken: null,
      }],
    }),
  };
  const service = new CoverOffersService(table as never, identity as never, { invalidateScope: () => undefined } as never, timetable as never, new AcademicAuditService(table as never), { send: async () => ({ status: 'disabled' }) } as never);
  return { service, rows };
}

const ctxOf = (tenant: { userId: string; tenantId: string; globalRole: string }): RequestContext =>
  ({ userId: tenant.userId, tenantId: tenant.tenantId, role: tenant.globalRole, email: '', jwtToken: 'user-jwt' } as RequestContext);

describe('cover offers role table (#2392)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCoverOffers: 'on' } });
    jest.useFakeTimers({ now: new Date('2026-12-23T04:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });

  it('GET /academics/cover-offers (the day\'s offers) needs scheduling:view', async () => {
    const h = createAccessHarness({ service: 'academics' });
    const { service } = serviceOn(h);
    const route = { controller: CoverOffersController, handler: CoverOffersController.prototype.list, query: { schoolId: SCHOOL } };
    expect(await roleTable(h, route, (t) => service.list({ schoolId: SCHOOL }, ctxOf(t)))).toEqual(schedulingView);
  });

  it('GET /academics/cover-offers?view=free (who is free) is the leaders\'', async () => {
    const h = createAccessHarness({ service: 'academics' });
    const { service } = serviceOn(h);
    const query = { schoolId: SCHOOL, view: 'free', sectionId: SECTION, classPeriodId: 'p1' } as const;
    const route = { controller: CoverOffersController, handler: CoverOffersController.prototype.list, query };
    expect(await roleTable(h, route, (t) => service.list(query, ctxOf(t)))).toEqual(leadersOnly);
  });

  it('POST /academics/cover-offers (offer) is the leaders\': tenant admin, principal, vice principal', async () => {
    const h = createAccessHarness({ service: 'academics' });
    const route = { controller: CoverOffersController, handler: CoverOffersController.prototype.create, body: { schoolId: SCHOOL } };
    expect(await roleTable(h, route, async () => undefined)).toEqual(leadersOnly);
  });

  it('PATCH /academics/cover-offers/:offerId passes scheduling:view; withdraw is then the leaders\' only', async () => {
    const offerId = encodeOfferId(TODAY, SECTION, 'p1');
    const route = { controller: CoverOffersController, handler: CoverOffersController.prototype.act, params: { offerId }, query: { schoolId: SCHOOL } };
    const guardOnly = await roleTable(createAccessHarness({ service: 'academics' }), route, async () => undefined);
    expect(guardOnly).toEqual(schedulingView);

    const h = createAccessHarness({ service: 'academics' });
    const { service, rows } = serviceOn(h);
    const withdraw = await roleTable(h, route, async (t) => {
      // A fresh open offer for each persona.
      rows.clear();
      rows.set(`COVER_OFFER#${SCHOOL}#${TODAY}#${SECTION}#p1`, {
        entityType: 'COVER_OFFER', entityKey: `COVER_OFFER#${SCHOOL}#${TODAY}#${SECTION}#p1`, schoolId: SCHOOL, date: TODAY, sectionId: SECTION,
        sectionName: '7B', classPeriodId: 'p1', status: 'open', offeredToIds: [], offeredTo: [], version: 1, offeredAt: TODAY, absentStaffId: null,
        periodName: null, startTime: null, endTime: null,
      });
      await service.act(SCHOOL, offerId, 'withdraw', ctxOf(t));
    });
    expect(withdraw).toEqual(leadersOnly);
  });

  it('accept is refused (404) to anyone the offer was not made to, whatever their role', async () => {
    const h = createAccessHarness({ service: 'academics' });
    const { service, rows } = serviceOn(h);
    const offerId = encodeOfferId(TODAY, SECTION, 'p1');
    rows.set(`COVER_OFFER#${SCHOOL}#${TODAY}#${SECTION}#p1`, {
      entityType: 'COVER_OFFER', entityKey: `COVER_OFFER#${SCHOOL}#${TODAY}#${SECTION}#p1`, schoolId: SCHOOL, date: TODAY, sectionId: SECTION,
      status: 'open', offeredToIds: ['someone-else'], offeredTo: [], version: 1,
    });
    const route = { controller: CoverOffersController, handler: CoverOffersController.prototype.act, params: { offerId }, query: { schoolId: SCHOOL } };
    expect(await roleTable(h, route, (t) => service.act(SCHOOL, offerId, 'accept', ctxOf(t)))).toEqual({
      ...schedulingView, TenantAdmin: 404, Principal: 404, VicePrincipal: 404, Teacher: 404, Staff: 404, Counselor: 404,
    });
  });
});
