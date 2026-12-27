/**
 * Two people saving the same settings or role row at once: both changes are kept. The table below applies the
 * conditions and update expressions these writes use, and holds the first two reads so both see the old row.
 */
import { Logger } from '@nestjs/common';
import { RolesService } from '../../roles/roles.service';
import { RoleSyncService } from '../../roles/role-sync.service';
import { TenantsService } from '../../tenants/tenants.service';
import { SchoolsService } from '../../schools/schools.service';
import { BrandingService } from '../../branding/branding.service';

const T = 'tenant-1';
const S = 'school-1';
const ctx = { tenantId: T, userId: 'admin', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const ROLE = `USER#u1#ROLE#${S}`;

type Row = Record<string, any>;

function table(seed: Row[], racedKey: string) {
  const rows = new Map<string, Row>(seed.map((r) => [r.entityKey, structuredClone(r)]));
  let reads = 0;
  let release!: () => void;
  const both = new Promise<void>((resolve) => { release = resolve; });
  const fail = () => { throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' }); };
  const holds = (row: Row | undefined, condition: string | undefined, values: Row, names: Row) =>
    !condition || condition.replace(/[()](?=attribute|$)|^\(/g, '').split(/\)?\s+AND\s+/).every((raw) => {
      const c = raw.trim();
      const exists = c.match(/^attribute_(not_)?exists\(([#\w]+)\)?$/);
      if (exists) return (row?.[names[exists[2]] ?? exists[2]] === undefined) === !!exists[1];
      const eq = c.match(/^([#\w]+) = (:\w+)\)?$/);
      if (!eq) throw new Error(`unknown condition ${c}`);
      return row?.[names[eq[1]] ?? eq[1]] === values[eq[2]];
    });
  return {
    rows,
    row: (key: string) => rows.get(key)!,
    getClient: async () => ({}),
    query: async () => ({ items: [] }),
    firstMatch: async () => undefined,
    async getItem(_c: unknown, _t: string, key: string) {
      const found = structuredClone(rows.get(key) ?? null);
      if (key === racedKey && ++reads <= 2) {
        if (reads === 2) release();
        await both;
      }
      return found;
    },
    async putItem(_c: unknown, item: Row, condition?: string) {
      if (!holds(rows.get(item.entityKey), condition, {}, {})) fail();
      rows.set(item.entityKey, structuredClone(item));
    },
    async updateItem(_c: unknown, _t: string, key: string, expression: string, values: Row, condition?: string, names: Row = {}) {
      if (!holds(rows.get(key), condition, values, names)) fail();
      const row: Row = { ...(rows.get(key) ?? { entityKey: key }) };
      const [, set = '', remove = '', add = ''] = expression.match(/^SET (.*?)(?: REMOVE (.*?))?(?: ADD (.*))?$/)!;
      for (const part of set.split(/,\s*(?![^()]*\))/)) {
        const [lhs, rhs] = part.split(/\s*=\s*/);
        const field = names[lhs] ?? lhs;
        const sum = rhs.match(/\+\s*(:\w+)$/);
        if (sum) row[field] = (row[field] ?? 0) + values[sum[1]];
        else if (rhs.startsWith('if_not_exists')) row[field] ??= values[rhs.match(/(:\w+)\)$/)![1]];
        else row[field] = values[rhs.trim()];
      }
      for (const name of remove ? remove.split(/,\s*/) : []) delete row[names[name] ?? name];
      if (add) { const [field, value] = add.split(' '); row[field] = (row[field] ?? 0) + values[value]; }
      rows.set(key, row);
      return structuredClone(row);
    },
  };
}

const quiet = { record: jest.fn().mockResolvedValue(undefined), emit: jest.fn().mockResolvedValue(undefined) };
const build = <S_>(type: { prototype: S_ }, parts: Row): S_ =>
  Object.assign(Object.create(type.prototype as object), { logger: new Logger('t'), ...parts }) as S_;

const roleRow = (roles: string[], extra: Row = {}) => ({
  tenantId: T, entityKey: ROLE, userId: 'u1', schoolId: S, role: roles[0], roles, isActive: true, version: 3,
  grants: roles.map((role) => ({ role, source: 'admin', grantedBy: 'a', grantedAt: '2026-01-01T00:00:00.000Z' })), ...extra,
});
const rolesService = (db: ReturnType<typeof table>) => {
  const svc = new RolesService(db as never, { publishSchoolRoleChanged: jest.fn().mockResolvedValue(undefined) } as never);
  Object.assign(svc, { peopleAudit: quiet });
  return svc;
};
const assign = (svc: RolesService, role: string) => svc.assignRole('u1', { schoolId: S, role } as never, ctx);

beforeEach(() => { for (const l of ['log', 'warn', 'debug', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

describe('staff roles, two saves at once', () => {
  it('two roles added to one person: both held', async () => {
    const db = table([roleRow(['Teacher'])], ROLE);
    const svc = rolesService(db);
    await Promise.all([assign(svc, 'Accountant'), assign(svc, 'Nurse')]);
    expect(db.row(ROLE).roles.sort()).toEqual(['Accountant', 'Nurse', 'Teacher']);
    expect(db.row(ROLE).grants).toHaveLength(3);
    expect(db.row(ROLE).version).toBe(5);
  });

  it('two first roles at this school: the second does not replace the first', async () => {
    const db = table([], ROLE);
    const svc = rolesService(db);
    await Promise.all([assign(svc, 'Teacher'), assign(svc, 'Accountant')]);
    expect(db.row(ROLE).roles.sort()).toEqual(['Accountant', 'Teacher']);
  });

  it('a permission override saved while a role is added: both kept', async () => {
    const db = table([roleRow(['Teacher'])], ROLE);
    const svc = rolesService(db);
    const permissionOverrides = [{ resource: 'grades', action: 'view', effect: 'deny' }];
    await Promise.all([svc.updateRole('u1', S, { permissionOverrides } as never, ctx), assign(svc, 'Nurse')]);
    expect(db.row(ROLE).permissionOverrides).toEqual(permissionOverrides);
    expect(db.row(ROLE).roles.sort()).toEqual(['Nurse', 'Teacher']);
  });

  it('a role removed while its department is edited stays removed', async () => {
    const db = table([roleRow(['Teacher'])], ROLE);
    const svc = rolesService(db);
    await Promise.all([
      svc.updateRole('u1', S, { departmentId: 'dept-2' } as never, ctx),
      svc.deactivateRole('u1', S, { reason: 'left' } as never, ctx),
    ]);
    expect(db.row(ROLE)).toMatchObject({ isActive: false, grants: [] });
  });

  it('a parent link granted while a role is added: both held', async () => {
    const db = table([roleRow(['Teacher'])], ROLE);
    const sync = new RoleSyncService(db as never);
    Object.assign(sync, { peopleAudit: quiet });
    await Promise.all([assign(rolesService(db), 'Nurse'), sync.assignSchoolRole('u1', S, 'Parent', ctx, 'child-1')]);
    expect(db.row(ROLE).roles.sort()).toEqual(['Nurse', 'Parent', 'Teacher']);
  });
});

describe('settings, two saves at once', () => {
  it('two workspace settings in one section: both kept', async () => {
    const key = 'SETTINGS#WORKSPACE';
    const { EntityKeyBuilder } = require('../entities/base.entity');
    const settingsKey = EntityKeyBuilder.workspaceSettings() ?? key;
    const db = table([{
      tenantId: T, entityKey: settingsKey, isLocked: false, version: 2, policies: {}, features: {}, branding: {},
      regional: { defaultTimezone: 'Asia/Kathmandu', locale: 'ne-NP' },
    }], settingsKey);
    const svc = build(TenantsService, { dynamoDBClient: db, peopleAudit: quiet, identityEvents: { publishWorkspaceSettingsUpdated: jest.fn() } });
    await Promise.all([
      svc.updateWorkspaceSettings(T, { regional: { locale: 'en-US' } } as never, ctx),
      svc.updateWorkspaceSettings(T, { regional: { dateFormat: 'DD/MM/YYYY' } } as never, ctx),
    ]);
    expect(db.row(settingsKey).regional).toEqual({ defaultTimezone: 'Asia/Kathmandu', locale: 'en-US', dateFormat: 'DD/MM/YYYY' });
  });

  it('two school configuration switches, on a row written before versions: both kept', async () => {
    const { EntityKeyBuilder } = require('../entities/base.entity');
    const key = EntityKeyBuilder.schoolConfig(S);
    const db = table([{ tenantId: T, entityKey: key, schoolId: S, features: {} }], key);
    const svc = build(SchoolsService, { dynamoDBClient: db, auditedWrite: quiet });
    await Promise.all([
      svc.updateConfiguration(S, { features: { a: true } } as never, ctx),
      svc.updateConfiguration(S, { features: { b: true } } as never, ctx),
    ]);
    expect(db.row(key).features).toEqual({ a: true, b: true });
    expect(db.row(key).version).toBe(2);
  });

  it('a logo and a seal saved at once: both kept', async () => {
    const { EntityKeyBuilder } = require('../entities/base.entity');
    const key = EntityKeyBuilder.school(S);
    const db = table([{ tenantId: T, entityKey: key, schoolId: S, branding: {}, version: 1 }], key);
    const svc = build(BrandingService, {
      dynamoDBClient: db, auditedWrite: quiet, assertS3KeysAreTenantScoped: () => undefined,
      assertSchoolPaperOn: async () => undefined, buildAssetUrls: async () => ({}),
    });
    await Promise.all([
      svc.updateBranding(S, { logoS3Key: 'logo' } as never, ctx),
      svc.updateBranding(S, { sealS3Key: 'seal' } as never, ctx),
    ]);
    expect(db.row(key).branding).toMatchObject({ logoS3Key: 'logo', sealS3Key: 'seal' });
  });
});

describe('a save from a page that read an older version', () => {
  const { EntityKeyBuilder } = require('../entities/base.entity');
  const conflict = { response: { code: 'VERSION_CONFLICT' } };

  it('school configuration: refused and nothing written', async () => {
    const key = EntityKeyBuilder.schoolConfig(S);
    const db = table([{ tenantId: T, entityKey: key, schoolId: S, schoolDays: [1, 2, 3], version: 4 }], '');
    const svc = build(SchoolsService, { dynamoDBClient: db, auditedWrite: quiet });
    await expect(svc.updateConfiguration(S, { schoolDays: [0, 1], expectedVersion: 3 } as never, ctx)).rejects.toMatchObject(conflict);
    expect(db.row(key)).toMatchObject({ schoolDays: [1, 2, 3], version: 4 });
  });

  it('school configuration: the current version saves, and the version is not stored as a setting', async () => {
    const key = EntityKeyBuilder.schoolConfig(S);
    const db = table([{ tenantId: T, entityKey: key, schoolId: S, features: {}, version: 4 }], '');
    const emit = jest.fn().mockResolvedValue(undefined);
    const svc = build(SchoolsService, { dynamoDBClient: db, auditedWrite: { emit } });
    const saved = await svc.updateConfiguration(S, { features: { a: true }, expectedVersion: 4 } as never, ctx);
    expect(saved.version).toBe(5);
    expect(db.row(key).expectedVersion).toBeUndefined();
    expect(emit.mock.calls[0][1].changes.map((c: { field: string }) => c.field)).toEqual(['features']);
  });

  it('school record: refused', async () => {
    const key = EntityKeyBuilder.school(S);
    const db = table([{ tenantId: T, entityKey: key, schoolId: S, schoolName: 'A', version: 2 }], '');
    const svc = build(SchoolsService, { dynamoDBClient: db, auditedWrite: quiet });
    await expect(svc.updateSchool(S, { schoolName: 'B', expectedVersion: 1 } as never, ctx)).rejects.toMatchObject(conflict);
    expect(db.row(key).schoolName).toBe('A');
  });

  it('role: refused, and the current version saves', async () => {
    const db = table([roleRow(['Teacher'])], '');
    const svc = rolesService(db);
    await expect(svc.updateRole('u1', S, { departmentId: 'd2', expectedVersion: 2 } as never, ctx)).rejects.toMatchObject(conflict);
    expect(db.row(ROLE).departmentId).toBeUndefined();
    const saved = await svc.updateRole('u1', S, { departmentId: 'd2', expectedVersion: 3 } as never, ctx);
    expect(saved).toMatchObject({ departmentId: 'd2', version: 4 });
  });
});
