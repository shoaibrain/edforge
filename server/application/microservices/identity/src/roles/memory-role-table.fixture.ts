import type { RoleAssignment } from '../common/entities/role-assignment.entity';

/**
 * An in-memory identity table for the role-row writes (CORE-4.B02/B03 specs):
 * applies SET expressions, including `x = x + :inc` and
 * `x = if_not_exists(x, :zero) + :inc`. Conditions are not evaluated.
 */
export class MemoryRoleTable {
  readonly rows = new Map<string, Record<string, unknown>>();
  async getClient() {
    return {};
  }
  async getItem<X>(_c: unknown, tenantId: string, entityKey: string): Promise<X | null> {
    const r = this.rows.get(`${tenantId}|${entityKey}`);
    return r ? (structuredClone(r) as X) : null;
  }
  async putItem(_c: unknown, item: Record<string, unknown>) {
    this.rows.set(`${item.tenantId}|${item.entityKey}`, structuredClone(item));
  }
  async updateItem(_c: unknown, tenantId: string, entityKey: string, expr: string, values: Record<string, unknown>, _cond?: string, names: Record<string, string> = {}) {
    const row = { ...(this.rows.get(`${tenantId}|${entityKey}`) ?? { tenantId, entityKey }) };
    const parts: string[] = [];
    let depth = 0;
    let cur = '';
    for (const ch of expr.replace(/^SET\s+/i, '')) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
    }
    parts.push(cur);
    for (const part of parts) {
      const eq = part.indexOf('=');
      const lhs = part.slice(0, eq).trim();
      const rhs = part.slice(eq + 1).trim();
      const field = names[lhs] ?? lhs;
      const inc = rhs.match(/\+\s*(:\w+)$/);
      if (inc) row[field] = ((row[field] as number | undefined) ?? 0) + (values[inc[1]] as number);
      else row[field] = structuredClone(values[rhs]);
    }
    this.rows.set(`${tenantId}|${entityKey}`, row);
    return row;
  }
  async query<X>(_c: unknown, tenantId: string, prefix: string, _f: string, values: Record<string, unknown>): Promise<{ items: X[] }> {
    const items = [...this.rows.values()].filter((r) => r.tenantId === tenantId && String(r.entityKey).startsWith(prefix) && (values?.[':isActive'] === undefined || r.isActive === values[':isActive']));
    return { items: structuredClone(items) as X[] };
  }
  row(tenantId: string, entityKey: string): RoleAssignment {
    return this.rows.get(`${tenantId}|${entityKey}`) as unknown as RoleAssignment;
  }
}
