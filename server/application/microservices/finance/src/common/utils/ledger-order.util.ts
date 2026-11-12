import type { LedgerEntryEntity } from '../entities/ledger-entry.entity';

function cents(n: number): number {
  return Math.round(n * 100);
}

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function byTimeWritten(a: LedgerEntryEntity, b: LedgerEntryEntity): number {
  return (
    compareText(a.date, b.date) ||
    compareText(a.createdAt ?? '', b.createdAt ?? '') ||
    (a.seq ?? 0) - (b.seq ?? 0) ||
    compareText(a.entryId, b.entryId)
  );
}

/** Older entries carry no `seq`, so entries of one transaction can share a timestamp. */
function writtenTogether(a: LedgerEntryEntity, b: LedgerEntryEntity): boolean {
  return a.date === b.date && a.createdAt === b.createdAt && a.seq === undefined && b.seq === undefined;
}

/**
 * Entries that share a timestamp, put back in the order their stored balances
 * were written in: each starts at the balance the one before it left. A void of
 * a payment on a written-off invoice writes `credit: -X` then `debit: -X`; read
 * the other way round the balance dips below where it ever was.
 *
 * With no `start` (a page that opens on such a group), the first entry is the
 * one whose starting balance no other entry in the group left behind.
 */
function chainedByBalance(group: LedgerEntryEntity[], start: number | undefined): LedgerEntryEntity[] {
  const remaining = [...group];
  const ordered: LedgerEntryEntity[] = [];
  let balance = start;
  const before = (e: LedgerEntryEntity) => cents(e.balance - e.debit + e.credit);
  while (remaining.length > 0) {
    const at = balance;
    let next = at === undefined ? -1 : remaining.findIndex((e) => before(e) === cents(at));
    if (next < 0) {
      next = remaining.findIndex(
        (e) => !remaining.some((other) => other !== e && cents(other.balance) === before(e)),
      );
    }
    const [entry] = remaining.splice(Math.max(next, 0), 1);
    ordered.push(entry);
    balance = entry.balance;
  }
  return ordered;
}

/**
 * Ledger entries in the order they were written. GSI2 returns a day in uuid
 * order (`LEDGER#{date}#{uuid}`). Entries carry the time they were written
 * and, since one transaction stamps one time, their place in it (`seq`). Older
 * entries of one transaction may share a millisecond with no `seq`; those are
 * ordered by their stored balances, starting from `openingBalance` when known.
 */
export function inWriteOrder(
  entries: LedgerEntryEntity[],
  openingBalance?: number,
): LedgerEntryEntity[] {
  const sorted = [...entries].sort(byTimeWritten);
  const ordered: LedgerEntryEntity[] = [];
  for (let i = 0; i < sorted.length; ) {
    let end = i + 1;
    while (end < sorted.length && writtenTogether(sorted[i], sorted[end])) end++;
    const start = ordered.length > 0 ? ordered[ordered.length - 1].balance : openingBalance;
    ordered.push(...(end - i > 1 ? chainedByBalance(sorted.slice(i, end), start) : sorted.slice(i, end)));
    i = end;
  }
  return ordered;
}
