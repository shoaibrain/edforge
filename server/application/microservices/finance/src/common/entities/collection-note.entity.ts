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

export interface FeeReminderRecord {
  idempotencyKey: string;
  totalPaisa: number;
  bills: FeeReminderBill[];
  reach: { inApp: number; push: number; whatsapp: number };
}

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
