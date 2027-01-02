import { createHash } from 'crypto';
import type { AccountStatement } from '@aibrains/shared-types';
import type { MoneyPaper } from '../common/services/paper-check.service';

/**
 * A statement is not a stored record, so its id comes from what it says. The
 * same balance reprinted keeps its code, and a later balance gets its own, which
 * leaves the earlier paper reading as genuine.
 */
export function statementPaper(
  statement: AccountStatement,
  schoolName: string,
  tenantId: string,
  studentNumber?: string,
): MoneyPaper {
  const content = {
    number: statement.accountId,
    periodFrom: statement.periodFrom,
    periodTo: statement.periodTo,
    closingBalance: statement.closingBalance,
    currency: statement.currency,
  };
  const hex = createHash('sha256').update(JSON.stringify([tenantId, content])).digest('hex');
  return {
    kind: 'statement',
    id: [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-'),
    schoolName,
    number: studentNumber ?? statement.accountId,
    studentName: statement.studentFullName ?? statement.studentName,
    issuedOn: statement.statementDate ?? statement.periodTo,
    content,
    withdrawn: false,
  };
}
