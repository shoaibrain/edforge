import { Injectable } from '@nestjs/common';
import { HttpClientService } from '@app/http-client';
import type { RequestContext } from '../common/entities/base.entity';

export interface FinanceInvoiceLine { id: string; feeType?: string; description: string; total: number; isCustom?: boolean }
export interface FinanceInvoice { id: string; studentId: string; status: string; lineItems: FinanceInvoiceLine[] }

/**
 * #1936 — reads one finance invoice with the caller's own token, so a fine is
 * marked billed only against an invoice the caller can see in finance
 * (`billing:view` at the school). Null when finance has no such invoice.
 */
@Injectable()
export class FinanceInvoiceReader {
  private readonly financeUrl = process.env.FINANCE_SERVICE_URL || 'http://finance-api.default.sc:3010';

  constructor(private readonly http: HttpClientService) {}

  async invoice(schoolId: string, invoiceId: string, context: RequestContext): Promise<FinanceInvoice | null> {
    try {
      const r = await this.http.get<FinanceInvoice>(`${this.financeUrl}/finance/schools/${encodeURIComponent(schoolId)}/invoices/${encodeURIComponent(invoiceId)}`, {}, context);
      return r.data ?? null;
    } catch (error) {
      if ((error as { response?: { status?: number } }).response?.status === 404) return null;
      throw error;
    }
  }
}
