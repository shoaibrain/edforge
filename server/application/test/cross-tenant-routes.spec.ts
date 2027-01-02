/**
 * Cross-tenant route suite (edforge#1969).
 *
 * Generated from the real controllers: for every route of identity, academics
 * and finance, call the handler as a tenant-A user while every path, query and
 * body value is a tenant-B identifier (tenant-B's id included), against
 * recording stand-ins for the services. The route fails the suite when a
 * service receives tenant B's id as a bare argument, because that is a tenant
 * choice taken from the request instead of from the verified token.
 *
 * Tenant B is also planted in the raw request (query, params, body, headers),
 * in any `tenant`-named header, and in every `tenant`-named parameter. A handler
 * that throws is judged on the service calls it made before throwing. Routes in
 * KNOWN_REQUEST_TENANT predate the suite and are listed with the reason; the list may only shrink.
 */
import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { ROUTE_ARGS_METADATA, PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';

const ROOT = path.resolve(__dirname, '..', 'microservices');
const TENANT_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const TENANT_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const FOREIGN_ID = 'cccccccc-0000-4000-8000-00000000000c';
const VALID_SHAPE: Record<string, string> = { personType: 'student', asOf: '2026-01-01', expectedVersion: '1', day: '2026-01-01' };
/** `Class.method` handlers that validate their body themselves, so they need one that passes to be seen past the check. */
const VALID_BODY: Record<string, object> = {
  'CalendarEventRangeController.add': { kind: 'fees', title: FOREIGN_ID, date: FOREIGN_ID, isAllDay: true, audience: 'whole_school' },
};

/**
 * The same for handlers that also validate named or whole query values. Keyed by
 * controller path, since two controllers share a class name.
 */
const MESSAGE_ID = '0'.repeat(32);
const VALID_INPUT: Record<string, { body?: object; query?: object; named?: Record<string, string> }> = {
  'finance/schools/:schoolId/billing-messages#send': { body: { items: [{ kind: 'invoice', id: FOREIGN_ID }], idempotencyKey: FOREIGN_ID } },
  'finance/schools/:schoolId/billing-messages#status': { query: { kind: 'invoice', ids: FOREIGN_ID } },
  'finance/schools/:schoolId/billing-messages#forDelivery': { named: { kind: 'invoice', messageId: MESSAGE_ID } },
  'messages/billing-documents#send': { body: { schoolId: FOREIGN_ID, studentId: FOREIGN_ID, kind: 'invoice', documentId: FOREIGN_ID, messageId: MESSAGE_ID } },
  'messages/billing-documents#delivery': { query: { schoolId: FOREIGN_ID, sendIds: MESSAGE_ID } },
  'academics/watch-list#list': { named: { cursor: '' } },
  'academics/section-attendance#recordBulkSectionAttendance': { body: { schoolId: FOREIGN_ID, date: FOREIGN_ID, records: [{ studentId: FOREIGN_ID }] } },
};

/** `Class.method` routes known to pass a request-supplied tenant to a service. */
export const KNOWN_REQUEST_TENANT = new Set<string>([]);

function controllerFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules') controllerFiles(full, out);
    } else if (e.name.endsWith('.controller.ts')) out.push(full);
  }
  return out;
}

type Call = { service: string; method: string; args: unknown[] };

function recordingService(name: string, calls: Call[]): unknown {
  const handler: ProxyHandler<object> = {
    get(_t, prop) {
      if (prop === 'then') return undefined;
      if (typeof prop === 'symbol') return undefined;
      return (...args: unknown[]) => {
        calls.push({ service: name, method: prop, args });
        return Promise.resolve(recordingResult(name, calls));
      };
    },
  };
  return new Proxy({}, handler);
}

function recordingResult(name: string, calls: Call[]): unknown {
  return new Proxy(function () {} as unknown as object, {
    get(_t, prop) {
      if (prop === 'then') return undefined;
      if (prop === Symbol.iterator) return function* () {};
      if (prop === Symbol.toPrimitive) return () => 'stand-in';
      if (prop === 'length') return 0;
      if (prop === 'items' || prop === 'data') return [];
      return recordingResult(name, calls);
    },
    apply: () => recordingResult(name, calls),
  });
}

function buildController(Controller: new (...a: never[]) => object, calls: Call[]): object {
  const target = Object.create(Controller.prototype) as Record<string, unknown>;
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop in t || typeof prop === 'symbol') return Reflect.get(t, prop, receiver);
      return recordingService(String(prop), calls);
    },
  });
}

function carriesTenantB(value: unknown, depth = 0): boolean {
  if (value === TENANT_B) return true;
  if (depth > 3 || value === null || typeof value !== 'object') return false;
  return Object.values(value as Record<string, unknown>).some((v) => carriesTenantB(v, depth + 1));
}

function argsFor(Controller: abstract new (...a: never[]) => object, method: string, paramCount: number, request: Record<string, unknown>) {
  const meta = (Reflect.getMetadata(ROUTE_ARGS_METADATA, Controller, method) ?? {}) as Record<
    string,
    { index: number; data?: string }
  >;
  const tenantContext = {
    userId: 'user-a',
    tenantId: TENANT_A,
    email: 'a@tenant-a.test',
    globalRole: 'TenantAdmin',
    username: 'user-a',
    tenantTier: 'BASIC',
  };
  const valid = VALID_INPUT[`${Reflect.getMetadata(PATH_METADATA, Controller)}#${method}`];
  const args: unknown[] = new Array(paramCount).fill(undefined);
  for (const [key, entry] of Object.entries(meta)) {
    const type = Number(key.split(':')[0]);
    if (key.includes('__customRouteArgs__')) args[entry.index] = tenantContext;
    else if (type === RouteParamtypes.REQUEST) args[entry.index] = request;
    else if (type === RouteParamtypes.RESPONSE) args[entry.index] = responseStandIn();
    else if (type === RouteParamtypes.BODY) args[entry.index] = entry.data ? (/tenant/i.test(entry.data) ? TENANT_B : FOREIGN_ID) : valid?.body ?? VALID_BODY[`${Controller.name}.${method}`] ?? foreignBody();
    else if (type === RouteParamtypes.QUERY || type === RouteParamtypes.PARAM) {
      const override = entry.data ? valid?.named?.[entry.data] : type === RouteParamtypes.QUERY ? valid?.query : undefined;
      args[entry.index] = override !== undefined ? override : entry.data && VALID_SHAPE[entry.data] ? VALID_SHAPE[entry.data] : entry.data ? (/tenant/i.test(entry.data) ? TENANT_B : FOREIGN_ID) : foreignBody();
    }
    else if (type === RouteParamtypes.HEADERS) {
      args[entry.index] = entry.data ? (/tenant/i.test(entry.data) ? TENANT_B : FOREIGN_ID) : { 'x-tenant-id': TENANT_B };
    }
    else args[entry.index] = undefined;
  }
  return args;
}

/** An Express response that accepts every call, so a handler that streams a file still reaches its tenant check instead of throwing on `res.set`. */
const responseStandIn = (): unknown => {
  const res: object = new Proxy(function () {} as unknown as object, {
    get: (_t, prop) => (prop === 'then' || typeof prop === 'symbol' ? undefined : res),
    apply: () => res,
  });
  return res;
};

const foreignBody = () =>
  new Proxy({}, { get: (t, p) => (p in t ? (t as Record<string | symbol, unknown>)[p] : FOREIGN_ID) });

export const stats = { routes: 0, threw: 0, threwAfterServiceCall: 0 };

/** Returns `service.method` when a service received tenant B's id, else undefined. A handler that throws is still judged on the calls it made first. */
async function probe(Controller: abstract new (...a: never[]) => object, method: string): Promise<string | undefined> {
  const calls: Call[] = [];
  const controller = buildController(Controller as never, calls) as Record<string, (...a: unknown[]) => unknown>;
  const handler = controller[method];
  const request = {
    headers: { authorization: 'Bearer test', 'x-tenant-id': TENANT_B },
    user: {},
    query: { tenantId: TENANT_B },
    params: { tenantId: TENANT_B },
    body: { tenantId: TENANT_B },
  };
  const args = argsFor(Controller, method, handler.length, request);
  stats.routes++;
  try {
    await handler.apply(controller, args);
  } catch {
    stats.threw++;
    if (calls.length > 0) stats.threwAfterServiceCall++;
  }
  const leaked = calls.find((c) => c.args.some((a) => carriesTenantB(a)));
  return leaked ? `${leaked.service}.${leaked.method}` : undefined;
}

const files = controllerFiles(ROOT);
type Row = { id: string; Controller: abstract new (...a: never[]) => object; method: string; verb: string; route: string };
const rows: Row[] = [];
for (const file of files) {
  const mod = require(file) as Record<string, unknown>;
  for (const exported of Object.values(mod)) {
    if (typeof exported !== 'function' || !Reflect.hasMetadata(PATH_METADATA, exported)) continue;
    for (const method of Object.getOwnPropertyNames(exported.prototype)) {
      if (method === 'constructor') continue;
      const fn = exported.prototype[method];
      if (typeof fn !== 'function' || !Reflect.hasMetadata(METHOD_METADATA, fn)) continue;
      rows.push({
        id: `${path.relative(ROOT, file)}::${exported.name}.${method}`,
        Controller: exported as unknown as Row["Controller"],
        method,
        verb: String(Reflect.getMetadata(METHOD_METADATA, fn)),
        route: `${Reflect.getMetadata(PATH_METADATA, exported)}/${Reflect.getMetadata(PATH_METADATA, fn)}`,
      });
    }
  }
}

describe('cross-tenant routes (#1969)', () => {
  it('finds the controllers (guards against an empty scan)', () => {
    expect(files.length).toBeGreaterThan(80);
    expect(rows.length).toBeGreaterThan(300);
  });

  const stale = new Set(KNOWN_REQUEST_TENANT);

  it.each(rows.map((r) => [r.id, r] as const))('%s never takes its tenant from the request', async (_id, row) => {
    const leaked = await probe(row.Controller, row.method);
    const key = `${row.Controller.name}.${row.method}`;
    if (!leaked) return;
    if (KNOWN_REQUEST_TENANT.has(key)) {
      stale.delete(key);
      return;
    }
    throw new Error(`${key} passes a request-supplied tenant id to ${leaked}`);
  });

  it('few handlers throw under the stand-ins, so the probe still sees what they pass on', () => {
    console.log(`cross-tenant probe: ${stats.routes} routes, ${stats.threw} threw, ${stats.threwAfterServiceCall} threw after a service call`);
    expect(stats.threw).toBeLessThanOrEqual(90);
    expect(stats.threwAfterServiceCall).toBeLessThanOrEqual(35);
  });

  it('the known list holds no stale entries', () => {
    expect([...stale]).toEqual([]);
  });

  it('catches a handler that trusts a tenant id from the query (self-test)', async () => {
    class Bad {
      async list(_tenantId: string, _tenant: unknown) {
        return (this as unknown as { svc: { list(t: string): unknown } }).svc.list(_tenantId);
      }
    }
    Reflect.defineMetadata(
      ROUTE_ARGS_METADATA,
      { [`${RouteParamtypes.QUERY}:0`]: { index: 0, data: 'tenantId' }, 'x__customRouteArgs__:1': { index: 1 } },
      Bad,
      'list',
    );
    expect(await probe(Bad, 'list')).toBe('svc.list');
  });

  it('catches a handler that leaks tenant B and then throws (self-test)', async () => {
    class Bad {
      async list(_tenantId: string) {
        const svc = (this as unknown as { svc: { list(t: string): unknown } }).svc;
        svc.list(_tenantId);
        throw new Error('after the leak');
      }
      async byHeader(_h: string) {
        return (this as unknown as { svc: { go(t: string): unknown } }).svc.go(_h);
      }
    }
    Reflect.defineMetadata(ROUTE_ARGS_METADATA, { [`${RouteParamtypes.QUERY}:0`]: { index: 0, data: 'tenantId' } }, Bad, 'list');
    Reflect.defineMetadata(ROUTE_ARGS_METADATA, { [`${RouteParamtypes.HEADERS}:0`]: { index: 0, data: 'x-tenant-id' } }, Bad, 'byHeader');
    expect(await probe(Bad, 'list')).toBe('svc.list');
    expect(await probe(Bad, 'byHeader')).toBe('svc.go');
  });
});
