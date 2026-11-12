/**
 * Finance access harness: runs a finance route's guards and handler for a
 * given user, with identity's REAL role logic behind them.
 *
 * - Roles are assigned through identity's `RolesService.assignRole` (so the
 *   stored row, including the multi-role primary `role`, is what production
 *   writes), against an in-memory table.
 * - Finance talks to it through its REAL `IdentityClientService`, whose HTTP
 *   client is routed in-process to `RolesService.getRole` /
 *   `RolesService.checkPermission`.
 * - `call()` runs the guards declared on the handler (class-level
 *   `JwtAuthGuard` is assumed passed: the user is authenticated), then the
 *   handler, and reports `allowed` or the HTTP status and error code.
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
}

export interface AccessHarness {
  roles: RolesService;
  table: MemoryIdentityTable;
  identityClient: IdentityClientService;
  /** Students academics returns to this user at this school (a parent's children). */
  linkStudents(userId: string, studentIds: string[], schoolId?: string): void;
  /** A signed-in user holding these roles, assigned in this order (by a TenantAdmin). */
  user(userId: string, assignments: Array<SchoolRole | [string, SchoolRole]>): Promise<Principal>;
  tenantAdmin(userId?: string): Principal;
  call(
    user: Principal,
    route: { controller: Class; handler: Handler; params?: Record<string, string>; query?: Record<string, string> },
    invoke: (tenant: Principal, req: any) => Promise<unknown>,
  ): Promise<Outcome>;
}

/**
 * @param guards factories for guard classes other than PermissionGuard, keyed
 *   by class; each gets the harness's Reflector and IdentityClientService.
 */
export function accessHarness(
  guards: Map<Class, (reflector: Reflector, identity: IdentityClientService) => CanActivate> = new Map(),
): AccessHarness {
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
  const identityClient = new IdentityClientService(http as any);
  const reflector = new Reflector();
  const instances = new Map<Class, CanActivate>([[PermissionGuard, new PermissionGuard(reflector, identityClient)]]);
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
    async call(user, route, invoke) {
      const req = {
        user,
        params: route.params ?? {},
        query: route.query ?? {},
        body: {},
        method: 'TEST',
        path: route.handler.name,
        headers: { authorization: 'Bearer user-jwt' },
      };
      const ctx = {
        getHandler: () => route.handler,
        getClass: () => route.controller,
        switchToHttp: () => ({ getRequest: () => req }),
      } as unknown as ExecutionContext;
      const declared: Class[] = Reflect.getMetadata(GUARDS_METADATA, route.handler) ?? [];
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
