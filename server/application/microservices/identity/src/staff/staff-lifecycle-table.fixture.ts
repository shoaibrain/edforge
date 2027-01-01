import { MemoryRoleTable } from '../roles/memory-role-table.fixture';

interface TransactItem {
  Update?: {
    Key: { tenantId: string; entityKey: string };
    UpdateExpression: string;
    ExpressionAttributeValues: Record<string, unknown>;
    ConditionExpression?: string;
    ExpressionAttributeNames?: Record<string, string>;
  };
  Put?: { Item: Record<string, unknown>; ConditionExpression?: string; ExpressionAttributeValues?: Record<string, unknown> };
  Delete?: { Key: { tenantId: string; entityKey: string }; ConditionExpression?: string; ExpressionAttributeValues?: Record<string, unknown> };
}

/**
 * The in-memory identity table for the staff lifecycle specs (CORE-6.B03/B04):
 * the role-row table plus entityType filters, REMOVE, the employment-status
 * and staff↔user link conditions, and a transaction of Update and Put items.
 */
export class LifecycleTable extends MemoryRoleTable {
  getTableName() {
    return 'edforge-identity-basic';
  }
  getSystemClient() {
    return {};
  }
  async query<X>(c: unknown, tenantId: string, prefix: string, f: string, values: Record<string, unknown>): Promise<{ items: X[] }> {
    if (!(':entityType' in (values ?? {}))) return super.query<X>(c, tenantId, prefix, f, values);
    const items = [...this.rows.values()].filter((r) => r.tenantId === tenantId && String(r.entityKey).startsWith(prefix) && r.entityType === values[':entityType']);
    return { items: structuredClone(items) as X[] };
  }
  async firstMatch<X>(_c: unknown, tenantId: string, prefix: string, opts: { expressionAttributeValues?: Record<string, unknown> }): Promise<X | undefined> {
    const v = opts.expressionAttributeValues ?? {};
    return [...this.rows.values()].find((r) => r.tenantId === tenantId && String(r.entityKey).startsWith(prefix)
      && r.entityType === v[':entityType'] && r.userId === v[':userId'] && (v[':staffId'] === undefined || r.staffId !== v[':staffId'])) as X | undefined;
  }
  async updateItem(c: unknown, tenantId: string, entityKey: string, expr: string, values: Record<string, unknown>, cond?: string, names: Record<string, string> = {}) {
    const current = this.rows.get(`${tenantId}|${entityKey}`);
    if (cond === 'employmentStatus = :from' && current?.employmentStatus !== values[':from']) {
      throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
    }
    // #1555 — cancelling a schedule only while it is pending.
    if (cond === '#status = :pending' && current?.status !== values[':pending']) {
      throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
    }
    // CORE-8.B07 — an update only of a row that exists.
    if (cond === 'attribute_exists(entityType)' && !current?.entityType) {
      throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
    }
    // Presence heartbeat — the row exists and lastSeenAt is unset or older than the cutoff.
    if (cond?.startsWith('attribute_exists(entityType) AND (attribute_not_exists(lastSeenAt)')) {
      const seen = current?.lastSeenAt as string | undefined;
      if (!current?.entityType || (seen !== undefined && seen >= (values[':cutoff'] as string))) {
        throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      }
    }
    // CORE-7.B01 — a staff↔user link: the row exists and the field is unset or already this value.
    const link = /^attribute_exists\(entityKey\) AND \(attribute_not_exists\((\w+)\) OR \1 = :\1\)/.exec(cond ?? '');
    if (link && (!current || (current[link[1]] !== undefined && current[link[1]] !== values[`:${link[1]}`]))) {
      throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
    }
    const [setPart, removePart] = expr.split(/\sREMOVE\s/);
    const row = await super.updateItem(c, tenantId, entityKey, setPart, values, cond, names);
    for (const field of (removePart ?? '').split(',').map((x) => x.trim()).filter(Boolean)) delete row[field];
    this.rows.set(`${tenantId}|${entityKey}`, row);
    return row;
  }
  async transactWrite(c: unknown, items: TransactItem[]) {
    const snapshot = new Map(this.rows);
    let failedAt = -1;
    try {
      for (const [index, item] of items.entries()) {
        failedAt = index;
        if (item.Update) {
          const u = item.Update;
          await this.updateItem(c, u.Key.tenantId, u.Key.entityKey, u.UpdateExpression, u.ExpressionAttributeValues, u.ConditionExpression, u.ExpressionAttributeNames);
        } else if (item.Put) {
          const existing = this.rows.get(`${item.Put.Item.tenantId}|${item.Put.Item.entityKey}`);
          const cond = item.Put.ConditionExpression;
          if (existing && cond === 'attribute_not_exists(entityKey)') throw new Error('exists');
          if (existing && cond === 'attribute_not_exists(entityKey) OR #status <> :pending' && existing.status === 'pending') throw new Error('pending');
          if (existing && cond === 'attribute_not_exists(entityKey) OR assignmentId = :assignmentId' && existing.assignmentId !== item.Put.ExpressionAttributeValues?.[':assignmentId']) throw new Error('other');
          await this.putItem(c, item.Put.Item);
        } else if (item.Delete) {
          const key = `${item.Delete.Key.tenantId}|${item.Delete.Key.entityKey}`;
          const existing = this.rows.get(key);
          if (item.Delete.ConditionExpression === 'assignmentId = :assignmentId' && existing?.assignmentId !== item.Delete.ExpressionAttributeValues?.[':assignmentId']) throw new Error('other');
          this.rows.delete(key);
        }
      }
    } catch (err) {
      this.rows.clear();
      for (const [k, v] of snapshot) this.rows.set(k, v);
      const CancellationReasons = items.map((_i, k) => ({ Code: k === failedAt ? 'ConditionalCheckFailed' : 'None' }));
      throw Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', CancellationReasons, cause: err });
    }
  }
}
