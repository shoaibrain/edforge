/**
 * CORE-13.B09 (SEC-18) — cursors leave the API sealed: no readable tenant or
 * key, a changed or another tenant's cursor is 400, a sealed cursor round-
 * trips to the internal one; CORE-13.B10 — a raw cursor is a 400.
 */
import { BadRequestException, type CallHandler, type ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { inboundCursor, openCursor, OpaqueCursorInterceptor, sealCursor, sealResponseCursors } from './opaque-cursor';

const SECRET = 'a-test-secret';
const raw = Buffer.from(JSON.stringify({ tenantId: 'tenant-a', entityKey: 'STUDENT#s1', gsi1pk: 'TENANT#tenant-a#SCHOOL#x' })).toString('base64');

describe('opaque cursors (CORE-13.B09)', () => {
  it('a sealed cursor round-trips and carries neither the tenant nor the key layout', () => {
    const sealed = sealCursor(raw, 'tenant-a', SECRET);
    expect(sealed.startsWith('c1.')).toBe(true);
    expect(sealed).not.toContain(raw);
    expect(Buffer.from(sealed.slice(3), 'base64url').toString('latin1')).not.toMatch(/tenant-a|STUDENT|gsi1pk/);
    expect(openCursor(sealed, 'tenant-a', SECRET)).toBe(raw);
    expect(sealCursor(raw, 'tenant-a', SECRET)).not.toBe(sealed);
  });

  it.each([
    ['a changed character', (s: string) => s.slice(0, -2) + (s.at(-2) === 'A' ? 'B' : 'A') + s.slice(-1)],
    ['a truncated cursor', (s: string) => s.slice(0, 20)],
    ['garbage after the prefix', () => 'c1.!!!'],
  ])('%s is a 400 INVALID_CURSOR', (_n, mangle) => {
    const sealed = sealCursor(raw, 'tenant-a', SECRET);
    const err = (() => { try { openCursor(mangle(sealed), 'tenant-a', SECRET); } catch (e) { return e; } })() as BadRequestException;
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'INVALID_CURSOR' });
  });

  it('another tenant\'s cursor, or one sealed with another key, does not open', () => {
    const sealed = sealCursor(raw, 'tenant-a', SECRET);
    expect(() => openCursor(sealed, 'tenant-b', SECRET)).toThrow(BadRequestException);
    expect(() => openCursor(sealed, 'tenant-a', 'other-secret')).toThrow(BadRequestException);
  });

  it('inbound: sealed is opened; a raw cursor is a 400 (CORE-13.B10); with no key everything passes', () => {
    const sealed = sealCursor(raw, 'tenant-a', SECRET);
    expect(inboundCursor(sealed, 'tenant-a', SECRET)).toBe(raw);
    const err = (() => { try { inboundCursor(raw, 'tenant-a', SECRET); } catch (e) { return e; } })() as BadRequestException;
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'INVALID_CURSOR' });
    expect(inboundCursor(sealed, 'tenant-a', undefined)).toBe(sealed);
  });

  it('outbound: lastEvaluatedKey and nextCursor are sealed; other fields, empty values and non-objects are left alone', () => {
    const body = { items: [{ id: 1 }], lastEvaluatedKey: raw, nextCursor: raw, cursor: 'x', hasMore: true };
    const out = sealResponseCursors(body, 'tenant-a', SECRET);
    expect(openCursor(out.lastEvaluatedKey, 'tenant-a', SECRET)).toBe(raw);
    expect(openCursor(out.nextCursor, 'tenant-a', SECRET)).toBe(raw);
    expect(out).toMatchObject({ items: [{ id: 1 }], cursor: 'x', hasMore: true });
    expect(sealResponseCursors({ lastEvaluatedKey: undefined }, 't', SECRET)).toEqual({ lastEvaluatedKey: undefined });
    expect(sealResponseCursors([1, 2], 't', SECRET)).toEqual([1, 2]);
    expect(sealResponseCursors(body, 't', undefined)).toBe(body);
  });
});

describe('OpaqueCursorInterceptor (CORE-13.B09)', () => {
  afterEach(() => { delete process.env.CURSOR_KEY; });
  function run(req: { query: Record<string, unknown>; user?: { tenantId?: string } }, body: unknown) {
    const ctx = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
    let seenQuery: Record<string, unknown> = {};
    const next: CallHandler = { handle: () => { seenQuery = { ...req.query }; return of(body); } };
    return lastValueFrom(new OpaqueCursorInterceptor().intercept(ctx, next)).then((out) => ({ out: out as Record<string, string>, seenQuery }));
  }

  it('opens the incoming cursor before the handler and seals the outgoing one', async () => {
    process.env.CURSOR_KEY = SECRET;
    const sealed = sealCursor(raw, 'tenant-a', SECRET);
    const { out, seenQuery } = await run({ query: { cursor: sealed, limit: '20' }, user: { tenantId: 'tenant-a' } }, { items: [], lastEvaluatedKey: raw });
    expect(seenQuery).toEqual({ cursor: raw, limit: '20' });
    expect(openCursor(out.lastEvaluatedKey, 'tenant-a', SECRET)).toBe(raw);
  });

  it('CORE-13.B10: a raw incoming cursor is a 400 before the handler runs', async () => {
    process.env.CURSOR_KEY = SECRET;
    const ctx = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ query: { cursor: raw }, user: { tenantId: 'tenant-a' } }) }) } as unknown as ExecutionContext;
    const handle = jest.fn();
    expect(() => new OpaqueCursorInterceptor().intercept(ctx, { handle })).toThrow(BadRequestException);
    expect(handle).not.toHaveBeenCalled();
  });

  it('a tampered incoming cursor is a 400 before the handler runs', async () => {
    process.env.CURSOR_KEY = SECRET;
    const ctx = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ query: { lastEvaluatedKey: 'c1.AAAA' }, user: { tenantId: 'tenant-a' } }) }) } as unknown as ExecutionContext;
    const handle = jest.fn();
    expect(() => new OpaqueCursorInterceptor().intercept(ctx, { handle })).toThrow(BadRequestException);
    expect(handle).not.toHaveBeenCalled();
  });

  it('no authenticated tenant, or no key: the request and response pass unchanged', async () => {
    process.env.CURSOR_KEY = SECRET;
    const noTenant = await run({ query: { cursor: raw } }, { lastEvaluatedKey: raw });
    expect(noTenant.seenQuery).toEqual({ cursor: raw });
    expect(noTenant.out.lastEvaluatedKey).toBe(raw);
    delete process.env.CURSOR_KEY;
    const noKey = await run({ query: { cursor: raw }, user: { tenantId: 'tenant-a' } }, { lastEvaluatedKey: raw });
    expect(noKey.out.lastEvaluatedKey).toBe(raw);
  });
});
