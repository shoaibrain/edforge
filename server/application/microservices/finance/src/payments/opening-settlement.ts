import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import { subMoney } from '../common/utils/money';

interface AccountUpdate {
  UpdateExpression: string;
  ConditionExpression: string;
  ExpressionAttributeValues: Record<string, unknown>;
}

/**
 * Extends a billing account's Update so that it also records `toOpening` as
 * settled against the account's opening (previous) balance.
 *
 * The counter rises in the same write as the ledger credit. The write is
 * refused unless the opening balance is still the one that was read and the
 * counter, after rising, does not pass it.
 *
 * DynamoDB accepts arithmetic and `if_not_exists` in a SET clause but NOT in
 * a ConditionExpression: `settled + :x <= openingBalance` is a syntax error
 * that fails the whole transaction. So the ceiling is computed here and the
 * condition compares the stored counter with it. Because the same condition
 * pins `openingBalance` to the value read, `settled <= opening − x` is the
 * same rule.
 */
export function addOpeningSettlement(
  accountUpdate: AccountUpdate,
  account: Pick<BillingAccountEntity, 'openingBalance'>,
  toOpening: number,
): void {
  const openingBalance = account.openingBalance ?? 0;

  accountUpdate.UpdateExpression +=
    ', openingBalanceSettled = if_not_exists(openingBalanceSettled, :zero) + :toOpening';
  accountUpdate.ConditionExpression +=
    ' AND openingBalance = :snapshotOpeningBalance'
    + ' AND (attribute_not_exists(openingBalanceSettled) OR openingBalanceSettled <= :maxSettledBefore)';
  Object.assign(accountUpdate.ExpressionAttributeValues, {
    ':zero': 0,
    ':toOpening': toOpening,
    ':snapshotOpeningBalance': openingBalance,
    // FIN-3.12 — the ceiling in paisa, not a float difference.
    ':maxSettledBefore': subMoney(openingBalance, toOpening),
  });
}
