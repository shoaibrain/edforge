import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { CalendarFeedsController } from './calendar-feeds.controller';
import { REDACTED_FEED_PATH, redactFeedPath } from './calendar-feeds.module';
import { asyncLocalStorage, getLogContext } from '@app/logger';

function res() {
  const r: any = { headers: {} as Record<string, string> };
  r.setHeader = jest.fn((k: string, v: string) => { r.headers[k.toLowerCase()] = v; return r; });
  r.status = jest.fn((s: number) => { r.statusCode = s; return r; });
  r.json = jest.fn((b: unknown) => { r.body = b; return r; });
  r.send = jest.fn((b: unknown) => { r.body = b; return r; });
  return r;
}

describe('CalendarFeedsController', () => {
  const tenant = { userId: 'u1', tenantId: 't', email: 'e', globalRole: 'User', username: 'e' } as any;
  const req = { headers: { authorization: 'Bearer jwt' } } as any;

  it('guards list, create and revoke with the JWT guard and leaves the feed route open (like GET /tenants/lookup)', () => {
    const guards = (name: keyof CalendarFeedsController) => Reflect.getMetadata(GUARDS_METADATA, CalendarFeedsController.prototype[name]);
    for (const name of ['list', 'createOrRotate', 'revoke'] as const) expect(guards(name)).toEqual([JwtAuthGuard]);
    expect(guards('feed')).toBeUndefined();
    expect(Reflect.getMetadata(GUARDS_METADATA, CalendarFeedsController)).toBeUndefined();
  });

  it('list wraps the service list and never adds a token', async () => {
    const feeds = { list: jest.fn().mockResolvedValue([{ schoolId: 's', createdAt: 'c', lastRotatedAt: null }]) };
    const out = await new CalendarFeedsController(feeds as any).list(tenant, req);
    expect(out).toEqual({ items: [{ schoolId: 's', createdAt: 'c', lastRotatedAt: null }] });
    expect(feeds.list).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't', userId: 'u1', jwtToken: 'jwt' }));
  });

  it('serves the feed as text/calendar with a private 15-minute cache', async () => {
    const feeds = { render: jest.fn().mockResolvedValue('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n') };
    const r = res();
    await new CalendarFeedsController(feeds as any).feed(`${'a'.repeat(43)}.ics`, r);
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('text/calendar; charset=utf-8');
    expect(r.headers['cache-control']).toBe('private, max-age=900');
    expect(r.body).toContain('BEGIN:VCALENDAR');
  });

  it('answers a refused token with a bare 404 (not a thrown exception, so the path is never logged by the filter)', async () => {
    const r = res();
    await new CalendarFeedsController({ render: jest.fn().mockResolvedValue(null) } as any).feed('nope', r);
    expect(r.statusCode).toBe(404);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(r.body)).not.toContain('nope');
  });

  it('answers a read failure with a 503 without rethrowing', async () => {
    const r = res();
    await new CalendarFeedsController({ render: jest.fn().mockRejectedValue(new Error('ddb')) } as any).feed('x', r);
    expect(r.statusCode).toBe(503);
  });

  it('the feed route\'s middleware replaces the request path in the log context', () => {
    asyncLocalStorage.run({ correlationId: 'c', requestPath: '/calendar-feeds/secret.ics' }, () => {
      const next = jest.fn();
      redactFeedPath({} as any, {} as any, next);
      expect(getLogContext()?.requestPath).toBe(REDACTED_FEED_PATH);
      expect(next).toHaveBeenCalled();
    });
  });
});
