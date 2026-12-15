/**
 * Collection notes (#1875): the dated record of every reminder sent and every
 * promise to pay, per student account. Immutable rows: a change is a new row.
 */

import { z } from 'zod';
import { uuidSchema } from '../common';

export const collectionChannelEnum = z.enum(['whatsapp', 'in_app', 'push', 'phone', 'visit', 'other']);
export type CollectionChannel = z.infer<typeof collectionChannelEnum>;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const createCollectionNoteSchema = z
  .object({
    kind: z.enum(['notice', 'promise', 'promise_cancelled']),
    studentId: uuidSchema,
    /** notice: how the family was reached. */
    channel: collectionChannelEnum.optional(),
    /** notice: what was sent or said (required); promise and cancel: an optional note. */
    text: z.string().trim().max(1000).optional(),
    /** promise: what they will pay, and by when (school date, today to 90 days ahead). */
    amount: z.number().positive().max(10_000_000).optional(),
    promisedDate: isoDate.optional(),
    /** promise_cancelled: the promise it ends. */
    promiseId: uuidSchema.optional(),
  })
  .superRefine((v, ctx) => {
    const need = (ok: boolean, path: string, message: string) => {
      if (!ok) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    };
    if (v.kind === 'notice') {
      need(!!v.channel, 'channel', 'channel is required for a notice');
      need(!!v.text, 'text', 'text is required for a notice');
    } else if (v.kind === 'promise') {
      need(v.amount !== undefined, 'amount', 'amount is required for a promise');
      need(!!v.promisedDate, 'promisedDate', 'promisedDate is required for a promise');
    } else {
      need(!!v.promiseId, 'promiseId', 'promiseId is required to cancel a promise');
    }
  });
export type CreateCollectionNoteDto = z.infer<typeof createCollectionNoteSchema>;

/** `pending`: the date has not passed. `kept`: payments since the promise cover it. `broken`: date passed, not covered. `superseded`: a newer promise replaced it. */
export const promiseStateEnum = z.enum(['pending', 'kept', 'broken', 'cancelled', 'superseded']);
export type PromiseState = z.infer<typeof promiseStateEnum>;

export const collectionNoteSchema = z.object({
  id: uuidSchema,
  kind: z.enum(['notice', 'promise', 'promise_cancelled']),
  schoolId: uuidSchema,
  studentId: uuidSchema,
  channel: collectionChannelEnum.optional(),
  text: z.string().optional(),
  amount: z.number().optional(),
  promisedDate: isoDate.optional(),
  promiseId: uuidSchema.optional(),
  promiseState: promiseStateEnum.optional(),
  createdAt: z.string(),
  createdBy: z.string(),
});
export type CollectionNote = z.infer<typeof collectionNoteSchema>;
