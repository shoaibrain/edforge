/**
 * Ledger Entry Entity
 *
 * Append-only ledger entries tracking all financial transactions for a billing account.
 *
 * PK: tenantId
 * SK: LEDGER#{accountId}#{entryId}
 * GSI2PK: TENANT#{tid}#STUDENT#{studentId}
 * GSI2SK: LEDGER#{date}#{entryId}
 */

import { v4 as uuid } from 'uuid';
import { BaseEntity, EntityKeyBuilder, GSIKeyBuilder } from './base.entity';
import type { LedgerEntryType } from '@aibrains/shared-types';

export interface LedgerEntryEntity extends BaseEntity {
  entityType: 'LEDGER_ENTRY';
  entryId: string;
  studentAccountId: string;
  studentId: string;
  entryType: LedgerEntryType;
  referenceId: string;
  description: string;
  debit: number;
  credit: number;
  balance: number;
  date: string;
  /**
   * FIN-6.4: the day the charge belongs to when that is not `date` (the day it
   * was posted). A previous balance carries its as-of date here.
   */
  effectiveDate?: string;
  /** Place within the transaction that wrote it; its entries share one `createdAt`. */
  seq?: number;
  /** #1484 — what a `discount` row took off: invoice, lines, reason, who granted it. */
  metadata?: Record<string, unknown>;

  // GSI keys
  gsi2pk: string;
  gsi2sk: string;
}

export function createLedgerEntryEntity(
  tenantId: string,
  data: {
    studentAccountId: string;
    studentId: string;
    entryType: LedgerEntryType;
    referenceId: string;
    description: string;
    debit: number;
    credit: number;
    balance: number;
    date: string;
    effectiveDate?: string;
    metadata?: Record<string, unknown>;
  },
  userId: string,
  written: { at?: string; seq?: number } = {},
): LedgerEntryEntity {
  const entryId = uuid();
  const now = written.at ?? new Date().toISOString();

  return {
    tenantId,
    entityKey: EntityKeyBuilder.ledgerEntry(data.studentAccountId, entryId),
    entityType: 'LEDGER_ENTRY',
    entryId,
    studentAccountId: data.studentAccountId,
    studentId: data.studentId,
    entryType: data.entryType,
    referenceId: data.referenceId,
    description: data.description,
    debit: data.debit,
    credit: data.credit,
    balance: data.balance,
    date: data.date,
    ...(data.effectiveDate !== undefined ? { effectiveDate: data.effectiveDate } : {}),
    ...(written.seq !== undefined ? { seq: written.seq } : {}),
    ...(data.metadata !== undefined ? { metadata: data.metadata } : {}),

    gsi2pk: GSIKeyBuilder.studentScope(tenantId, data.studentId),
    gsi2sk: `LEDGER#${data.date}#${entryId}`,

    createdAt: now,
    createdBy: userId,
    updatedAt: now,
    updatedBy: userId,
    version: 1,
  };
}
