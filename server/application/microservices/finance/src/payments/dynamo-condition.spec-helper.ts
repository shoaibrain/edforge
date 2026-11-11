/**
 * What DynamoDB refuses in a ConditionExpression but accepts in a SET clause.
 * Unit specs mock the client, so an invalid condition passes them and fails
 * only against the real service: the whole transaction is rejected with a
 * ValidationException. This check is the cheap half of the defence; the
 * integration suite (test/integration) is the other.
 */
export function conditionExpressionProblems(condition: string | undefined): string[] {
  if (!condition) return [];
  const problems: string[] = [];
  if (/if_not_exists\s*\(/.test(condition)) problems.push('if_not_exists() is only valid in an UpdateExpression');
  if (/[+*/]/.test(condition) || /\s-\s/.test(condition)) problems.push('arithmetic is only valid in an UpdateExpression');
  return problems;
}

type TransactItem = { Put?: { ConditionExpression?: string }; Update?: { ConditionExpression?: string }; Delete?: { ConditionExpression?: string } };

/** Every problem in a transaction's conditions, labelled by item index. */
export function transactConditionProblems(items: TransactItem[]): string[] {
  return items.flatMap((item, i) =>
    conditionExpressionProblems((item.Put ?? item.Update ?? item.Delete)?.ConditionExpression).map(p => `item ${i}: ${p}`),
  );
}
