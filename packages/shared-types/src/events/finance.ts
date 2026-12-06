import { z } from 'zod';

import { baseEventSchema } from './base';

// Finance publishes these PascalCase family-billing lifecycle types; the
// analytics aggregator keys on the literal EventBridge DetailType names, so
// they are registered under the emitted names (#469, mirroring staff.ts).

export const agreementCreatedSchema = baseEventSchema.extend({
  eventType: z.literal('AgreementCreated'),
  schoolId: z.string().min(1),
  agreementId: z.string().min(1),
  title: z.string().min(1),
});

export const agreementActivatedSchema = baseEventSchema.extend({
  eventType: z.literal('AgreementActivated'),
  schoolId: z.string().min(1),
  agreementId: z.string().min(1),
  studentIds: z.array(z.string().min(1)),
});

export const invoiceGeneratedSchema = baseEventSchema.extend({
  eventType: z.literal('InvoiceGenerated'),
  schoolId: z.string().min(1),
  invoiceId: z.string().min(1),
  invoiceNumber: z.string().min(1),
  studentId: z.string().min(1),
  grandTotal: z.number(),
});

export const invoiceStatusChangedSchema = baseEventSchema.extend({
  eventType: z.literal('InvoiceStatusChanged'),
  schoolId: z.string().min(1),
  invoiceId: z.string().min(1),
  previousStatus: z.string().min(1),
  newStatus: z.string().min(1),
});

export const paymentCompletedSchema = baseEventSchema.extend({
  eventType: z.literal('PaymentCompleted'),
  schoolId: z.string().min(1),
  paymentId: z.string().min(1),
  // Null for multi-target family payments spanning multiple invoices.
  invoiceId: z.string().min(1).nullable(),
  amount: z.number(),
  gateway: z.string().min(1),
});

export type AgreementCreatedEvent = z.infer<typeof agreementCreatedSchema>;
export type AgreementActivatedEvent = z.infer<typeof agreementActivatedSchema>;
export type InvoiceGeneratedEvent = z.infer<typeof invoiceGeneratedSchema>;
export type InvoiceStatusChangedEvent = z.infer<typeof invoiceStatusChangedSchema>;
export type PaymentCompletedEvent = z.infer<typeof paymentCompletedSchema>;
