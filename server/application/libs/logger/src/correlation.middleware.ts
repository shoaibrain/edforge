/**
 * Correlation ID Middleware
 *
 * Runs every HTTP request inside an AsyncLocalStorage log context and writes
 * one summary line when the response finishes.
 *
 * - `correlationId`: the caller's `x-correlation-id` / `x-request-id` when it
 *   is a plain token, else the API Gateway request id of this invocation, else
 *   a fresh uuid. The API Gateway id is also kept as `apiRequestId`, the same
 *   value as `requestId` in the stage access log, so a service line joins to
 *   its access-log line.
 * - `tenantId` / `userId` are never read from request headers (the client
 *   sets those). The JWT strategy adds the verified values after sign-in.
 * - `requestPath` carries no query string (queries hold search text and
 *   names) and no path secret (`safeRequestPath`).
 */

import { Logger } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { v4 as uuid } from 'uuid';
import { asyncLocalStorage, LogContext } from './async-context';
import { safeRequestPath } from './mask';

declare global {
  namespace Express {
    interface Request {
      correlationId: string;
      requestStartTime: number;
    }
  }
}

export const CORRELATION_ID_HEADER = 'x-correlation-id';
export const REQUEST_ID_HEADER = 'x-request-id';

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

let invocationRequestId: string | undefined;

/**
 * Called by each Lambda entry before it hands the event to Express; one
 * execution environment serves one invocation at a time.
 */
export function setInvocationRequestId(event: unknown): void {
  const id = (event as { requestContext?: { requestId?: unknown } } | undefined)?.requestContext?.requestId;
  invocationRequestId = typeof id === 'string' && SAFE_ID.test(id) ? id : undefined;
}

function headerId(value: string | string[] | undefined): string | undefined {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === 'string' && SAFE_ID.test(v) ? v : undefined;
}

const httpLogger = new Logger('HTTP');

/** A successful read at least this slow still gets its summary line. */
export const SLOW_REQUEST_MS = 1000;

/**
 * Successful fast reads are most of the traffic and carry nothing a reader needs, so their summary
 * line is dropped to keep log ingestion inside the CloudWatch free tier. Writes, slow requests,
 * 4xx, 5xx and aborted requests always log. LOG_REQUEST_SUMMARY=all logs every request again.
 */
export function summaryWanted(method: string | undefined, durationMs: number): boolean {
  if (process.env.LOG_REQUEST_SUMMARY === 'all') return true;
  const read = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  return !read || durationMs >= SLOW_REQUEST_MS;
}

export function correlationMiddleware(req: Request, res: Response, next: NextFunction): void {
  const apiRequestId = invocationRequestId;
  const correlationId =
    headerId(req.headers[CORRELATION_ID_HEADER]) ??
    headerId(req.headers[REQUEST_ID_HEADER]) ??
    apiRequestId ??
    uuid();

  const requestStartTime = Date.now();
  req.correlationId = correlationId;
  req.requestStartTime = requestStartTime;

  res.setHeader(CORRELATION_ID_HEADER, correlationId);

  const logContext: LogContext = {
    correlationId,
    apiRequestId,
    requestMethod: req.method,
    requestPath: safeRequestPath(req.originalUrl || req.url || ''),
    requestStartTime,
  };

  let written = false;
  const writeSummary = (aborted: boolean) => {
    if (written) return;
    written = true;
    const line = {
      action: 'request',
      status: res.statusCode,
      durationMs: Date.now() - requestStartTime,
      correlationId: logContext.correlationId,
      tenantId: logContext.tenantId,
      userId: logContext.userId,
      apiRequestId: logContext.apiRequestId,
      method: logContext.requestMethod,
      path: logContext.requestPath,
      ...(aborted && { aborted: true }),
    };
    if (res.statusCode >= 500) httpLogger.error(line);
    else if (aborted || res.statusCode >= 400) httpLogger.warn(line);
    else if (summaryWanted(logContext.requestMethod, line.durationMs)) httpLogger.log(line);
  };
  res.on('finish', () => writeSummary(false));
  // 'close' without 'finish': the connection ended before the response was sent.
  res.on('close', () => writeSummary(true));

  asyncLocalStorage.run(logContext, () => {
    next();
  });
}
