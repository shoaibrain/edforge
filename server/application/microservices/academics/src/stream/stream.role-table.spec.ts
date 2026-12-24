/**
 * #2379 — the classroom stream's role table: real guards, controller, service
 * and DataScopeService over identity's real role rows (access harness).
 */
import { createAccessHarness, PERSONAS, roleTable, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';
import { ClassroomStreamController } from './stream.controller';
import { ClassroomStreamService } from './stream.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { GSIKeyBuilder } from '../common/entities/base.entity';
import { sectionEnrollmentKey } from '../common/entities/section-enrollment.entity';

const OWN = '11111111-0000-4000-8000-000000000001';
const OTHER = '11111111-0000-4000-8000-000000000002';
const CHILD = 'student-1';
const PARENT_ID = 'persona-parent';

type Row = Record<string, any>;

function section(sectionId: string, primaryTeacherId: string): Row {
  return {
    tenantId: TENANT, entityKey: `SECTION#${SCHOOL}#${sectionId}`, entityType: 'SECTION', sectionId, schoolId: SCHOOL,
    primaryTeacherId, coTeacherIds: [], isActive: true,
    gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL), gsi1sk: `SECTION#${sectionId}`,
  };
}

function item(sectionId: string): Row {
  return {
    tenantId: TENANT, entityKey: `CLASSWORK#${SCHOOL}#${sectionId}#hw`, entityType: 'CLASSWORK', schoolId: SCHOOL, sectionId,
    itemId: 'hw', type: 'assignment', title: 'Fractions', status: 'published', createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'teacher',
  };
}

function build() {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadClassroomStream: 'on' } });
  const h = createAccessHarness({ service: 'academics' });
  jest.spyOn(h.identityClient, 'getOwnStaffId').mockImplementation(async (userId: unknown) => ({
    staffId: userId === 'persona-teacher' ? 'staff-teacher' : undefined,
  }));
  const rows: Row[] = [
    section(OWN, 'staff-teacher'), section(OTHER, 'staff-other'), item(OWN), item(OTHER),
    {
      tenantId: TENANT, entityKey: sectionEnrollmentKey(SCHOOL, OWN, CHILD), studentId: CHILD, sectionId: OWN, isActive: true,
      gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL), gsi1sk: `SEC_ENROLL#${OWN}#${CHILD}`,
    },
    { tenantId: TENANT, entityKey: `STUDENT#${CHILD}`, entityType: 'STUDENT', studentId: CHILD, primarySchoolId: SCHOOL, guardians: [{ userId: PARENT_ID }], portalUserId: 'persona-student', gsi1pk: GSIKeyBuilder.schoolScope(TENANT, SCHOOL), gsi1sk: `STUDENT#${CHILD}` },
    { tenantId: TENANT, entityKey: `GUARDIAN_LINK#${PARENT_ID}#${CHILD}`, studentId: CHILD },
  ];
  const table = {
    getClient: async () => ({}),
    getTableName: () => 'academics',
    getItem: async (_c: unknown, _t: string, key: string) => rows.find((r) => r.entityKey === key) ?? null,
    query: async (_c: unknown, _t: string, prefix: string) => ({ items: rows.filter((r) => r.entityKey.startsWith(prefix)) }),
    queryGSI: async (_c: unknown, _i: string, pk: string, sk: string) => ({ items: rows.filter((r) => r.gsi1pk === pk && String(r.gsi1sk).startsWith(sk)) }),
    putItem: async (_c: unknown, row: Row) => { rows.push(row); },
  };
  const dataScope = new DataScopeService(h.identityClient, table as never);
  const controller = new ClassroomStreamController(new ClassroomStreamService(table as never, dataScope, h.identityClient, {} as never));
  return { h, controller };
}

const table = (over: Partial<Record<Persona, 'allow' | number>>) =>
  Object.fromEntries(PERSONAS.map((p) => [p, over[p] ?? 403])) as Record<Persona, 'allow' | number>;

// Identity's role rows give the accountant and the nurse no `classwork:view`.
const SCHOOL_STAFF = { TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Staff: 'allow', Counselor: 'allow' } as const;

async function read(sectionId: string) {
  const { h, controller } = build();
  return roleTable(
    h,
    { controller: ClassroomStreamController, handler: ClassroomStreamController.prototype.feed, params: { sectionId }, query: { schoolId: SCHOOL } },
    (tenant, req) => controller.feed(sectionId, { schoolId: SCHOOL, limit: 20 } as never, tenant as never, req),
  );
}

async function comment(sectionId: string) {
  const { h, controller } = build();
  return roleTable(
    h,
    { controller: ClassroomStreamController, handler: ClassroomStreamController.prototype.addComment, params: { sectionId }, query: { schoolId: SCHOOL } },
    (tenant, req) => controller.addComment(sectionId, 'classwork', 'hw', { schoolId: SCHOOL }, { text: 'hi' }, tenant as never, req),
  );
}

afterEach(() => {
  delete process.env.CORE_FLAGS_JSON;
  jest.restoreAllMocks();
});

describe('classroom stream role table (#2379)', () => {
  it('reads: school staff, the classroom\'s teacher and its families', async () => {
    expect(await read(OWN)).toEqual(table({ ...SCHOOL_STAFF, Teacher: 'allow', Parent: 'allow', Student: 'allow' }));
  });

  it('reads another classroom: school staff only', async () => {
    expect(await read(OTHER)).toEqual(table(SCHOOL_STAFF));
  });

  it('comments on homework: leaders, the classroom\'s teacher and its families', async () => {
    expect(await comment(OWN)).toEqual(table({ TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow', Teacher: 'allow', Parent: 'allow', Student: 'allow' }));
  });

  it('comments in another classroom: leaders only', async () => {
    expect(await comment(OTHER)).toEqual(table({ TenantAdmin: 'allow', Principal: 'allow', VicePrincipal: 'allow' }));
  });
});
