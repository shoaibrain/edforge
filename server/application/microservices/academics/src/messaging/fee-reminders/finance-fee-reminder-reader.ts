import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { HttpClientService } from '@app/http-client';
import type { RequestContext } from '../../common/entities/base.entity';

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const paisa = z.number().int().positive().max(100_000_000_000);

/** Finance's recorded reminder, checked again here before a word of it reaches a family. */
export const financeFeeReminderSchema = z.object({
  noteId: z.string().uuid(),
  studentId: z.string().uuid(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  totalPaisa: paisa,
  billCount: z.number().int().positive(),
  bills: z.array(z.object({
    invoiceNumber: z.string().min(1).max(40).regex(/^[A-Za-z0-9._/#-]+$/),
    amountDuePaisa: paisa,
    dueDate: isoDay.optional(),
  })).min(1).max(10),
});
export type FinanceFeeReminder = z.infer<typeof financeFeeReminderSchema>;

/**
 * #2359 — reads a recorded fee reminder from finance
 * (`GET /finance/schools/{schoolId}/fee-reminders/{noteId}`) with the caller's
 * own token, so finance checks the caller's role again and answers only a
 * reminder it has recorded and not yet delivered. Null when finance has none.
 */
@Injectable()
export class FinanceFeeReminderReader {
  private readonly financeUrl = process.env.FINANCE_SERVICE_URL || 'http://finance-api.default.sc:3010';

  constructor(private readonly http: HttpClientService) {}

  async reminder(schoolId: string, noteId: string, context: RequestContext): Promise<FinanceFeeReminder | null> {
    try {
      const r = await this.http.get<unknown>(`${this.financeUrl}/finance/schools/${encodeURIComponent(schoolId)}/fee-reminders/${encodeURIComponent(noteId)}`, {}, context);
      const parsed = financeFeeReminderSchema.safeParse(r.data);
      if (!parsed.success) throw new Error('finance answered a fee reminder this service cannot read');
      return parsed.data;
    } catch (error) {
      if ((error as { response?: { status?: number } }).response?.status === 404) return null;
      throw error;
    }
  }
}
