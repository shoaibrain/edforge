/**
 * #1947 — hostel fees. A residence may link the school's opt-in hostel fee
 * (a finance fee structure); each stay there is then billed through finance's
 * own student fee assignment, which every invoicing path already reads.
 * Academics never writes the finance table: it sends each stay's billing
 * period to finance's internal `residential-fees` webhook. The stay is written
 * first with `feeSync: pending`, so a failed send is visible and can be resent;
 * finance writes the period as given, so a resend changes nothing.
 */
import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { HttpClientService } from '@app/http-client';
import type { RequestContext } from '../common/entities/base.entity';
import { FinanceWebhooks } from '../enrollment/finance-webhooks';

export interface StayFee {
  feeStructureId: string;
  /** First billed day; a move to a residence with the same fee keeps it. */
  from: string;
  /** Last billed day, once the stay has ended. */
  to?: string;
  /** Ended by a move to a residence with the same fee: the next stay carries the period. */
  handedOn?: boolean;
}

export interface FeePeriod {
  residencyId: string;
  studentId: string;
  feeStructureId: string;
  effectiveFrom: string;
  effectiveTo?: string;
}

/** The period finance should hold for a stay: none, the open period of a live stay, or the closed one of an ended stay. */
export function feePeriods(stay: { residencyId: string; studentId: string; status: 'active' | 'ended'; fee?: StayFee }): FeePeriod[] {
  const fee = stay.fee;
  if (!fee || fee.handedOn) return [];
  return [{
    residencyId: stay.residencyId, studentId: stay.studentId, feeStructureId: fee.feeStructureId, effectiveFrom: fee.from,
    ...(stay.status === 'ended' && fee.to && { effectiveTo: fee.to }),
  }];
}

/** The day before an ISO date. */
export function dayBefore(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

@Injectable()
export class ResidentialFeesService {
  private readonly logger = new Logger(ResidentialFeesService.name);
  private readonly webhooks: FinanceWebhooks;

  private readonly env: NodeJS.ProcessEnv = process.env;

  constructor(http: HttpClientService) {
    this.webhooks = new FinanceWebhooks(http);
  }

  /** Finance confirms the fee is this school's live opt-in hostel fee, or the link is refused. */
  async check(schoolId: string, feeStructureId: string, context: RequestContext): Promise<void> {
    if (!this.env.INTERNAL_API_KEY) throw this.unavailable();
    try {
      await this.webhooks.post('residential-fees', { schoolId, checkFeeStructureIds: [feeStructureId] }, context);
    } catch (err: unknown) {
      const res = (err as { response?: { status?: number; data?: Record<string, unknown> } }).response;
      if (res?.status === 400) {
        throw new BadRequestException({
          code: 'HOSTEL_FEE_INVALID',
          message: 'Link an active opt-in hostel fee of this school',
          meta: { feeStructureId, ...(typeof res.data?.reason === 'string' && { reason: res.data.reason }) },
        });
      }
      this.logger.warn({ action: 'residential.fee_check_failed', schoolId, status: res?.status });
      throw this.unavailable();
    }
  }

  /** Hands the periods to finance. Never throws: false leaves the stays pending. */
  async send(schoolId: string, periods: FeePeriod[], context: RequestContext): Promise<boolean> {
    if (!periods.length) return true;
    if (!this.env.INTERNAL_API_KEY) {
      this.logger.warn({ action: 'residential.fee_sync_skipped', schoolId, reason: 'no_internal_key', periods: periods.length });
      return false;
    }
    try {
      await this.webhooks.post('residential-fees', { schoolId, periods }, context);
      return true;
    } catch (err: unknown) {
      const res = (err as { response?: { status?: number; data?: Record<string, unknown> } }).response;
      this.logger.error({
        action: 'residential.fee_sync_failed', schoolId, status: res?.status,
        code: typeof res?.data?.code === 'string' ? res.data.code : undefined,
        residencyIds: periods.map((p) => p.residencyId),
      });
      return false;
    }
  }

  private unavailable() {
    return new ServiceUnavailableException({ code: 'HOSTEL_FEE_CHECK_UNAVAILABLE', message: 'Finance could not confirm the fee just now; try again' });
  }
}
