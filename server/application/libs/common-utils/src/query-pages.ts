import type { DynamoKey, QueryMatchesOptions } from './query-matches';

/** A filtered DynamoDB page can be empty while its continuation key is still live. */
export async function forEachQueryPage<T>(
  read: QueryMatchesOptions<T>['read'],
  visit: (items: T[]) => boolean | void | Promise<boolean | void>,
  pageSize = 500,
): Promise<void> {
  let startKey: DynamoKey | undefined;
  do {
    const page = await read(startKey, pageSize);
    if (await visit(page.items) === false) return;
    startKey = page.lastEvaluatedKey;
  } while (startKey);
}

export async function queryEveryPage<T>(read: QueryMatchesOptions<T>['read'], pageSize = 500): Promise<T[]> {
  const items: T[] = [];
  await forEachQueryPage(read, (page) => { items.push(...page); }, pageSize);
  return items;
}
