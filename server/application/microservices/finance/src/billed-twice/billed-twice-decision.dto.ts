import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const id = z.string().trim().min(1).max(64);

export const billedTwiceDecisionSchema = z
  .object({
    studentId: id,
    feeStructureId: id,
    invoiceIds: z.array(id).min(2).max(10),
    decision: z.enum(['keep_both', 'void_requested']),
    reason: z.string().trim().min(1).max(500),
    voidInvoiceId: id.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (new Set(v.invoiceIds).size < 2) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['invoiceIds'], message: 'a pair needs two different invoices' });
    }
    if (v.decision === 'void_requested' && (!v.voidInvoiceId || !v.invoiceIds.includes(v.voidInvoiceId))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['voidInvoiceId'], message: 'voidInvoiceId must be one of invoiceIds' });
    }
    if (v.decision === 'keep_both' && v.voidInvoiceId !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['voidInvoiceId'], message: 'keep_both voids nothing' });
    }
  });

export type BilledTwiceDecisionInput = z.infer<typeof billedTwiceDecisionSchema>;
export class BilledTwiceDecisionDtoZ extends createZodDto(billedTwiceDecisionSchema) {}

export interface BilledTwiceDecisionView {
  pairKey: string;
  schoolId: string;
  studentId: string;
  feeStructureId: string;
  invoiceIds: string[];
  decision: 'keep_both' | 'void_requested';
  /** settled: both bills stand. waiting: a void of one waits for the principal. */
  state: 'settled' | 'waiting';
  reason: string;
  voidInvoiceId: string | null;
  voidRequestId: string | null;
  decidedBy: string;
  decidedByRole: string | null;
  decidedAt: string;
  version: number;
}
