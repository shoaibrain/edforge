/**
 * #1935 — the transport fee link to finance. A route may carry a transport fee
 * (an opt-in finance fee structure); a student's time on a route with a fee is
 * then billed through finance's own student fee assignment, which every
 * invoicing path already reads. Like hostel fees, academics never writes the
 * finance table: each billing period is a `TRANSPORT_FEE#` row written in the
 * same transaction as the assignment, with `sync: pending`, and sent to
 * finance's internal `residential-fees` webhook (feeType transport). Finance
 * writes the period as given, so a resend changes nothing; a failed send
 * stays pending and is retried on the student's next read or change.
 * Billed from the day the assignment starts through the day before a move to a
 * route with another fee, or through the day the student is taken off.
 */
import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { HttpClientService } from '@app/http-client';
import type { RequestContext } from '../common/entities/base.entity';
import { FinanceWebhooks } from '../enrollment/finance-webhooks';

export interface TransportFeePeriod {
  periodId: string;
  studentId: string;
  routeId: string;
  feeStructureId: string;
  from: string;
  to?: string;
  sync: 'pending' | 'done';
  updatedAt: string;
}

const BATCH = 10;

@Injectable()
export class TransportFeesService {
  private readonly logger = new Logger(TransportFeesService.name);
  private readonly webhooks: FinanceWebhooks;
  private readonly env: NodeJS.ProcessEnv = process.env;

  constructor(http: HttpClientService) {
    this.webhooks = new FinanceWebhooks(http);
  }

  /** Finance confirms the fee is this school's live opt-in transport fee, or the link is refused. */
  async check(schoolId: string, feeStructureId: string, context: RequestContext): Promise<void> {
    if (!this.env.INTERNAL_API_KEY) throw this.unavailable();
    try {
      await this.webhooks.post('residential-fees', { schoolId, feeType: 'transport', checkFeeStructureIds: [feeStructureId] }, context);
    } catch (err: unknown) {
      const res = (err as { response?: { status?: number; data?: Record<string, unknown> } }).response;
      if (res?.status === 400) {
        throw new BadRequestException({
          code: 'TRANSPORT_FEE_INVALID',
          message: 'The route\'s fee must be an active opt-in transport fee of this school',
          meta: { feeStructureId, ...(typeof res.data?.reason === 'string' && { reason: res.data.reason }) },
        });
      }
      this.logger.warn({ action: 'transport.fee_check_failed', schoolId, status: res?.status });
      throw this.unavailable();
    }
  }

  /** Hands the periods to finance. Never throws: false leaves them pending. */
  async send(schoolId: string, periods: TransportFeePeriod[], context: RequestContext): Promise<boolean> {
    if (!periods.length) return true;
    if (!this.env.INTERNAL_API_KEY) {
      this.logger.warn({ action: 'transport.fee_sync_skipped', schoolId, reason: 'no_internal_key', periods: periods.length });
      return false;
    }
    try {
      for (let i = 0; i < periods.length; i += BATCH) {
        await this.webhooks.post('residential-fees', {
          schoolId,
          feeType: 'transport',
          periods: periods.slice(i, i + BATCH).map((p) => ({
            residencyId: p.periodId, studentId: p.studentId, feeStructureId: p.feeStructureId, effectiveFrom: p.from, ...(p.to && { effectiveTo: p.to }),
          })),
        }, context);
      }
      return true;
    } catch (err: unknown) {
      const res = (err as { response?: { status?: number; data?: Record<string, unknown> } }).response;
      this.logger.error({
        action: 'transport.fee_sync_failed', schoolId, status: res?.status,
        code: typeof res?.data?.code === 'string' ? res.data.code : undefined,
        periodIds: periods.map((p) => p.periodId),
      });
      return false;
    }
  }

  private unavailable() {
    return new ServiceUnavailableException({ code: 'TRANSPORT_FEE_CHECK_UNAVAILABLE', message: 'Finance could not confirm the fee just now; try again' });
  }
}
