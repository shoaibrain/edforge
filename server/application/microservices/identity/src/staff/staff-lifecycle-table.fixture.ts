import { MemoryRoleTable } from '../roles/memory-role-table.fixture';

interface TransactItem {
  Update?: {
    Key: { tenantId: string; entityKey: string };
    UpdateExpression: string;
    ExpressionAttributeValues: Record<string, unknown>;
    ConditionExpression?: string;
    ExpressionAttributeNames?: Record<string, string>;
  };
  Put?: { Item: Record<string, unknown> };
}

/**
 * The in-memory identity table for the staff lifecycle specs (CORE-6.B03/B04):
 * the role-row table plus entityType filters, REMOVE, the employment-status
 * condition and a transaction of Update and Put items.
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
  async updateItem(c: unknown, tenantId: string, entityKey: string, expr: string, values: Record<string, unknown>, cond?: string, names: Record<string, string> = {}) {
    const current = this.rows.get(`${tenantId}|${entityKey}`);
    if (cond === 'employmentStatus = :from' && current?.employmentStatus !== values[':from']) {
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
    try {
      for (const item of items) {
        if (item.Update) {
          const u = item.Update;
          await this.updateItem(c, u.Key.tenantId, u.Key.entityKey, u.UpdateExpression, u.ExpressionAttributeValues, u.ConditionExpression, u.ExpressionAttributeNames);
        } else if (item.Put) {
          await this.putItem(c, item.Put.Item);
        }
      }
    } catch (err) {
      this.rows.clear();
      for (const [k, v] of snapshot) this.rows.set(k, v);
      throw Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', cause: err });
    }
  }
}
