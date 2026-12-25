/**
 * A one-table stand-in that really evaluates ConditionExpression and UpdateExpression, under the real
 * DynamoDBClientService, so two saves can be run at once and the database refuses one.
 */
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';

type Row = Record<string, any>;

const failed = () => Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });

function holds(expression: string | undefined, row: Row | undefined, names: Row = {}, values: Row = {}): boolean {
  if (!expression) return true;
  const tokens = expression.match(/<>|[()=,]|[#:]?[\w.]+/g)!;
  let i = 0;
  const attribute = (t: string) => row?.[names[t] ?? t];
  const operand = (t: string) => (t.startsWith(':') ? values[t] : attribute(t));
  const or = (): boolean => { let r = and(); while (tokens[i]?.toUpperCase() === 'OR') { i++; r = and() || r; } return r; };
  const and = (): boolean => { let r = atom(); while (tokens[i]?.toUpperCase() === 'AND') { i++; r = atom() && r; } return r; };
  const atom = (): boolean => {
    const t = tokens[i++];
    if (t === '(') { const r = or(); i++; return r; }
    if (t === 'attribute_exists' || t === 'attribute_not_exists') {
      const name = tokens[i + 1]; i += 3;
      return (attribute(name) !== undefined) === (t === 'attribute_exists');
    }
    const op = tokens[i++];
    const right = operand(tokens[i++]);
    return op === '=' ? operand(t) === right : operand(t) !== right;
  };
  return or();
}

function apply(row: Row, expression: string, names: Row = {}, values: Row = {}): void {
  const before = { ...row };
  const name = (t: string) => names[t] ?? t;
  const [, set = '', remove = ''] = /^(?:SET\s+([\s\S]*?))?(?:\s*REMOVE\s+([\s\S]*))?$/.exec(expression.trim())!;
  for (const clause of set.split(/,(?![^(]*\))/).filter((c) => c.trim())) {
    const [left, right] = clause.split(/=([\s\S]*)/).map((s) => s.trim());
    const [first, plus] = right.split('+').map((s) => s.trim());
    const fallback = /^if_not_exists\(\s*([#\w]+)\s*,\s*(:\w+)\s*\)$/.exec(first);
    const value = fallback ? before[name(fallback[1])] ?? values[fallback[2]] : first.startsWith(':') ? values[first] : before[name(first)];
    row[name(left)] = plus ? value + values[plus] : value;
  }
  for (const gone of remove.split(',').map((s) => s.trim()).filter(Boolean)) delete row[name(gone)];
}

export function raceTable() {
  const rows = new Map<string, Row>();
  let waiting: { prefix: string; left: number; open: Array<() => void> } | undefined;

  const readGate = async (key: string) => {
    const gate = waiting;
    if (!gate || !key.startsWith(gate.prefix) || gate.left === 0) return;
    gate.left--;
    // Callers go on in the order they arrived: the first one's write lands first.
    if (gate.left === 0) { gate.open.forEach((go) => go()); await new Promise((resolve) => setImmediate(resolve)); return; }
    await new Promise<void>((resolve) => gate.open.push(resolve));
  };
  const copy = (key: string) => (rows.has(key) ? structuredClone(rows.get(key)!) : undefined);
  const check = (op: any, key: string) => holds(op.ConditionExpression, rows.get(key), op.ExpressionAttributeNames, op.ExpressionAttributeValues);
  const put = (op: any) => rows.set(op.Item.entityKey, structuredClone(op.Item));
  const update = (op: any) => {
    const row = rows.get(op.Key.entityKey) ?? { ...op.Key };
    apply(row, op.UpdateExpression, op.ExpressionAttributeNames, op.ExpressionAttributeValues);
    rows.set(op.Key.entityKey, row);
    return structuredClone(row);
  };

  const client = {
    send: async (command: any) => {
      const input = command.input;
      switch (command.constructor.name) {
        case 'GetCommand': {
          const item = copy(input.Key.entityKey);
          await readGate(input.Key.entityKey);
          return { Item: item };
        }
        case 'BatchGetCommand': {
          const [table, request] = Object.entries<any>(input.RequestItems)[0];
          const found = request.Keys.map((k: any) => copy(k.entityKey)).filter(Boolean);
          await readGate(request.Keys[0].entityKey);
          return { Responses: { [table]: found } };
        }
        case 'PutCommand':
          if (!check(input, input.Item.entityKey)) throw failed();
          put(input);
          return {};
        case 'UpdateCommand':
          if (!check(input, input.Key.entityKey)) throw failed();
          return { Attributes: update(input) };
        case 'TransactWriteCommand': {
          const reasons = input.TransactItems.map((t: any) => {
            const [kind, op] = Object.entries<any>(t)[0];
            return { Code: check(op, kind === 'Put' ? op.Item.entityKey : op.Key.entityKey) ? 'None' : 'ConditionalCheckFailed' };
          });
          if (reasons.some((r: any) => r.Code !== 'None')) {
            throw Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', CancellationReasons: reasons });
          }
          for (const t of input.TransactItems) {
            if (t.Put) put(t.Put);
            else if (t.Update) update(t.Update);
            else if (t.Delete) rows.delete(t.Delete.Key.entityKey);
          }
          return {};
        }
        case 'QueryCommand': {
          // The tenant-wide contact read (loadContactBlock): student rows under the sort-key prefix.
          const prefix = input.ExpressionAttributeValues[':skPrefix'] ?? '';
          const type = input.ExpressionAttributeValues[':entityType'];
          return { Items: [...rows.values()].filter((r) => r.entityKey.startsWith(prefix) && (!type || r.entityType === type)).map((r) => structuredClone(r)) };
        }
        default:
          return { Items: [] };
      }
    },
  };

  const quiet = () => undefined;
  const db = Object.assign(Object.create(DynamoDBClientService.prototype), {
    tableName: 'academics',
    logger: { debug: quiet, log: quiet, warn: quiet, error: quiet },
    getClient: async () => client,
    getSystemClient: () => client,
    queryGSI: async () => ({ items: [], hasMore: false }),
  });

  return {
    db,
    seed: (...items: Row[]) => items.forEach((item) => rows.set(item.entityKey, structuredClone(item))),
    row: (entityKey: string) => copy(entityKey)!,
    keys: () => [...rows.keys()],
    /** The next `count` reads of keys under `prefix` all return before any of their callers goes on. */
    together: (count: number, prefix: string) => { waiting = { prefix, left: count, open: [] }; },
  };
}
