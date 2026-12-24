/**
 * Collection note (#1875): an immutable dated record of a reminder sent, a
 * promise to pay, or a cancelled promise.
 *
 * PK: tenantId
 * SK: COLLECTION#${schoolId}#${noteId}
 * GSI1PK: TENANT#{tid}#SCHOOL#{schoolId}
 * GSI1SK: COLLECTION#${studentId}#${createdAt}   (the school's notes, or one student's)
 */

import { v4 as uuid } from 'uuid';
import { BaseEntity, GSIKeyBuilder } from './base.entity';
import type { CollectionChannel } from '@aibrains/shared-types';

export type CollectionNoteKind = 'notice' | 'promise' | 'promise_cancelled';

export interface CollectionNoteEntity extends BaseEntity {
  entityType: 'COLLECTION_NOTE';
  noteId: string;
  kind: CollectionNoteKind;
  schoolId: string;
  studentId: string;
  channel?: CollectionChannel;
  text?: string;
  amount?: number;
  promisedDate?: string;
  /** The account's lifetime payments when the promise was made: later payments are measured against it. */
  totalPaidAtPromise?: number;
  /** For `promise_cancelled`: the promise it ends. */
  promiseId?: string;
  /** #2359: a reminder sent from finance, with the bills it named and who it was queued for. */
  reminder?: FeeReminderRecord;
  gsi1pk: string;
  gsi1sk: string;
}

export interface FeeReminderBill {
  invoiceId: string;
  invoiceNumber: string;
  amountDuePaisa: number;
  dueDate?: string;
}

/** `waiting`: on the school's WhatsApp list, not yet opened. `queued`: it reached the family. */
export type FeeReminderDeliveryState = 'pending' | 'waiting' | 'queued' | 'not_delivered';

/** Why the school's WhatsApp list cannot reach a family. */
export type FeeReminderUnreachable =
  | 'no_consent' | 'consent_withdrawn' | 'consent_phone_changed' | 'no_phone' | 'phone_needs_country_code'
  | 'contact_restricted' | 'whatsapp_off' | 'skipped';

export interface FeeReminderRecord {
  idempotencyKey: string;
  currency?: string;
  totalPaisa: number;
  bills: FeeReminderBill[];
  /** Written `pending` before messaging is asked; messaging reads the figures from this record. */
  delivery: FeeReminderDeliveryState;
  reason?: 'messaging_off' | 'no_family' | 'messaging_unavailable' | FeeReminderUnreachable;
  reach?: { inApp: number; push: number; whatsapp: number };
}

/** A reminder that has not reached the family (yet, or at all) is kept for the record but is not a notice on the account. */
export const isLiveNote = (n: Pick<CollectionNoteEntity, 'reminder'>): boolean => n.reminder?.delivery !== 'not_delivered' && n.reminder?.delivery !== 'waiting';

export const COLLECTION_NOTE_PREFIX = 'COLLECTION#';

export function createCollectionNoteEntity(
  tenantId: string,
  schoolId: string,
  data: Pick<CollectionNoteEntity, 'kind' | 'studentId' | 'channel' | 'text' | 'amount' | 'promisedDate' | 'totalPaidAtPromise' | 'promiseId' | 'reminder'>,
  userId: string,
  noteId: string = uuid(),
  now: string = new Date().toISOString(),
): CollectionNoteEntity {
  const defined = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
  return {
    tenantId,
    entityKey: `COLLECTION#${schoolId}#${noteId}`,
    entityType: 'COLLECTION_NOTE',
    noteId,
    schoolId,
    ...(defined as typeof data),
    gsi1pk: GSIKeyBuilder.schoolScope(tenantId, schoolId),
    gsi1sk: `COLLECTION#${data.studentId}#${now}`,
    createdAt: now,
    createdBy: userId,
    updatedAt: now,
    updatedBy: userId,
    version: 1,
  };
}
