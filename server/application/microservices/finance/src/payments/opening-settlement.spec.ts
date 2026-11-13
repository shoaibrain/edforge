import { addOpeningSettlement } from './opening-settlement';
import { conditionExpressionProblems } from './dynamo-condition.spec-helper';

const update = () => ({
  UpdateExpression: 'SET balance = :newBalance',
  ConditionExpression: '#v = :currentVersion',
  ExpressionAttributeValues: { ':newBalance': 4000, ':currentVersion': 7 } as Record<string, unknown>,
});

describe('addOpeningSettlement', () => {
  it('raises the counter in the SET clause', () => {
    const u = update();
    addOpeningSettlement(u, { openingBalance: 5000 }, 1000);
    expect(u.UpdateExpression).toBe(
      'SET balance = :newBalance, openingBalanceSettled = if_not_exists(openingBalanceSettled, :zero) + :toOpening',
    );
    expect(u.ExpressionAttributeValues).toMatchObject({ ':zero': 0, ':toOpening': 1000 });
  });

  it('guards with a condition DynamoDB accepts: no arithmetic, no if_not_exists', () => {
    const u = update();
    addOpeningSettlement(u, { openingBalance: 5000 }, 1000);
    expect(u.ConditionExpression).toBe(
      '#v = :currentVersion AND openingBalance = :snapshotOpeningBalance'
      + ' AND (attribute_not_exists(openingBalanceSettled) OR openingBalanceSettled <= :maxSettledBefore)',
    );
    expect(conditionExpressionProblems(u.ConditionExpression)).toEqual([]);
  });

  it('sets the ceiling to what the counter may be BEFORE this payment', () => {
    const u = update();
    addOpeningSettlement(u, { openingBalance: 5000 }, 1000);
    expect(u.ExpressionAttributeValues).toMatchObject({ ':snapshotOpeningBalance': 5000, ':maxSettledBefore': 4000 });
  });

  it('keeps the ceiling in whole paisa', () => {
    const u = update();
    // 22550.1 − 100.05 is 22450.049999999997 in floating point.
    addOpeningSettlement(u, { openingBalance: 22550.1 }, 100.05);
    expect(u.ExpressionAttributeValues[':maxSettledBefore']).toBe(22450.05);
  });

  it('uses every value it adds, so DynamoDB does not reject an unused one', () => {
    const u = update();
    addOpeningSettlement(u, { openingBalance: 5000 }, 1000);
    const text = `${u.UpdateExpression} ${u.ConditionExpression}`;
    for (const name of Object.keys(u.ExpressionAttributeValues)) {
      expect(text).toContain(name);
    }
  });
});

describe('conditionExpressionProblems', () => {
  it('flags the expression that failed in production', () => {
    expect(
      conditionExpressionProblems('if_not_exists(openingBalanceSettled, :zero) + :toOpening <= openingBalance'),
    ).toHaveLength(2);
  });

  it('accepts comparisons and functions', () => {
    expect(
      conditionExpressionProblems('#v = :v AND attribute_not_exists(entityKey) AND openingBalanceSettled >= :amount'),
    ).toEqual([]);
  });
});

describe('FIN-3.12 — the settlement ceiling is exact to the paisa', () => {
  it('100.30 opening, settling 50.20 → the counter may be at most 50.10 before, not 50.099999…', () => {
    const update = { UpdateExpression: 'SET balance = :b', ConditionExpression: '#v = :v', ExpressionAttributeValues: {} as Record<string, unknown> };
    addOpeningSettlement(update, { openingBalance: 100.3 }, 50.2);
    expect(update.ExpressionAttributeValues[':maxSettledBefore']).toBe(50.1);
  });

  it('0.30 opening, settling 0.10 → 0.20 exactly', () => {
    const update = { UpdateExpression: 'SET balance = :b', ConditionExpression: '#v = :v', ExpressionAttributeValues: {} as Record<string, unknown> };
    addOpeningSettlement(update, { openingBalance: 0.1 + 0.2 }, 0.1);
    expect(update.ExpressionAttributeValues[':maxSettledBefore']).toBe(0.2);
  });
});
