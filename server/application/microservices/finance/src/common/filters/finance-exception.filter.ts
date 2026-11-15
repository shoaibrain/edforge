import { ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import { GlobalExceptionFilter, zodIssueDomainCode } from '@app/exceptions';
import { FinanceErrors } from '../errors/finance-errors';

export const FINANCE_METRIC_NAMESPACE = 'EdForge/Finance';
export const FINANCE_DOMAIN_ERROR_METRIC = 'FinanceDomainError';
export const FINANCE_SERVER_ERROR_METRIC = 'FinanceServerError';

const KNOWN_CODES: ReadonlySet<string> = new Set(Object.values(FinanceErrors));

/** The finance domain code an exception carries in its response body, if any. */
export function financeErrorCode(exception: unknown): string | undefined {
  if (!(exception instanceof HttpException)) return undefined;
  const body = exception.getResponse();
  if (typeof body !== 'object' || body === null) return undefined;
  const { code: own, errors } = body as { code?: unknown; errors?: unknown };
  const code = typeof own === 'string' ? own : zodIssueDomainCode(errors)?.code;
  return typeof code === 'string' && KNOWN_CODES.has(code) ? code : undefined;
}

/**
 * One CloudWatch Embedded Metric Format record: `FinanceDomainError` = 1,
 * dimensioned by `Code`. Lambda extracts metrics from EMF log lines with no
 * PutMetricData call, so this needs no IAM grant and cannot slow or fail the
 * request. `Code` is bounded by `FinanceErrors`, so the cardinality is fixed.
 * It also publishes with no dimension (FIN-9.10): the total is one series an
 * alarm can read, since alarms cannot SEARCH across codes.
 */
export function domainErrorEmf(code: string, status: number, at: number = Date.now()): string {
  return JSON.stringify({
    _aws: {
      Timestamp: at,
      CloudWatchMetrics: [
        {
          Namespace: FINANCE_METRIC_NAMESPACE,
          Dimensions: [['Code'], []],
          Metrics: [{ Name: FINANCE_DOMAIN_ERROR_METRIC, Unit: 'Count' }],
        },
      ],
    },
    Code: code,
    HttpStatus: status,
    [FINANCE_DOMAIN_ERROR_METRIC]: 1,
  });
}

/**
 * FIN-9.10 — `FinanceServerError` = 1 for a response the filter sends with a
 * 5xx status, by `HttpStatus`, and in total. A thrown non-HTTP error is the
 * 500 the GlobalExceptionFilter turns it into. Under serverless-express such
 * a response is not a Lambda error, so the functions-errors alarm misses it.
 */
export function serverErrorEmf(status: number, at: number = Date.now()): string {
  return JSON.stringify({
    _aws: {
      Timestamp: at,
      CloudWatchMetrics: [
        {
          Namespace: FINANCE_METRIC_NAMESPACE,
          Dimensions: [['HttpStatus'], []],
          Metrics: [{ Name: FINANCE_SERVER_ERROR_METRIC, Unit: 'Count' }],
        },
      ],
    },
    HttpStatus: String(status),
    [FINANCE_SERVER_ERROR_METRIC]: 1,
  });
}

/** The status the GlobalExceptionFilter answers with. */
function responseStatus(exception: unknown): number {
  return exception instanceof HttpException ? exception.getStatus() : 500;
}

/**
 * The shared GlobalExceptionFilter, plus one metric per finance domain error
 * code, so a spike in refusals (e.g. CONCURRENT_UPDATE, PAYMENT_EXCEEDS_ALLOCATABLE)
 * is visible without reading logs.
 */
@Catch()
export class FinanceExceptionFilter extends GlobalExceptionFilter {
  constructor(private readonly writeLine: (line: string) => void = (line) => process.stdout.write(`${line}\n`)) {
    super();
  }

  override catch(exception: unknown, host: ArgumentsHost): void {
    try {
      const code = financeErrorCode(exception);
      if (code) this.writeLine(domainErrorEmf(code, (exception as HttpException).getStatus()));
      const status = responseStatus(exception);
      if (status >= 500) this.writeLine(serverErrorEmf(status));
    } catch {
      // Instrumentation never changes the response.
    }
    super.catch(exception, host);
  }
}
