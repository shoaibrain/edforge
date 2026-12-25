import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { HttpClientService } from '@app/http-client';
import type { RequestContext } from '../../common/entities/base.entity';

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Finance's recorded invoice or receipt send, checked again here before a word of it reaches a family. */
export const financeBillingMessageSchema = z.object({
  messageId: z.string().regex(/^[0-9a-f]{32}$/),
  kind: z.enum(['invoice', 'receipt']),
  documentId: z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/),
  studentId: z.string().uuid(),
  number: z.string().min(1).max(40).regex(/^[A-Za-z0-9._/#-]+$/),
  amountPaisa: z.number().int().positive().max(100_000_000_000),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  dueDate: isoDay.optional(),
  paidOn: isoDay.optional(),
});
export type FinanceBillingMessage = z.infer<typeof financeBillingMessageSchema>;

/**
 * #2360 — reads a recorded invoice or receipt send from finance
 * (`GET /finance/schools/{schoolId}/billing-messages/{kind}/{id}/{messageId}`)
 * with the caller's own token, so finance checks the caller's role again and
 * answers only a send it has recorded and not yet delivered. Null when none.
 */
@Injectable()
export class FinanceBillingMessageReader {
  private readonly financeUrl = process.env.FINANCE_SERVICE_URL || 'http://finance-api.default.sc:3010';

  constructor(private readonly http: HttpClientService) {}

  async message(schoolId: string, kind: 'invoice' | 'receipt', documentId: string, messageId: string, context: RequestContext): Promise<FinanceBillingMessage | null> {
    const path = [schoolId, 'billing-messages', kind, documentId, messageId].map(encodeURIComponent).join('/');
    try {
      const r = await this.http.get<unknown>(`${this.financeUrl}/finance/schools/${path}`, {}, context);
      const parsed = financeBillingMessageSchema.safeParse(r.data);
      if (!parsed.success) throw new Error('finance answered a billing message this service cannot read');
      return parsed.data;
    } catch (error) {
      if ((error as { response?: { status?: number } }).response?.status === 404) return null;
      throw error;
    }
  }
}
