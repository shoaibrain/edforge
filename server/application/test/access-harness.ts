/**
 * Access harness (CORE-0.B02, generalised from the finance access harness):
 * runs a route's guards and handler for a given user, with identity's REAL
 * role logic behind them. Works for finance, academics and identity routes.
 *
 * - Roles are assigned through identity's `RolesService.assignRole` (so the
 *   stored row, including the multi-role primary `role`, is what production
 *   writes), against an in-memory table.
 * - Finance and academics talk to it through their REAL
 *   `IdentityClientService`, whose HTTP client is routed in-process to
 *   `RolesService.getRole` / `RolesService.checkPermission`. Identity routes
 *   use identity's own `PermissionGuard` over the same `RolesService`, and
 *   `GlobalRoleGuard`.
 * - `call()` runs the guards declared on the handler — and, with
 *   `includeClassGuards`, the controller's — then the handler, and reports
 *   `allowed` or the HTTP status and error code. `JwtAuthGuard` is assumed
 *   passed (the user is authenticated) and skipped.
 * - `persona()` builds the rule-6 role-table rows (plan §0.2), and
 *   `roleTable()` runs one route for each of them.
 */
import 'reflect-metadata';
import { CanActivate, ExecutionContext, HttpException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { RolesService } from '../microservices/identity/src/roles/roles.service';
import { IdentityClientService } from '../microservices/finance/src/common/services/identity-client.service';
import { PermissionGuard } from '../microservices/finance/src/common/guards/permission.guard';
import { IdentityClientService as AcademicsIdentityClientService } from '../microservices/academics/src/common/services/identity-client.service';
import { PermissionGuard as AcademicsPermissionGuard } from '../microservices/academics/src/common/guards/permission.guard';
import { AcademicAuditAccessGuard } from '../microservices/academics/src/audit/academic-audit-access.guard';
import { PermissionGuard as IdentityPermissionGuard } from '../microservices/identity/src/common/guards/permission.guard';
import { GlobalRoleGuard } from '../microservices/identity/src/common/guards/global-role.guard';

export const TENANT = 'aaaaaaaa-0000-4000-8000-000000000001';
export const SCHOOL = 'bbbbbbbb-0000-4000-8000-000000000001';
export const OTHER_SCHOOL = 'bbbbbbbb-0000-4000-8000-000000000002';

export type SchoolRole =
  | 'Principal'
  | 'VicePrincipal'
  | 'Teacher'
  | 'Accountant'
  | 'Staff'
  | 'Counselor'
  | 'Nurse'
  | 'Student'
  | 'Parent';

export interface Principal {
  userId: string;
  tenantId: string;
  email: string;
  globalRole: string;
}

type Class = abstract new (...args: any[]) => unknown;
type Handler = (...args: any[]) => unknown;

export type Outcome = { allowed: true } | { allowed: false; status: number; code?: string };

/** The identity table, in memory: just the calls RolesService makes for assign/get/check. */
class MemoryIdentityTable {
  readonly rows = new Map<string, Record<string, any>>();
  async getClient(): Promise<unknown> {
    return {};
  }
  async getItem<T>(_client: unknown, tenantId: string, entityKey: string): Promise<T | null> {
    return (this.rows.get(`${tenantId}|${entityKey}`) as T) ?? null;
  }
  async putItem(_client: unknown, item: Record<string, any>): Promise<void> {
    this.rows.set(`${item.tenantId}|${item.entityKey}`, { ...item });
  }
  async updateItem<T>(
    _client: unknown,
    tenantId: string,
    entityKey: string,
    expression: string,
    values: Record<string, any>,
    _condition?: string,
    names: Record<string, string> = {},
  ): Promise<T> {
    const row = { ...(this.rows.get(`${tenantId}|${entityKey}`) ?? { tenantId, entityKey }) };
    for (const part of expression.replace(/^SET\s+/i, '').split(/,\s*/)) {
      const [lhs, rhs] = part.split(/\s*=\s*/);
      const field = names[lhs] ?? lhs;
      const increment = rhs.match(/\+\s*(:\w+)$/);
      row[field] = increment ? (row[field] ?? 0) + values[increment[1]] : values[rhs.trim()];
    }
    this.rows.set(`${tenantId}|${entityKey}`, row);
    return row as T;
  }
  /** Partition query by sort-key prefix; supports `a = :x [AND b = :y]` filters. */
  async query<T>(
    _client: unknown,
    tenantId: string,
    skPrefix = '',
    filterExpression?: string,
    values: Record<string, any> = {},
  ): Promise<{ items: T[]; hasMore: boolean }> {
    const clauses = (filterExpression ?? '').split(/\s+AND\s+/i).filter(Boolean).map((c) => c.split(/\s*=\s*/));
    const items = [...this.rows.values()].filter(
      (r) => r.tenantId === tenantId && String(r.entityKey).startsWith(skPrefix) && clauses.every(([field, v]) => r[field] === values[v]),
    );
    return { items: items as T[], hasMore: false };
  }
}

export type HarnessService = 'finance' | 'academics' | 'identity';

/** The rule-6 role-table rows (Platform Core plan §0.2). */
export const PERSONAS = [
  'TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Staff', 'Counselor', 'Nurse',
  'Parent', 'Student', 'NoRole', 'InactiveRole', 'ExpiredRole', 'OtherSchoolRole',
] as const;
export type Persona = (typeof PERSONAS)[number];
export type Expectation = 'allow' | number;

export interface AccessHarnessOptions {
  service?: HarnessService;
  /** Guards other than the service's PermissionGuard (and identity's GlobalRoleGuard), keyed by class. */
  guards?: Map<Class, (reflector: Reflector, identity: any) => CanActivate>;
  /** Also run the controller-level @UseGuards (JwtAuthGuard is always skipped). Default: false. */
  includeClassGuards?: boolean;
}

export interface AccessHarness {
  roles: RolesService;
  table: MemoryIdentityTable;
  identityClient: any;
  /** Students academics returns to this user at this school (a parent's children). */
  linkStudents(userId: string, studentIds: string[], schoolId?: string): void;
  /** A signed-in user holding these roles, assigned in this order (by a TenantAdmin). */
  user(userId: string, assignments: Array<SchoolRole | [string, SchoolRole]>): Promise<Principal>;
  tenantAdmin(userId?: string): Principal;
  /** A user standing for one rule-6 role-table row. */
  persona(persona: Persona): Promise<Principal>;
  call(
    user: Principal,
    route: { controller: Class; handler: Handler; params?: Record<string, string>; query?: Record<string, string>; body?: Record<string, unknown> },
    invoke: (tenant: Principal, req: any) => Promise<unknown>,
  ): Promise<Outcome>;
}

/**
 * @param guards factories for guard classes other than PermissionGuard, keyed
 *   by class; each gets the harness's Reflector and IdentityClientService.
 *   (Finance's original signature; see createAccessHarness for the others.)
 */
export function accessHarness(
  guards: Map<Class, (reflector: Reflector, identity: IdentityClientService) => CanActivate> = new Map(),
): AccessHarness {
  return createAccessHarness({ service: 'finance', guards });
}

export function createAccessHarness(opts: AccessHarnessOptions = {}): AccessHarness {
  const service = opts.service ?? 'finance';
  const guards = opts.guards ?? new Map();
  const table = new MemoryIdentityTable();
  const roles = new RolesService(table as any, {} as any);
  const identityCtx = (headers: { tenantId: string; userId: string; jwtToken: string; userRole: string }) => ({
    tenantId: headers.tenantId,
    userId: headers.userId,
    email: '',
    globalRole: headers.userRole as any,
    jwtToken: headers.jwtToken,
  });
  const linked = new Map<string, string[]>();
  const http = {
    async get(url: string, query: any, headers: any) {
      if (/\/academics\/students$/.test(url)) {
        const ids = linked.get(`${headers.userId}|${query?.params?.schoolId}`) ?? [];
        return { data: { items: ids.map((studentId) => ({ studentId })) } };
      }
      const role = url.match(/\/users\/([^/]+)\/roles\/([^/]+)$/);
      if (role) {
        try {
          return { data: await roles.getRole(role[1], role[2], identityCtx(headers)) };
        } catch (error) {
          if (error instanceof NotFoundException) throw Object.assign(error, { response: { status: 404 } });
          throw error;
        }
      }
      // The caller's own user row: no linked staff record.
      if (/\/users\/[^/]+$/.test(url)) return { data: {} };
      if (/\/schools\/[^/]+$/.test(url)) return { data: {} };
      throw new Error(`access harness: unrouted GET ${url}`);
    },
    async post(url: string, body: any, _query: unknown, headers: any) {
      if (/\/users\/[^/]+\/roles\/permissions\/check$/.test(url)) {
        return { data: await roles.checkPermission(body, identityCtx(headers)) };
      }
      throw new Error(`access harness: unrouted POST ${url}`);
    },
  };
  const reflector = new Reflector();
  const instances = new Map<Class, CanActivate>();
  let identityClient: any;
  if (service === 'finance') {
    identityClient = new IdentityClientService(http as any);
    instances.set(PermissionGuard, new PermissionGuard(reflector, identityClient));
  } else if (service === 'academics') {
    identityClient = new AcademicsIdentityClientService(http as any);
    const academicsPermissionGuard = new AcademicsPermissionGuard(reflector, identityClient);
    instances.set(AcademicsPermissionGuard, academicsPermissionGuard);
    instances.set(AcademicAuditAccessGuard, new AcademicAuditAccessGuard(academicsPermissionGuard));
  } else {
    identityClient = roles;
    instances.set(IdentityPermissionGuard, new IdentityPermissionGuard(reflector, roles, table as any));
    instances.set(GlobalRoleGuard, new GlobalRoleGuard(reflector));
  }
  for (const [cls, make] of guards) instances.set(cls, make(reflector, identityClient));

  const admin = (userId = 'tenant-admin'): Principal => ({
    userId,
    tenantId: TENANT,
    email: `${userId}@example.com`,
    globalRole: 'TenantAdmin',
  });

  return {
    roles,
    table,
    identityClient,
    tenantAdmin: admin,
    linkStudents(userId, studentIds, schoolId = SCHOOL) {
      linked.set(`${userId}|${schoolId}`, studentIds);
    },
    async user(userId, assignments) {
      const adminCtx = { ...admin(), jwtToken: 'admin-jwt' } as any;
      for (const a of assignments) {
        const [schoolId, role] = Array.isArray(a) ? a : [SCHOOL, a];
        await roles.assignRole(userId, { schoolId, role } as any, adminCtx);
      }
      return { userId, tenantId: TENANT, email: `${userId}@example.com`, globalRole: 'User' };
    },
    async persona(p) {
      const id = `persona-${p.toLowerCase()}`;
      switch (p) {
        case 'TenantAdmin':
          return admin(id);
        case 'NoRole':
          return this.user(id, []);
        case 'OtherSchoolRole':
          return this.user(id, [[OTHER_SCHOOL, 'Teacher']]);
        case 'InactiveRole': {
          const u = await this.user(id, ['Teacher']);
          await roles.deactivateRole(id, SCHOOL, { reason: 'role-table persona' } as any, { ...admin(), jwtToken: 'admin-jwt' } as any);
          return u;
        }
        case 'ExpiredRole': {
          const adminCtx = { ...admin(), jwtToken: 'admin-jwt' } as any;
          await roles.assignRole(id, { schoolId: SCHOOL, role: 'Teacher', expiresAt: '2000-01-01T00:00:00.000Z' } as any, adminCtx);
          return { userId: id, tenantId: TENANT, email: `${id}@example.com`, globalRole: 'User' };
        }
        default:
          return this.user(id, [p]);
      }
    },
    async call(user, route, invoke) {
      const req = {
        user,
        params: route.params ?? {},
        query: route.query ?? {},
        body: route.body ?? {},
        method: 'TEST',
        path: route.handler.name,
        headers: { authorization: 'Bearer user-jwt' },
      };
      const ctx = {
        getHandler: () => route.handler,
        getClass: () => route.controller,
        switchToHttp: () => ({ getRequest: () => req }),
      } as unknown as ExecutionContext;
      const classGuards: Class[] = opts.includeClassGuards ? Reflect.getMetadata(GUARDS_METADATA, route.controller) ?? [] : [];
      const methodGuards: Class[] = Reflect.getMetadata(GUARDS_METADATA, route.handler) ?? [];
      const declared = [...new Set([...classGuards, ...methodGuards])].filter((cls) => cls.name !== 'JwtAuthGuard');
      try {
        for (const cls of declared) {
          const guard = instances.get(cls);
          if (!guard) throw new Error(`access harness: no instance for guard ${cls.name}`);
          if (!(await guard.canActivate(ctx))) return { allowed: false, status: 403 };
        }
        await invoke(user, req);
        return { allowed: true };
      } catch (error) {
        if (error instanceof HttpException) {
          const body = error.getResponse() as any;
          return { allowed: false, status: error.getStatus(), code: typeof body === 'object' ? body?.code : undefined };
        }
        throw error;
      }
    },
  };
}

export interface RouteInfo {
  name: string;
  method: string;
  path: string;
  handler: Handler;
  /** The `@RequirePermission` action, e.g. `create`. */
  action?: string;
  guards: Class[];
}

/** Every HTTP handler a controller declares, from Nest's metadata. */
export function routesOf(controller: Class): RouteInfo[] {
  const proto = (controller as any).prototype;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => name !== 'constructor' && Reflect.getMetadata(METHOD_METADATA, proto[name]) !== undefined)
    .map((name) => {
      const handler = proto[name];
      return {
        name,
        method: RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler)],
        path: Reflect.getMetadata(PATH_METADATA, handler),
        handler,
        action: Reflect.getMetadata(PERMISSION_KEY, handler)?.action,
        guards: Reflect.getMetadata(GUARDS_METADATA, handler) ?? [],
      };
    });
}

/** Run one route for each persona and return the outcome per persona. */
export async function roleTable(
  h: AccessHarness,
  route: Parameters<AccessHarness['call']>[1],
  invoke: Parameters<AccessHarness['call']>[2],
  personas: readonly Persona[] = PERSONAS,
): Promise<Record<Persona, Expectation>> {
  const out = {} as Record<Persona, Expectation>;
  for (const p of personas) {
    const res = await h.call(await h.persona(p), route, invoke);
    out[p] = res.allowed === true ? 'allow' : (res as { status: number }).status;
  }
  return out;
}
