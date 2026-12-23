/**
 * #2381 — who sets, changes, cancels and reads an exam's results publish time.
 * Real guard and controller over identity's real role rows (access harness).
 * Setting and cancelling is for the principal and the school admin only: the
 * vice principal, who may publish results by hand, may not schedule them.
 */
import { createAccessHarness, PERSONAS, roleTable, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';
import { ResultsScheduleController } from './results-schedule.controller';
import { ResultsScheduleService } from './results-schedule.service';
import { resultsScheduleKey } from './results-schedule';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const EXAM = 'cccccccc-0000-4000-8000-000000000001';
const PUBLISH_AT = '2099-03-01T09:00:00.000Z';

type Row = Record<string, any>;

class Table {
  rows = new Map<string, Row>([[`EXAM#${SCHOOL}#${EXAM}`, { tenantId: TENANT, entityKey: `EXAM#${SCHOOL}#${EXAM}`, examId: EXAM, schoolId: SCHOOL, isActive: true }]]);
  writes = 0;
  async getClient() { return {}; }
  getTableName() { return 'academics'; }
  async getItem(_c: unknown, tenantId: string, entityKey: string) {
    const row = this.rows.get(entityKey);
    return row && row.tenantId === tenantId ? { ...row } : null;
  }
  async transactWrite(_c: unknown, items: Row[]) {
    this.writes++;
    for (const { Put } of items) this.rows.set(Put.Item.entityKey, { ...Put.Item });
  }
}

function build() {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadResultsSchedule: 'on' } });
  const h = createAccessHarness({ service: 'academics' });
  const table = new Table();
  const controller = new ResultsScheduleController(new ResultsScheduleService(table as never, new AcademicAuditService(table as never)));
  return { h, table, controller };
}

const route = (handler: (...args: any[]) => unknown) => ({ controller: ResultsScheduleController, handler, params: { examId: EXAM }, query: { schoolId: SCHOOL } });

const principalAndAdmin: Record<Persona, 'allow' | number> = {
  TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 403, Teacher: 403, Accountant: 403, Staff: 403,
  Counselor: 403, Nurse: 403, Parent: 403, Student: 403, NoRole: 403, InactiveRole: 403, ExpiredRole: 403, OtherSchoolRole: 403,
};

afterEach(() => {
  delete process.env.CORE_FLAGS_JSON;
  jest.restoreAllMocks();
});

describe('results publish schedule: role table (#2381)', () => {
  it('PUT (set or change the time): principal and admin only', async () => {
    const { h, controller } = build();
    const table = await roleTable(h, route(ResultsScheduleController.prototype.setSchedule), (tenant, req) =>
      controller.setSchedule(EXAM, SCHOOL, { publishAt: PUBLISH_AT }, tenant as never, req as never));
    expect(table).toEqual(principalAndAdmin);
  });

  it('DELETE (cancel): principal and admin only', async () => {
    const { h, table, controller } = build();
    table.rows.set(resultsScheduleKey(SCHOOL, EXAM), {
      tenantId: TENANT, entityKey: resultsScheduleKey(SCHOOL, EXAM), schoolId: SCHOOL, examId: EXAM, status: 'scheduled', publishAt: PUBLISH_AT,
      createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'p', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'p', version: 1,
    });
    const out = await roleTable(h, route(ResultsScheduleController.prototype.cancelSchedule), (tenant, req) =>
      controller.cancelSchedule(EXAM, SCHOOL, tenant as never, req as never));
    expect(out).toEqual(principalAndAdmin);
  });

  it('refused personas write nothing', async () => {
    const { h, table, controller } = build();
    const refused = PERSONAS.filter((p) => principalAndAdmin[p] !== 'allow');
    await roleTable(h, route(ResultsScheduleController.prototype.setSchedule), (tenant, req) =>
      controller.setSchedule(EXAM, SCHOOL, { publishAt: PUBLISH_AT }, tenant as never, req as never), refused);
    expect(table.writes).toBe(0);
  });

  it('GET (read the schedule): whoever may view result cards', async () => {
    const { h, controller } = build();
    const out = await roleTable(h, route(ResultsScheduleController.prototype.getSchedule), (tenant, req) =>
      controller.getSchedule(EXAM, SCHOOL, tenant as never, req as never));
    expect(out).toEqual({ ...principalAndAdmin, VicePrincipal: 'allow' });
  });
});
