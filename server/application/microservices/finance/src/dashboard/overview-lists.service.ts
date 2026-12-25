import { Injectable, Logger } from '@nestjs/common';
import { localIsoDate } from '@app/common-utils';
import type { PaymentsSummary } from '@aibrains/shared-types';
import type { RequestContext } from '../common/entities/base.entity';
import { financeFlagOn } from '../common/flags/finance-flags';
import { IdentityClientService } from '../common/services/identity-client.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import { PaymentsService } from '../payments/payments.service';
import { PaymentsSummaryService } from '../payments/payments-summary.service';
import { DashboardService } from './dashboard.service';

/** A family is phoned once it is more than 30 days late, as the overview draws it. */
const LATE_FROM_DAYS = 31;
const LATEST = 5;
const PAYMENTS_READ = 100;
const KEPT = new Set(['completed', 'partially_refunded']);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface OverviewLists {
  /** Every account more than 30 days late, with who to phone. */
  late?: Array<Record<string, unknown>>;
  today?: PaymentsSummary;
  /** Today's payments that kept their money, newest first. */
  latest?: unknown[];
  term?: { collectedOnBills: number; totalInvoiced: number; truncated: boolean };
  /** The lists that could not be read. An absent one is never an empty one. */
  unread: Array<'late' | 'today' | 'latest' | 'term'>;
}

/**
 * The lists of the Finance overview in one read (flag `finPageReads`). Each
 * comes from the service behind its own page (Accounts, Payments, the
 * dashboard summary), so the figures cannot disagree with those pages.
 */
@Injectable()
export class OverviewListsService {
  private readonly logger = new Logger(OverviewListsService.name);

  constructor(
    private readonly dashboard: DashboardService,
    private readonly studentAccounts: StudentAccountsService,
    private readonly paymentsSummary: PaymentsSummaryService,
    private readonly payments: PaymentsService,
    private readonly identity: IdentityClientService,
  ) {}

  async read(schoolId: string, context: RequestContext, term: { from?: string; to?: string } = {}): Promise<OverviewLists | undefined> {
    if (!(await financeFlagOn('finPageReads', context.tenantId).catch(() => false))) return undefined;
    const zone = (await this.identity.getTenantTimezone(context).catch(() => null)) || 'UTC';
    const today = localIsoDate(zone);
    const out: OverviewLists = { unread: [] };
    const list = async <T>(name: OverviewLists['unread'][number], read: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await read();
      } catch (err) {
        this.logger.warn(`overview: ${name} unread: ${err instanceof Error ? err.message : String(err)}`);
        out.unread.push(name);
        return undefined;
      }
    };
    const askTerm = !!term.from && !!term.to && ISO_DATE.test(term.from) && ISO_DATE.test(term.to);

    const [late, summary, latest, termSummary] = await Promise.all([
      list('late', async () => {
        const page = await this.studentAccounts.list(schoolId, context, {
          sort: 'owed', minDaysLate: LATE_FROM_DAYS, include: 'payerContact', unpaged: true,
        });
        if (page.partial) throw new Error('the account list is partial');
        return (page.items as unknown as Array<Record<string, unknown>>).map((a) => ({
          id: a.accountId ?? a.id,
          studentId: a.studentId,
          studentName: a.studentName,
          familyId: a.familyId,
          oldestDaysLate: a.oldestDaysLate,
          overdueAmount: a.overdueAmount,
          payerContact: a.payerContact,
        }));
      }),
      list('today', () => this.paymentsSummary.getSummary(schoolId, context, { from: today, to: today })),
      list('latest', async () => {
        const page = await this.payments.listBySchool(schoolId, context, { limit: PAYMENTS_READ });
        const when = (p: { paidAt?: string | null; createdAt: string }) => p.paidAt ?? p.createdAt;
        return page.items
          .filter((p) => KEPT.has(p.status) && localIsoDate(zone, new Date(when(p))) === today)
          .sort((a, b) => when(b).localeCompare(when(a)))
          .slice(0, LATEST);
      }),
      askTerm ? list('term', () => this.dashboard.getSummary(schoolId, context, { from: term.from, to: term.to })) : Promise.resolve(undefined),
    ]);
    if (late) out.late = late;
    if (summary) out.today = summary;
    if (latest) out.latest = latest;
    if (termSummary) {
      out.term = { collectedOnBills: termSummary.collectedOnBills, totalInvoiced: termSummary.totalInvoiced, truncated: termSummary.truncated };
    }
    return out;
  }
}
