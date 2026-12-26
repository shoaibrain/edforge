/** Shared fixtures for the residential specs: an in-memory table that honours the conditions the services write. */
import { GSIKeyBuilder } from '../common/entities/base.entity';
import { saveResidenceRoomSchema } from '@aibrains/shared-types';
import { ResidentialService } from './residential.service';
import { ResidentialWardensService } from './residential-wardens.service';
import { ResidentialLeaveService } from './residential-leave.service';

export const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
export const OTHER_SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000002';
export const S1 = 'cccccccc-0000-4000-8000-000000000001';
export const S2 = 'cccccccc-0000-4000-8000-000000000002';
export const S3 = 'cccccccc-0000-4000-8000-000000000003';
export const ROOM_A = 'eeeeeeee-0000-4000-8000-00000000000a';
export const ROOM_B = 'eeeeeeee-0000-4000-8000-00000000000b';
export const ctx = { tenantId: 't', userId: 'u-1', jwtToken: 'j', role: 'User' } as any;
export const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
export const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };

export function conditionHolds(cond: string | undefined, current: any, values: Record<string, unknown> = {}, names: Record<string, string> = {}): boolean {
  if (!cond) return true;
  if (cond.includes(' AND ')) return cond.split(' AND ').every((c) => conditionHolds(c, current, values, names));
  const missing = /^attribute_not_exists\((#?\w+)\)$/.exec(cond);
  if (missing && missing[1] !== 'entityKey') return !current || current[names[missing[1]] ?? missing[1]] === undefined;
  if (cond === 'attribute_not_exists(entityKey)') return !current;
  if (cond === 'attribute_exists(entityKey)') return !!current;
  const m = /^(#?\w+) = (:\w+)$/.exec(cond);
  if (!m) throw new Error(`unhandled condition ${cond}`);
  const field = names[m[1]] ?? m[1];
  return !!current && current[field] === values[m[2]];
}

export function memoryTable() {
  const rows = new Map<string, any>();
  const cancelled = (reasons: string[]) => Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: reasons.map((Code) => ({ Code })) });
  const transact = async (items: any[]) => {
    const reasons = items.map((it) => {
      const op = it.Put ?? it.Update ?? it.Delete ?? it.ConditionCheck;
      const key = it.Put ? it.Put.Item.entityKey : op.Key.entityKey;
      return conditionHolds(op.ConditionExpression, rows.get(key), op.ExpressionAttributeValues, op.ExpressionAttributeNames) ? 'None' : 'ConditionalCheckFailed';
    });
    if (reasons.some((r) => r !== 'None')) throw cancelled(reasons);
    for (const it of items) {
      if (it.Put) rows.set(it.Put.Item.entityKey, structuredClone(it.Put.Item));
      if (it.Delete) rows.delete(it.Delete.Key.entityKey);
      if (it.Update) {
        const u = it.Update;
        const row = { ...(rows.get(u.Key.entityKey) ?? { tenantId: 't', entityKey: u.Key.entityKey }) };
        const add = /^ADD (#?\w+) (:\w+)$/.exec(u.UpdateExpression);
        if (add) {
          const f = u.ExpressionAttributeNames?.[add[1]] ?? add[1];
          row[f] = (row[f] ?? 0) + u.ExpressionAttributeValues[add[2]];
          rows.set(u.Key.entityKey, row);
          continue;
        }
        for (const part of u.UpdateExpression.replace(/^SET /, '').split(/, (?=[#\w]+ = )/)) {
          const [lhs, rhs] = part.split(' = ');
          const field = u.ExpressionAttributeNames?.[lhs] ?? lhs;
          const counter = /^if_not_exists\(#?\w+, (:\w+)\) \+ (:\w+)$/.exec(rhs);
          row[field] = counter ? (row[field] ?? u.ExpressionAttributeValues[counter[1]]) + u.ExpressionAttributeValues[counter[2]] : u.ExpressionAttributeValues[rhs];
        }
        rows.set(u.Key.entityKey, row);
      }
    }
  };
  const ddb: any = {
    rows,
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (rows.has(key) ? structuredClone(rows.get(key)) : null)),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: [...rows.values()].filter((r) => r.entityKey.startsWith(prefix)).map((r) => structuredClone(r)), hasMore: false })),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map((k) => rows.get(k.entityKey)).filter(Boolean)),
    transactWrite: jest.fn(async (_c: unknown, items: any[]) => transact(items)),
    updateItem: jest.fn(async (_c: unknown, _t: string, entityKey: string, expr: string, values: Record<string, unknown>, cond?: string, names?: Record<string, string>) => {
      try {
        await transact([{ Update: { Key: { entityKey }, UpdateExpression: expr, ExpressionAttributeValues: values, ConditionExpression: cond, ExpressionAttributeNames: names } }]);
      } catch (e: any) {
        if (e.name === 'TransactionCanceledException') throw Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' });
        throw e;
      }
      return rows.get(entityKey);
    }),
  };
  return ddb;
}

/** Finance as the fee service sees it: a fee check that passes unless told otherwise, and sends that are recorded. */
export function feesDouble() {
  const fees = {
    sent: [] as any[][],
    ok: true,
    check: jest.fn(async () => undefined),
    send: jest.fn(async (_school: string, periods: any[]) => {
      if (!periods.length) return true;
      if (!fees.ok) return false;
      fees.sent.push(periods);
      return true;
    }),
  };
  return fees;
}

export function build(opts: { role?: string; scopeType?: string } = {}) {
  const ddb = memoryTable();
  const student = (id: string, gender: string, school = SCHOOL, extra: Record<string, unknown> = {}) =>
    ddb.rows.set(`STUDENT#${id}`, { tenantId: 't', entityKey: `STUDENT#${id}`, entityType: 'STUDENT', studentId: id, firstName: 'Kid', lastName: id.slice(-1), gender, gsi1pk: GSIKeyBuilder.schoolScope('t', school), ...extra });
  student(S1, 'female');
  student(S2, 'male');
  student(S3, 'female', OTHER_SCHOOL);
  const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: opts.scopeType ?? 'school', schoolId: SCHOOL, role: opts.role ?? 'Principal' }) };
  const events: any[] = [];
  const audit: any = { commit: jest.fn(async (_c: unknown, _ctx: unknown, items: any[], ev: any[]) => { await ddb.transactWrite({}, items); events.push(...ev); return 'committed'; }) };
  const fees = feesDouble();
  // Nobody is a warden until a test says so; staff at SCHOOL by default.
  const identity: any = {
    getUserRole: jest.fn().mockResolvedValue(null),
    getOwnStaffId: jest.fn().mockResolvedValue({ failed: false }),
    getTenantTimezone: jest.fn(async () => 'UTC'),
    getStaffIfExists: jest.fn(async (staffId: string) => (staffId.startsWith('stranger') ? null : { staffId, primarySchoolId: SCHOOL })),
  };
  const wardens = new ResidentialWardensService(ddb, identity);
  const collectors: any = { listCollectorsForRiders: jest.fn().mockResolvedValue({}) };
  identity.getTenantTimezone = jest.fn().mockResolvedValue(null);
  const svc = new ResidentialService(ddb, scope, audit, fees as any, wardens);
  return { svc, leaves: new ResidentialLeaveService(ddb, audit, svc, identity, collectors), ddb, events, student, fees, audit, scope, identity, wardens, collectors };
}

export async function setUp(svc: ResidentialService, restrictedTo?: Array<'female' | 'male'>) {
  const res = await svc.createResidence(SCHOOL, { name: 'Girls Hostel', ...(restrictedTo && { restrictedTo }) }, ctx);
  await svc.saveRoom(SCHOOL, res.residenceId, ROOM_A, saveResidenceRoomSchema.parse({ name: '101', beds: ['A', 'B'] }), ctx);
  await svc.saveRoom(SCHOOL, res.residenceId, ROOM_B, saveResidenceRoomSchema.parse({ name: '102', beds: ['A'] }), ctx);
  return res.residenceId;
}

