/**
 * LILI-BUG #519 — structured log calls must not collapse to "[object Object]".
 *
 * Observed in production CloudWatch on 2026-09-25, on the deploy carrying
 * #506A:
 *
 *   [finance-service] [PaymentsService][<corr>] [object Object]
 *   [academics-service] [[object Object]][<corr>] Event published: StudentCreated
 *
 * Nest's LoggerService contract is `(message: any, context?: string)`, and both
 * slots reached `String()`. 81 call sites across finance and academics pass a
 * structured object as the MESSAGE (`{ action: 'payment.manual_recorded', ... }`)
 * and 17 pass one as the CONTEXT. Every one of them logged nothing usable.
 *
 * The intent at those call sites is right — they are structured-logging on
 * purpose — so this is fixed once in the logger rather than at ~100 sites.
 *
 * THIS MATTERS MORE AFTER #506B. `logEntry.message` is built BEFORE
 * `JSON.stringify`, so switching to JSON output does not rescue it: the
 * structured logs would ship `"message": "[object Object]"` permanently.
 */

import { StructuredLogger } from './logger.service';
import { EventEmitter } from 'events';
import { Logger } from '@nestjs/common';
import { correlationMiddleware, setInvocationRequestId } from './correlation.middleware';
import { safeRequestPath } from './mask';
import { getLogContext, updateLogContext } from './async-context';

describe('#519 — StructuredLogger normalizes structured input', () => {
  let out: string[];
  let errOut: string[];

  beforeEach(() => {
    out = [];
    errOut = [];
    jest.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(String(a[0])); });
    jest.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errOut.push(String(a[0])); });
  });
  afterEach(() => jest.restoreAllMocks());

  /** Production mode is the shape that actually ships; assert on the JSON. */
  function prodLogger(): StructuredLogger {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const l = new StructuredLogger('test-service');
    process.env.NODE_ENV = prev;
    return l;
  }

  it('never emits the literal string [object Object] for an object message', () => {
    prodLogger().log({ action: 'payment.manual_recorded', schoolId: 's1', amount: 3000 });
    expect(out).toHaveLength(1);
    expect(out[0]).not.toContain('[object Object]');
  });

  it("drops Nest's start-up info lines in production but keeps their warnings and other contexts", () => {
    const l = prodLogger();
    l.log('Mapped {/students, GET} route', 'RouterExplorer');
    l.log('AcademicsModule dependencies initialized', 'InstanceLoader');
    l.log('Student created: s-1', 'StudentsService');
    l.warn('Duplicate route', 'RouterExplorer');
    expect(out.map((o) => JSON.parse(o).context)).toEqual(['StudentsService', 'RouterExplorer']);
  });

  it('promotes `action` to the human-readable message', () => {
    prodLogger().log({ action: 'payment.manual_recorded', schoolId: 's1' });
    expect(JSON.parse(out[0]).message).toBe('payment.manual_recorded');
  });

  it('keeps every other key — the payload is the point of a structured log', () => {
    prodLogger().log({ action: 'payment.manual_recorded', schoolId: 's1', invoiceId: 'i1', amount: 3000 });
    const e = JSON.parse(out[0]);
    expect(e.metadata).toEqual({ schoolId: 's1', invoiceId: 'i1', amount: 3000 });
  });

  it('prefers an inner `message` over `action`, keeping action as metadata', () => {
    prodLogger().log({ action: 'x.y', message: 'human readable', extra: 1 });
    const e = JSON.parse(out[0]);
    expect(e.message).toBe('human readable');
    expect(e.metadata).toEqual({ action: 'x.y', extra: 1 });
  });

  it('falls back to a marker rather than [object Object] when there is no discriminator', () => {
    prodLogger().log({ foo: 'bar' });
    const e = JSON.parse(out[0]);
    expect(e.message).toBe('[structured]');
    expect(e.metadata).toEqual({ foo: 'bar' });
  });

  it('treats an object CONTEXT as metadata, not a context label', () => {
    // event-service.base.ts does exactly this: logger.log(`...`, { eventType, ... })
    prodLogger().log('Event published: StudentCreated', { eventType: 'StudentCreated', id: 'e1' });
    const e = JSON.parse(out[0]);
    expect(e.message).toBe('Event published: StudentCreated');
    expect(e.context).toBeUndefined();
    expect(e.metadata).toEqual({ eventType: 'StudentCreated', id: 'e1' });
  });

  it('still honours a STRING context — the ordinary path is unchanged', () => {
    prodLogger().log('plain message', 'PaymentsService');
    const e = JSON.parse(out[0]);
    expect(e.message).toBe('plain message');
    expect(e.context).toBe('PaymentsService');
    expect(e.metadata).toBeUndefined();
  });

  it('leaves a plain string message exactly as it was', () => {
    prodLogger().warn('something ordinary');
    expect(JSON.parse(out[0]).message).toBe('something ordinary');
  });

  it('applies to warn as well as log', () => {
    prodLogger().warn({ action: 'payment.manual_transaction_cancelled', detail: 'd' });
    const e = JSON.parse(out[0]);
    expect(e.level).toBe('warn');
    expect(e.message).toBe('payment.manual_transaction_cancelled');
  });

  it('normalizes an object handed to error() without inventing a stack', () => {
    prodLogger().error({ action: 'iemis.audit.emit_failure', type: 'student.descriptor.edited' });
    const e = JSON.parse(out[0]);
    expect(e.message).toBe('iemis.audit.emit_failure');
    expect(e.metadata).toEqual({ type: 'student.descriptor.edited' });
    // No trace was supplied, so no fabricated Error object.
    expect(e.error).toBeUndefined();
  });

  it('preserves a real Error stack on error() — the pre-existing contract', () => {
    const boom = new Error('kaboom');
    prodLogger().error(boom);
    const e = JSON.parse(out[0]);
    expect(e.message).toBe('kaboom');
    expect(e.error.name).toBe('Error');
    expect(e.error.stack).toContain('kaboom');
  });

  it('keeps the compliance token intact for the IEMIS metric filter', () => {
    // The CloudWatch MetricFilter keys off this literal text. It is emitted as
    // a plain string today; pin that normalization cannot disturb it.
    prodLogger().error('iemis.audit.emit_failure type=student.descriptor.edited tenant=t1 error=boom');
    expect(out[0]).toContain('iemis.audit.emit_failure');
  });
});

function fakeReq(headers: Record<string, string> = {}, url = '/students?name=Asha', method = 'GET') {
  return { headers, method, originalUrl: url, url } as any;
}

function fakeRes() {
  const res = new EventEmitter() as any;
  res.headers = {} as Record<string, string>;
  res.statusCode = 200;
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; };
  return res;
}

describe('correlationMiddleware (#1942)', () => {
  let lines: Array<{ level: string; entry: any }>;

  beforeEach(() => {
    lines = [];
    setInvocationRequestId(undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(function (m: any) { lines.push({ level: 'log', entry: { ...getLogContext(), ...m } }); });
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(function (m: any) { lines.push({ level: 'warn', entry: { ...getLogContext(), ...m } }); });
    jest.spyOn(Logger.prototype, 'error').mockImplementation(function (m: any) { lines.push({ level: 'error', entry: { ...getLogContext(), ...m } }); });
  });
  afterEach(() => jest.restoreAllMocks());

  it('uses the API Gateway request id when the caller sends none, and keeps it as apiRequestId', () => {
    setInvocationRequestId({ requestContext: { requestId: 'apigw-123' } });
    const req = fakeReq();
    const res = fakeRes();
    let seen: any;
    correlationMiddleware(req, res, () => { seen = { ...getLogContext() }; });
    expect(seen.correlationId).toBe('apigw-123');
    expect(seen.apiRequestId).toBe('apigw-123');
    expect(res.headers['x-correlation-id']).toBe('apigw-123');
  });

  it("prefers a well-formed caller id and ignores one that is not a plain token", () => {
    setInvocationRequestId({ requestContext: { requestId: 'apigw-1' } });
    let seen: any;
    correlationMiddleware(fakeReq({ 'x-correlation-id': 'browser-abc' }), fakeRes(), () => { seen = getLogContext(); });
    expect(seen.correlationId).toBe('browser-abc');
    expect(seen.apiRequestId).toBe('apigw-1');

    correlationMiddleware(fakeReq({ 'x-correlation-id': 'bad id\n{"level":"error"}' }), fakeRes(), () => { seen = getLogContext(); });
    expect(seen.correlationId).toBe('apigw-1');
  });

  it('never takes tenant or user from request headers', () => {
    let seen: any;
    correlationMiddleware(fakeReq({ 'x-tenant-id': 'other-tenant', 'x-user-id': 'someone' }), fakeRes(), () => { seen = getLogContext(); });
    expect(seen.tenantId).toBeUndefined();
    expect(seen.userId).toBeUndefined();
  });

  it('drops the query string from the logged path', () => {
    let seen: any;
    correlationMiddleware(fakeReq({}, '/students?name=Asha'), fakeRes(), () => { seen = getLogContext(); });
    expect(seen.requestPath).toBe('/students');
    expect(safeRequestPath('/a/b')).toBe('/a/b');
  });

  it('masks the calendar feed token, the only credential of that route, in the logged path', () => {
    let seen: any;
    correlationMiddleware(fakeReq({}, '/calendar-feeds/s3cr3t-token.ics?x=1'), fakeRes(), () => { seen = getLogContext(); });
    expect(seen.requestPath).toBe('/calendar-feeds/***');
    expect(safeRequestPath('/identity/calendar-feeds/abc/extra#h')).toBe('/identity/calendar-feeds/***/extra');
    expect(safeRequestPath('/public-inquiries/abcDEF_-123?x=1')).toBe('/public-inquiries/***');
    expect(safeRequestPath('/calendar-feeds')).toBe('/calendar-feeds');
  });

  it('writes one summary line on finish with the verified tenant and user added after sign-in', () => {
    setInvocationRequestId({ requestContext: { requestId: 'apigw-9' } });
    const res = fakeRes();
    correlationMiddleware(fakeReq(), res, () => {
      updateLogContext({ tenantId: 't-1', userId: 'u-1' });
    });
    res.statusCode = 404;
    res.emit('finish');
    expect(lines).toHaveLength(1);
    expect(lines[0].level).toBe('warn');
    expect(lines[0].entry).toMatchObject({
      action: 'request', status: 404, correlationId: 'apigw-9', apiRequestId: 'apigw-9',
      tenantId: 't-1', userId: 'u-1', requestMethod: 'GET', requestPath: '/students',
    });
    expect(typeof lines[0].entry.durationMs).toBe('number');
  });

  it('writes the summary line through the logger with the request context, not as duplicate fields', () => {
    const out: string[] = [];
    jest.restoreAllMocks();
    jest.spyOn(console, 'log').mockImplementation((m: string) => { out.push(m); });
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const logger = new StructuredLogger('svc');
      Logger.overrideLogger(logger);
      setInvocationRequestId({ requestContext: { requestId: 'apigw-7' } });
      const res = fakeRes();
      correlationMiddleware(fakeReq(), res, () => { updateLogContext({ tenantId: 't-2', userId: 'u-2' }); });
      res.emit('finish');
    } finally {
      process.env.NODE_ENV = prev;
      Logger.overrideLogger(false as any);
    }
    const entry = JSON.parse(out.find((l) => l.includes('"request"'))!);
    expect(entry).toMatchObject({
      message: 'request', context: 'HTTP', tenantId: 't-2', userId: 'u-2', apiRequestId: 'apigw-7',
      requestMethod: 'GET', requestPath: '/students', metadata: { status: 200 },
    });
    expect(entry.metadata.path).toBeUndefined();
    expect(entry.metadata.method).toBeUndefined();
  });

  it('logs 5xx at error and a successful write at info', () => {
    const a = fakeRes();
    correlationMiddleware(fakeReq(), a, () => undefined);
    a.statusCode = 502;
    a.emit('finish');
    const b = fakeRes();
    correlationMiddleware(fakeReq({}, '/students', 'POST'), b, () => undefined);
    b.emit('finish');
    expect(lines.map((l) => l.level)).toEqual(['error', 'log']);
  });

  it('writes one warn line marked aborted when the connection closes before the response finishes', () => {
    const res = fakeRes();
    correlationMiddleware(fakeReq(), res, () => undefined);
    res.emit('close');
    expect(lines).toHaveLength(1);
    expect(lines[0].level).toBe('warn');
    expect(lines[0].entry).toMatchObject({ action: 'request', aborted: true, requestPath: '/students' });
  });

  it('writes only the finish line when close follows a finished response', () => {
    const res = fakeRes();
    correlationMiddleware(fakeReq({}, '/students', 'POST'), res, () => undefined);
    res.emit('finish');
    res.emit('close');
    expect(lines).toHaveLength(1);
    expect(lines[0].level).toBe('log');
    expect(lines[0].entry.aborted).toBeUndefined();
  });
});