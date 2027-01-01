import { BadRequestException } from '@nestjs/common';
import type { Invoice } from '@aibrains/shared-types';
import { toPaisa } from '../common/utils/money';

/** The orders the staff invoices list offers. */
export const INVOICE_SORTS = ['late', 'due', 'owed', 'number'] as const;
export type InvoiceSort = (typeof INVOICE_SORTS)[number];

export function parseInvoiceSort(raw: unknown): InvoiceSort | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (INVOICE_SORTS.includes(raw as InvoiceSort)) return raw as InvoiceSort;
  throw new BadRequestException({ message: 'Invalid invoice query', errors: [{ path: ['sort'], message: 'Invalid sort' }] });
}

type SortKey = Array<string | number>;

export interface SortedRow {
  id: string;
  key: SortKey;
}

const OPEN = new Set(['issued', 'partially_paid', 'overdue']);

/**
 * The key `sort` orders by; every key ends in the number and id, so no two rows tie.
 * `late`: open money past its due date first, longest overdue first, then by due date.
 * `owed`: most still due first. `asOf` is the school day lateness is judged on.
 */
export function invoiceSortKey(inv: Invoice, sort: InvoiceSort, asOf: string): SortKey {
  const tail = [inv.invoiceNumber ?? '', inv.id];
  const due = inv.dueDate?.slice(0, 10) ?? '';
  switch (sort) {
    case 'number':
      return tail;
    case 'due':
      return [due, ...tail];
    case 'owed':
      return [-toPaisa(inv.amountDue ?? 0), ...tail];
    case 'late': {
      const late = OPEN.has(inv.status) && (inv.amountDue ?? 0) > 0 && !!due && due < asOf;
      return [late ? 0 : 1, due, ...tail];
    }
  }
}

export function compareSortKeys(a: SortKey, b: SortKey): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

export interface SortCursor {
  sort: InvoiceSort;
  asOf: string;
  after: SortKey;
}

export function encodeSortCursor(c: SortCursor): string {
  return Buffer.from(JSON.stringify([c.sort, c.asOf, c.after])).toString('base64url');
}

/** A cursor of another sort, or not one of ours, is a 400. */
export function decodeSortCursor(cursor: string, sort: InvoiceSort): SortCursor {
  try {
    const [of, asOf, after] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (of === sort && typeof asOf === 'string' && Array.isArray(after) && after.every((v) => typeof v === 'string' || typeof v === 'number')) {
      return { sort, asOf, after };
    }
  } catch {
    // falls through to the 400
  }
  throw new BadRequestException({ message: 'Invalid invoice query', errors: [{ path: ['cursor'], message: 'Invalid cursor' }] });
}

/** The `limit` rows after `after` in an ascending list, and whether more follow. */
export function rowsAfter(rows: readonly SortedRow[], after: SortKey | undefined, limit: number): { page: SortedRow[]; hasMore: boolean } {
  let lo = 0;
  if (after) {
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (compareSortKeys(rows[mid].key, after) <= 0) lo = mid + 1;
      else hi = mid;
    }
  }
  return { page: rows.slice(lo, lo + limit), hasMore: lo + limit < rows.length };
}
