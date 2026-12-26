/**
 * #2381 — an exam's results publish at a set time. The schedule routes'
 * service and the worker's publisher run against one in-memory table, and the
 * publish itself is the real ResultCardsService bulk publish, so the cards go
 * out exactly as a manual publish sends them. The event bus and the cross-year
 * handoff are mocks: no real message leaves the test.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { OutboxItem } from '@app/common-utils';
import { ResultCardsService } from './result-cards.service';
import { ResultsScheduleService } from './results-schedule.service';
import {
  CLAIM_STALE_MS,
  IdentityTableScheduleAuthority,
  PUBLISH_SCHEDULED_RESULTS,
  RESULTS_SCHEDULE_SETTER_NOT_ALLOWED,
  RESULTS_SCHEDULE_SWITCHED_OFF,
  ScheduledResultsPublisher,
  resultsScheduleKey,
} from './results-schedule';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const TENANT = 'aaaaaaaa-0000-4000-8000-000000000001';
const SCHOOL = 'bbbbbbbb-0000-4000-8000-000000000001';
const EXAM = 'cccccccc-0000-4000-8000-000000000001';
const T0 = new Date('2027-03-01T03:00:00.000Z');
const AT = '2027-03-01T09:00:00.000Z';
const ctx = { tenantId: TENANT, userId: 'principal-1', email: '', role: 'User', jwtToken: 'user-jwt' } as any;

type Row = Record<string, any>;

function conditionFailed(transaction = false): Error {
  return Object.assign(new Error('The conditional request failed'), { name: transaction ? 'TransactionCanceledException' : 'ConditionalCheckFailedException' });
}

/** The conditions the schedule writes use, as the table would evaluate them. */
const CONDITIONS: Record<string, (row: Row | undefined, v: Row) => boolean> = {
  'attribute_not_exists(entityKey)': (row) => !row,
  '#version = :v AND #status IN (:scheduled, :cancelled)': (row, v) => !!row && row.version === v[':v'] && [v[':scheduled'], v[':cancelled']].includes(row.status),
  '#version = :v AND #status = :scheduled AND publishAt = :at': (row, v) => !!row && row.version === v[':v'] && row.status === v[':scheduled'] && row.publishAt === v[':at'],
  'publishAt = :at AND (#status = :scheduled OR (#status = :publishing AND claimedAt < :stale))': (row, v) =>
    !!row && row.publishAt === v[':at'] && (row.status === v[':scheduled'] || (row.status === v[':publishing'] && row.claimedAt < v[':stale'])),
  'claimId = :claim': (row, v) => !!row && row.claimId === v[':claim'],
};

function check(condition: string | undefined, row: Row | undefined, values: Row = {}): boolean {
  if (!condition) return true;
  const fn = CONDITIONS[condition];
  if (!fn) throw new Error(`test table: unknown condition ${condition}`);
  return fn(row, values);
}

/** `SET a = :x, #v = #v + :one REMOVE b, c` */
function applyUpdate(row: Row, expression: string, values: Row, names: Row = {}): Row {
  const next = { ...row };
  const [set, remove] = expression.replace(/^SET\s+/, '').split(/\s+REMOVE\s+/);
  for (const part of set.split(/,\s*/)) {
    const [lhs, rhs] = part.split(/\s*=\s*/);
    const field = names[lhs] ?? lhs;
    const inc = rhs.match(/\+\s*(:\w+)$/);
    next[field] = inc ? (next[field] ?? 0) + values[inc[1]] : values[rhs.trim()];
  }
  for (const field of (remove ?? '').split(/,\s*/).filter(Boolean)) delete next[field.trim()];
  return next;
}

class Table {
  rows = new Map<string, Row>();
  transactions: Row[][] = [];
  tenantClient = { kind: 'tenant' };
  /** Runs before each system-client write, so a test can interleave two runs. */
  beforeSystemWrite: () => Promise<void> = async () => undefined;
  systemClient = {
    kind: 'system',
    send: async (cmd: UpdateCommand) => {
      await this.beforeSystemWrite();
      const i = ((cmd as any).input ?? (cmd as any).params) as UpdateCommand["input"];
      const key = `${i.Key!.tenantId}|${i.Key!.entityKey}`;
      const row = this.rows.get(key);
      if (!check(i.ConditionExpression, row, i.ExpressionAttributeValues)) throw conditionFailed();
      this.rows.set(key, applyUpdate(row ?? { ...i.Key }, i.UpdateExpression!, i.ExpressionAttributeValues ?? {}, i.ExpressionAttributeNames));
      return {};
    },
  };
  getClient = jest.fn(async () => this.tenantClient);
  getSystemClient() { return this.systemClient as any; }
  getTableName() { return 'academics'; }
  async getItem<T>(_c: unknown, tenantId: string, entityKey: string): Promise<T | null> {
    const row = this.rows.get(`${tenantId}|${entityKey}`);
    return (row ? { ...row } : null) as T | null;
  }
  async putItem(_c: unknown, item: Row) { this.rows.set(`${item.tenantId}|${item.entityKey}`, { ...item }); }
  async queryGSI(_c: unknown, index: string, pk: string, sk: string, _op: string, _f: string, values: Row = {}) {
    expect(index).toBe('GSI3');
    const items = [...this.rows.values()].filter((r) => r.tenantId === values[':tenantId'] && r.gsi3pk === pk && String(r.gsi3sk).startsWith(sk)).map((r) => ({ ...r }));
    return { items, hasMore: false, lastEvaluatedKey: undefined };
  }
  async transactWrite(_c: unknown, items: Row[]) {
    for (const it of items) {
      const p = it.Put;
      if (!check(p.ConditionExpression, this.rows.get(`${p.Item.tenantId}|${p.Item.entityKey}`), p.ExpressionAttributeValues)) throw conditionFailed(true);
    }
    for (const it of items) this.rows.set(`${it.Put.Item.tenantId}|${it.Put.Item.entityKey}`, { ...it.Put.Item });
    this.transactions.push(items);
  }
  put(row: Row) { this.rows.set(`${row.tenantId}|${row.entityKey}`, row); }
  row(entityKey: string) { return this.rows.get(`${TENANT}|${entityKey}`); }
  outbox(): OutboxItem[] { return [...this.rows.values()].filter((r) => r.entityType === 'OUTBOX') as OutboxItem[]; }
  cards() { return [...this.rows.values()].filter((r) => r.entityType === 'RESULT_CARD'); }
}

function card(cardId: string, status: 'draft' | 'published' = 'draft', examId = EXAM): Row {
  return {
    tenantId: TENANT, entityKey: `RESULT_CARD#e-${cardId}#${cardId}`, entityType: 'RESULT_CARD', cardId, enrollmentId: `e-${cardId}`,
    schoolId: SCHOOL, examId, termId: 'term-1', isTerminalExam: false, status, isActive: true, version: 1,
    gsi3pk: `exam#${examId}`, gsi3sk: `result-card#${cardId}`,
  };
}

function setup() {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadResultsSchedule: 'on' } });
  const table = new Table();
  table.put({ tenantId: TENANT, entityKey: `EXAM#${SCHOOL}#${EXAM}`, entityType: 'EXAM', examId: EXAM, schoolId: SCHOOL, isActive: true });
  for (const c of [card('a'), card('b'), card('c', 'published'), card('x', 'draft', 'dddddddd-0000-4000-8000-000000000009')]) table.put(c);
  const events = { publishResultPublished: jest.fn(async () => undefined), publishResultCardUpdated: jest.fn(async () => undefined) };
  const handoff = { handleResultPublished: jest.fn(async () => undefined) };
  const cards = new ResultCardsService(table as never, events as never, handoff as never);
  // Identity's rows as the worker reads them: the setter is the school's Principal, and a VicePrincipal leads with them.
  const identityRows: Record<string, Row | undefined> = {
    'USER#principal-1': { status: 'active', staffId: 'staff-p1' },
    [`USER#principal-1#ROLE#${SCHOOL}`]: { role: 'Principal', isActive: true },
    'USER#vp-1': { status: 'active', staffId: 'staff-vp1' },
    [`USER#vp-1#ROLE#${SCHOOL}`]: { role: 'VicePrincipal', isActive: true },
  };
  const readIdentity = jest.fn(async (_tenantId: string, entityKey: string) => identityRows[entityKey]);
  const identity = { listSchoolUserIds: jest.fn(async (_s: string, role: string) => (role === 'Principal' ? ['principal-1'] : ['vp-1'])) };
  // The in-app path leaders are told on; no real message leaves the test.
  const messages = { send: jest.fn(async () => ({ status: 'queued' as const, sendId: 'send-1', recipients: 1 })) };
  const schedules = new ResultsScheduleService(table as never, new AcademicAuditService(table as never), identity as never);
  let clock = T0;
  const ids = ['claim-1', 'claim-2', 'claim-3', 'claim-4'];
  const publisher = new ScheduledResultsPublisher(table as never, cards, new IdentityTableScheduleAuthority(readIdentity), messages, () => clock, () => ids.shift()!);
  return {
    table, events, handoff, cards, schedules, publisher, identityRows, readIdentity, identity, messages,
    at: (iso: string) => { clock = new Date(iso); },
    due: () => table.outbox().filter((o) => o.status === 'pending' && o.nextAttemptAt <= clock.toISOString()),
  };
}

beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => undefined));
afterEach(() => {
  delete process.env.CORE_FLAGS_JSON;
  jest.restoreAllMocks();
});

describe('setting, changing and cancelling the time (#2381)', () => {
  it('sets a future time: one schedule row and one outbox item due at that time', async () => {
    const { table, schedules } = setup();
    const out = await schedules.set(SCHOOL, EXAM, { publishAt: '2027-03-01T14:45:00+05:45', notes: 'Term 1' }, ctx, T0);
    expect(out).toEqual({
      schoolId: SCHOOL, examId: EXAM, status: 'scheduled', publishAt: AT, notes: 'Term 1',
      updatedAt: T0.toISOString(), updatedBy: 'principal-1', version: 1,
    });
    const [item] = table.outbox();
    expect(table.outbox()).toHaveLength(1);
    expect(item).toMatchObject({ kind: PUBLISH_SCHEDULED_RESULTS, payload: { schoolId: SCHOOL, examId: EXAM, publishAt: AT }, nextAttemptAt: AT, gsi15sk: AT, status: 'pending' });
    expect(table.getClient).toHaveBeenCalledWith(TENANT, 'user-jwt');
  });

  it.each([
    ['in the past', '2027-02-28T09:00:00.000Z'],
    ['right now', T0.toISOString()],
  ])('refuses a time %s with 400 RESULTS_SCHEDULE_PAST and writes nothing', async (_label, publishAt) => {
    const { table, schedules } = setup();
    await expect(schedules.set(SCHOOL, EXAM, { publishAt }, ctx, T0)).rejects.toMatchObject({ status: 400, response: { errorCode: 'RESULTS_SCHEDULE_PAST' } });
    expect(table.transactions).toHaveLength(0);
  });

  it.each([
    ['no time', {}],
    ['a time with no zone', { publishAt: '2027-03-01T09:00:00' }],
    ['not a time', { publishAt: 'tomorrow' }],
    ['an unknown field', { publishAt: AT, sendSms: true }],
  ])('refuses %s with 400', async (_label, body) => {
    const { schedules } = setup();
    await expect(schedules.set(SCHOOL, EXAM, body, ctx, T0)).rejects.toMatchObject({ status: 400, response: { errorCode: 'VALIDATION_ERROR' } });
  });

  it('404s an unknown or deleted exam', async () => {
    const { table, schedules } = setup();
    await expect(schedules.set(SCHOOL, 'eeeeeeee-0000-4000-8000-000000000001', { publishAt: AT }, ctx, T0)).rejects.toMatchObject({ status: 404, response: { errorCode: 'EXAM_NOT_FOUND' } });
    table.row(`EXAM#${SCHOOL}#${EXAM}`)!.isActive = false;
    await expect(schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0)).rejects.toMatchObject({ status: 404 });
  });

  it('is off by default: 409 RESULTS_SCHEDULE_DISABLED, while reading and cancelling still work', async () => {
    const { table, schedules } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    process.env.CORE_FLAGS_JSON = '{}';
    await expect(schedules.set(SCHOOL, EXAM, { publishAt: '2027-03-02T09:00:00.000Z' }, ctx, T0)).rejects.toMatchObject({ status: 409, response: { errorCode: 'RESULTS_SCHEDULE_DISABLED' } });
    await expect(schedules.get(SCHOOL, EXAM, ctx)).resolves.toMatchObject({ status: 'scheduled', publishAt: AT });
    await expect(schedules.cancel(SCHOOL, EXAM, ctx, T0)).resolves.toMatchObject({ status: 'cancelled' });
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))!.status).toBe('cancelled');
  });

  it('reads status none for an exam with no schedule', async () => {
    const { schedules } = setup();
    await expect(schedules.get(SCHOOL, EXAM, ctx)).resolves.toEqual({ schoolId: SCHOOL, examId: EXAM, status: 'none' });
  });

  it('changes the time: a new outbox item for the new time, the version moves on', async () => {
    const { table, schedules } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    const out = await schedules.set(SCHOOL, EXAM, { publishAt: '2027-03-02T09:00:00.000Z' }, { ...ctx, userId: 'admin-1' }, T0);
    expect(out).toMatchObject({ status: 'scheduled', publishAt: '2027-03-02T09:00:00.000Z', version: 2, updatedBy: 'admin-1' });
    expect(table.outbox().map((o) => o.nextAttemptAt).sort()).toEqual([AT, '2027-03-02T09:00:00.000Z']);
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))).toMatchObject({ createdBy: 'principal-1', updatedBy: 'admin-1' });
  });

  it('setting the same time again changes nothing', async () => {
    const { table, schedules } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    await expect(schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0)).resolves.toMatchObject({ version: 1 });
    expect(table.transactions).toHaveLength(1);
  });

  it('cancels, cancelling twice is a no-op, and a new time can be set after a cancel', async () => {
    const { table, schedules } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    await expect(schedules.cancel(SCHOOL, EXAM, ctx, T0)).resolves.toMatchObject({ status: 'cancelled', cancelledAt: T0.toISOString(), version: 2 });
    await expect(schedules.cancel(SCHOOL, EXAM, ctx, T0)).resolves.toMatchObject({ status: 'cancelled', version: 2 });
    await expect(schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0)).resolves.toMatchObject({ status: 'scheduled', version: 3 });
    expect(table.outbox()).toHaveLength(2);
  });

  it('cancelling an exam with no schedule is 404 RESULTS_SCHEDULE_NOT_FOUND', async () => {
    const { schedules } = setup();
    await expect(schedules.cancel(SCHOOL, EXAM, ctx, T0)).rejects.toMatchObject({ status: 404, response: { errorCode: 'RESULTS_SCHEDULE_NOT_FOUND' } });
  });

  it('refuses a change or cancel once the time has come (409 RESULTS_SCHEDULE_DUE) and once it fired (409 RESULTS_SCHEDULE_FIRED)', async () => {
    const { schedules, publisher, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    const later = new Date('2027-03-01T09:01:00.000Z');
    await expect(schedules.cancel(SCHOOL, EXAM, ctx, later)).rejects.toMatchObject({ status: 409, response: { errorCode: 'RESULTS_SCHEDULE_DUE' } });
    await expect(schedules.set(SCHOOL, EXAM, { publishAt: '2027-03-05T09:00:00.000Z' }, ctx, later)).rejects.toMatchObject({ status: 409, response: { errorCode: 'RESULTS_SCHEDULE_DUE' } });
    at('2027-03-01T09:05:00.000Z');
    await publisher.handle(due()[0]);
    await expect(schedules.cancel(SCHOOL, EXAM, ctx, later)).rejects.toMatchObject({ status: 409, response: { errorCode: 'RESULTS_SCHEDULE_FIRED' } });
    await expect(schedules.set(SCHOOL, EXAM, { publishAt: '2027-03-05T09:00:00.000Z' }, ctx, later)).rejects.toMatchObject({ status: 409, response: { errorCode: 'RESULTS_SCHEDULE_FIRED' } });
  });

  it('a change that races another change is 409 RESULTS_SCHEDULE_CONFLICT', async () => {
    const { table, schedules } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    const read = table.getItem.bind(table);
    jest.spyOn(table, 'getItem').mockImplementation(async (c, t, k) => {
      const row = (await read(c as never, t as string, k as string)) as Row | null;
      if (row && k === resultsScheduleKey(SCHOOL, EXAM)) table.row(k)!.version = 9;
      return row as never;
    });
    await expect(schedules.cancel(SCHOOL, EXAM, ctx, T0)).rejects.toMatchObject({ status: 409, response: { errorCode: 'RESULTS_SCHEDULE_CONFLICT' } });
  });

  it('refuses ids that are not UUIDs', async () => {
    const { schedules } = setup();
    await expect(schedules.get('school', EXAM, ctx)).rejects.toMatchObject({ status: 400 });
  });
});

describe('the scheduled publish (#2381)', () => {
  it('publishes every draft card at the time, through the manual publish path', async () => {
    const { table, schedules, publisher, events, handoff, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT, notes: 'Term 1' }, ctx, T0);
    table.getClient.mockClear();
    at('2027-03-01T09:02:00.000Z');
    await expect(publisher.handle(due()[0])).resolves.toBe('published');

    const byId = Object.fromEntries(table.cards().map((c) => [c.cardId, c]));
    expect(byId.a).toMatchObject({ status: 'published', publishedBy: 'principal-1', version: 2 });
    expect(byId.b).toMatchObject({ status: 'published', publishedBy: 'principal-1' });
    expect(byId.c.version).toBe(1);
    expect(byId.x.status).toBe('draft');
    // The same event and handoff a manual publish sends, once per card, with the schedule's notes.
    expect(events.publishResultPublished).toHaveBeenCalledTimes(2);
    expect(events.publishResultPublished).toHaveBeenCalledWith(TENANT, 'a', 'e-a', SCHOOL, 'term-1', EXAM, false, expect.any(String), 'Term 1');
    expect(handoff.handleResultPublished).toHaveBeenCalledTimes(2);
    // On the worker's own client: no operator token is used or needed.
    expect(table.getClient).not.toHaveBeenCalled();

    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))).toMatchObject({
      status: 'published', firedAt: '2027-03-01T09:02:00.000Z', version: 2,
      result: { published: 2, alreadyPublished: 1, failed: [] },
    });
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))!.claimId).toBeUndefined();
    await expect(schedules.get(SCHOOL, EXAM, ctx)).resolves.toMatchObject({ status: 'published', firedAt: '2027-03-01T09:02:00.000Z', result: { published: 2, alreadyPublished: 1, failed: [] } });
  });

  it('an early delivery throws, so the outbox retries it when due, and publishes nothing', async () => {
    const { table, schedules, publisher, events } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    await expect(publisher.handle(table.outbox()[0])).rejects.toThrow('not due');
    expect(events.publishResultPublished).not.toHaveBeenCalled();
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))!.status).toBe('scheduled');
  });

  it('running the job twice publishes once', async () => {
    const { table, schedules, publisher, events, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    at('2027-03-01T09:00:00.000Z');
    const [item] = due();
    await expect(publisher.handle(item)).resolves.toBe('published');
    await expect(publisher.handle(item)).resolves.toBe('skipped');
    expect(events.publishResultPublished).toHaveBeenCalledTimes(2);
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))!.version).toBe(2);
  });

  it('two runs at once: one publishes, the other throws so the outbox retries it, and the retry skips', async () => {
    const { table, schedules, publisher, events, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    at('2027-03-01T09:00:00.000Z');
    const [item] = due();
    // Both runs read the schedule before either claims it.
    let reads = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((r) => { release = r; });
    const read = table.getItem.bind(table);
    jest.spyOn(table, 'getItem').mockImplementation(async (c, t, k) => {
      const row = (await read(c as never, t as string, k as string)) as Row | null;
      if (k === resultsScheduleKey(SCHOOL, EXAM) && ++reads <= 2) {
        if (reads === 2) release();
        await bothRead;
      }
      return row as never;
    });
    const outcomes = await Promise.allSettled([publisher.handle(item), publisher.handle(item)]);
    expect(outcomes.filter((o) => o.status === 'fulfilled').map((o) => (o as PromiseFulfilledResult<string>).value)).toEqual(['published']);
    expect(outcomes.filter((o) => o.status === 'rejected').map((o) => String((o as PromiseRejectedResult).reason))).toEqual(['Error: scheduled publish already running']);
    expect(events.publishResultPublished).toHaveBeenCalledTimes(2);
    await expect(publisher.handle(item)).resolves.toBe('skipped');
    expect(events.publishResultPublished).toHaveBeenCalledTimes(2);
  });

  it('a cancelled schedule does not fire', async () => {
    const { schedules, publisher, events, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    await schedules.cancel(SCHOOL, EXAM, ctx, T0);
    at('2027-03-01T09:00:00.000Z');
    await expect(publisher.handle(due()[0])).resolves.toBe('skipped');
    expect(events.publishResultPublished).not.toHaveBeenCalled();
  });

  it('a changed time: the old item is skipped and the new one fires', async () => {
    const { schedules, publisher, events, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    await schedules.set(SCHOOL, EXAM, { publishAt: '2027-03-02T09:00:00.000Z' }, ctx, T0);
    at('2027-03-01T09:00:00.000Z');
    expect(due()).toHaveLength(1);
    await expect(publisher.handle(due()[0])).resolves.toBe('skipped');
    expect(events.publishResultPublished).not.toHaveBeenCalled();
    at('2027-03-02T09:00:00.000Z');
    const fresh = due().find((o) => (o.payload as Row).publishAt === '2027-03-02T09:00:00.000Z')!;
    await expect(publisher.handle(fresh)).resolves.toBe('published');
    expect(events.publishResultPublished).toHaveBeenCalledTimes(2);
  });

  it('a transient failure frees the claim and throws; the retry publishes', async () => {
    const { table, schedules, publisher, events, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    at('2027-03-01T09:00:00.000Z');
    const [item] = due();
    jest.spyOn(table, 'queryGSI').mockRejectedValueOnce(Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }));
    await expect(publisher.handle(item)).rejects.toThrow('throttled');
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))).toMatchObject({ status: 'publishing', claimedAt: '' });
    await expect(publisher.handle(item)).resolves.toBe('published');
    expect(events.publishResultPublished).toHaveBeenCalledTimes(2);
  });

  it('a run that died is taken over after the stale window and finishes the rest without republishing', async () => {
    const { table, schedules, publisher, events, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    at('2027-03-01T09:00:00.000Z');
    const [item] = due();
    // A run claimed it and published card a, then died.
    Object.assign(table.row(resultsScheduleKey(SCHOOL, EXAM))!, { status: 'publishing', claimId: 'dead', claimedAt: '2027-03-01T09:00:00.000Z' });
    Object.assign(table.row('RESULT_CARD#e-a#a')!, { status: 'published', version: 2 });
    at(new Date(Date.parse('2027-03-01T09:00:00.000Z') + CLAIM_STALE_MS - 1000).toISOString());
    await expect(publisher.handle(item)).rejects.toThrow('already running');
    at(new Date(Date.parse('2027-03-01T09:00:00.000Z') + CLAIM_STALE_MS + 1000).toISOString());
    await expect(publisher.handle(item)).resolves.toBe('published');
    expect(events.publishResultPublished).toHaveBeenCalledTimes(1);
    expect(events.publishResultPublished).toHaveBeenCalledWith(TENANT, 'b', 'e-b', SCHOOL, 'term-1', EXAM, false, expect.any(String), undefined);
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))!.result).toEqual({ published: 1, alreadyPublished: 2, failed: [] });
  });

  it('an exam deleted before the time: the schedule ends failed with EXAM_NOT_FOUND and is not retried', async () => {
    const { table, schedules, publisher, events, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    table.row(`EXAM#${SCHOOL}#${EXAM}`)!.isActive = false;
    at('2027-03-01T09:00:00.000Z');
    await expect(publisher.handle(due()[0])).resolves.toBe('failed');
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))).toMatchObject({ status: 'failed', errorCode: 'EXAM_NOT_FOUND' });
    expect(events.publishResultPublished).not.toHaveBeenCalled();
  });

  it('a card that fails is reported on the schedule, as the manual bulk publish reports it', async () => {
    const { table, schedules, publisher, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    at('2027-03-01T09:00:00.000Z');
    const put = table.putItem.bind(table);
    jest.spyOn(table, 'putItem').mockImplementation(async (c, item) => {
      if (item.cardId === 'b') throw new Error('boom');
      return put(c, item);
    });
    await expect(publisher.handle(due()[0])).resolves.toBe('published');
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))!.result).toEqual({ published: 1, alreadyPublished: 1, failed: [{ cardId: 'b', errorCode: 'RESULT_PUBLISH_FAILED' }] });
  });

  it('skips a malformed item', async () => {
    const { publisher } = setup();
    await expect(publisher.handle({ tenantId: TENANT, entityKey: 'OUTBOX#x', payload: {} } as never)).resolves.toBe('skipped');
  });
});

describe('the setter is checked again when the time comes (#2381)', () => {
  it('records the school leaders when the time is set, never in the response', async () => {
    const { table, schedules, identity } = setup();
    const res = await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    expect(identity.listSchoolUserIds).toHaveBeenCalledWith(SCHOOL, 'Principal', ctx);
    expect(identity.listSchoolUserIds).toHaveBeenCalledWith(SCHOOL, 'VicePrincipal', ctx);
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))!.leaderUserIds).toEqual(['principal-1', 'vp-1']);
    expect(res).not.toHaveProperty('leaderUserIds');
  });

  it('a leader list that cannot be read does not stop the set', async () => {
    const { table, schedules, identity } = setup();
    identity.listSchoolUserIds.mockRejectedValueOnce(new Error('identity down'));
    await expect(schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0)).resolves.toMatchObject({ status: 'scheduled' });
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))!.leaderUserIds).toBeUndefined();
  });

  it('setter unchanged: publishes, and no leader is told anything', async () => {
    const { table, schedules, publisher, events, messages, readIdentity, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    at('2027-03-01T09:00:00.000Z');
    await expect(publisher.handle(due()[0])).resolves.toBe('published');
    expect(readIdentity).toHaveBeenCalledWith(TENANT, `USER#principal-1#ROLE#${SCHOOL}`);
    expect(events.publishResultPublished).toHaveBeenCalledTimes(2);
    expect(messages.send).not.toHaveBeenCalled();
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))!.status).toBe('published');
  });

  it('a TenantAdmin setter with no school role still publishes', async () => {
    const { schedules, publisher, events, identityRows, due, at } = setup();
    identityRows['USER#principal-1'] = { status: 'active', globalRole: 'TenantAdmin' };
    delete identityRows[`USER#principal-1#ROLE#${SCHOOL}`];
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    at('2027-03-01T09:00:00.000Z');
    await expect(publisher.handle(due()[0])).resolves.toBe('published');
    expect(events.publishResultPublished).toHaveBeenCalledTimes(2);
  });

  const demotions: Array<[string, (rows: Record<string, Row | undefined>) => void]> = [
    ['moved to Teacher', (rows) => { rows[`USER#principal-1#ROLE#${SCHOOL}`] = { role: 'Teacher', isActive: true }; }],
    ['moved to VicePrincipal (no result-cards:manage)', (rows) => { rows[`USER#principal-1#ROLE#${SCHOOL}`] = { role: 'VicePrincipal', isActive: true }; }],
    ['role deactivated', (rows) => { rows[`USER#principal-1#ROLE#${SCHOOL}`] = { role: 'Principal', isActive: false }; }],
    ['role expired', (rows) => { rows[`USER#principal-1#ROLE#${SCHOOL}`] = { role: 'Principal', isActive: true, expiresAt: '2027-03-01T08:00:00.000Z' }; }],
    ['role removed', (rows) => { delete rows[`USER#principal-1#ROLE#${SCHOOL}`]; }],
    ['user deactivated', (rows) => { rows['USER#principal-1'] = { status: 'disabled', staffId: 'staff-p1' }; }],
    ['result-cards:manage denied', (rows) => { rows[`USER#principal-1#ROLE#${SCHOOL}`] = { role: 'Principal', isActive: true, permissionOverrides: [{ resource: 'result-cards', action: '*', effect: 'deny' }] }; }],
  ];
  it.each(demotions)('setter %s: nothing is published, the schedule is failed and the leaders are told', async (_label, demote) => {
    const { table, schedules, publisher, events, handoff, messages, identityRows, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    demote(identityRows);
    at('2027-03-01T09:01:00.000Z');
    await expect(publisher.handle(due()[0])).resolves.toBe('failed');

    expect(table.cards().filter((c) => c.status === 'published').map((c) => c.cardId)).toEqual(['c']);
    expect(events.publishResultPublished).not.toHaveBeenCalled();
    expect(handoff.handleResultPublished).not.toHaveBeenCalled();
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))).toMatchObject({ status: 'failed', errorCode: RESULTS_SCHEDULE_SETTER_NOT_ALLOWED, firedAt: '2027-03-01T09:01:00.000Z' });
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))!.claimId).toBeUndefined();
    await expect(schedules.get(SCHOOL, EXAM, ctx)).resolves.toMatchObject({ status: 'failed', errorCode: RESULTS_SCHEDULE_SETTER_NOT_ALLOWED });

    // The leaders who still lead the school, in-app; never the setter.
    expect(messages.send).toHaveBeenCalledTimes(1);
    expect(messages.send).toHaveBeenCalledWith({ tenantId: TENANT }, expect.objectContaining({
      schoolId: SCHOOL, source: 'results.schedule_failed', category: 'general', channels: ['in_app'],
      recipients: ['staff:staff-vp1'], dedupeKey: `${EXAM}:${AT}:setter_not_allowed`,
    }));
    // A second run skips: no publish, no second message.
    await expect(publisher.handle(due()[0] ?? table.outbox()[0])).resolves.toBe('skipped');
    expect(messages.send).toHaveBeenCalledTimes(1);
  });

  it('the setter cannot be looked up: nothing is published, the schedule is failed and the leaders are told', async () => {
    const { table, schedules, publisher, events, messages, readIdentity, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    readIdentity.mockImplementation(async (_t: string, key: string) => {
      if (key.startsWith('USER#principal-1')) throw new Error('AccessDenied');
      return key === 'USER#vp-1' ? { status: 'active', staffId: 'staff-vp1' } : { role: 'VicePrincipal', isActive: true };
    });
    at('2027-03-01T09:00:00.000Z');
    await expect(publisher.handle(due()[0])).resolves.toBe('failed');
    expect(events.publishResultPublished).not.toHaveBeenCalled();
    expect(table.cards().filter((c) => c.status === 'published').map((c) => c.cardId)).toEqual(['c']);
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))).toMatchObject({ status: 'failed', errorCode: RESULTS_SCHEDULE_SETTER_NOT_ALLOWED });
    expect(messages.send).toHaveBeenCalledWith({ tenantId: TENANT }, expect.objectContaining({ recipients: ['staff:staff-vp1'] }));
  });

  it('a failed message send frees the claim and throws, so the retry checks again and sends again (one message by its dedupe key)', async () => {
    const { table, schedules, publisher, events, messages, identityRows, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    identityRows[`USER#principal-1#ROLE#${SCHOOL}`] = { role: 'Teacher', isActive: true };
    at('2027-03-01T09:00:00.000Z');
    const [item] = due();
    messages.send.mockRejectedValueOnce(new Error('queue down'));
    await expect(publisher.handle(item)).rejects.toThrow('queue down');
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))).toMatchObject({ status: 'publishing', claimedAt: '' });
    await expect(publisher.handle(item)).resolves.toBe('failed');
    expect(messages.send).toHaveBeenCalledTimes(2);
    expect(events.publishResultPublished).not.toHaveBeenCalled();
  });

  it('no leader left to tell: still fails without publishing', async () => {
    const { table, schedules, publisher, events, messages, identityRows, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    identityRows[`USER#principal-1#ROLE#${SCHOOL}`] = { role: 'Teacher', isActive: true };
    identityRows[`USER#vp-1#ROLE#${SCHOOL}`] = { role: 'Teacher', isActive: true };
    at('2027-03-01T09:00:00.000Z');
    await expect(publisher.handle(due()[0])).resolves.toBe('failed');
    expect(messages.send).not.toHaveBeenCalled();
    expect(events.publishResultPublished).not.toHaveBeenCalled();
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))!.errorCode).toBe(RESULTS_SCHEDULE_SETTER_NOT_ALLOWED);
  });
});

describe('the switch is the emergency stop at fire time (#2381)', () => {
  it('switched off after the time was set: nothing is published, the schedule is failed and the leaders are told', async () => {
    const { table, schedules, publisher, events, handoff, messages, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadResultsSchedule: 'off' } });
    at('2027-03-01T09:01:00.000Z');
    await expect(publisher.handle(due()[0])).resolves.toBe('failed');

    expect(table.cards().filter((c) => c.status === 'published').map((c) => c.cardId)).toEqual(['c']);
    expect(events.publishResultPublished).not.toHaveBeenCalled();
    expect(handoff.handleResultPublished).not.toHaveBeenCalled();
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))).toMatchObject({ status: 'failed', errorCode: RESULTS_SCHEDULE_SWITCHED_OFF, firedAt: '2027-03-01T09:01:00.000Z' });
    await expect(schedules.get(SCHOOL, EXAM, ctx)).resolves.toMatchObject({ status: 'failed', errorCode: RESULTS_SCHEDULE_SWITCHED_OFF });
    expect(messages.send).toHaveBeenCalledTimes(1);
    expect(messages.send).toHaveBeenCalledWith({ tenantId: TENANT }, expect.objectContaining({
      schoolId: SCHOOL, source: 'results.schedule_failed', channels: ['in_app'],
      recipients: ['staff:staff-vp1'], dedupeKey: `${EXAM}:${AT}:switched_off`,
      body: expect.stringContaining('scheduled publishing is turned off'),
    }));
    await expect(publisher.handle(due()[0] ?? table.outbox()[0])).resolves.toBe('skipped');
    expect(messages.send).toHaveBeenCalledTimes(1);
  });

  it('the switch is unset at fire time: reads as off, nothing is published', async () => {
    const { table, schedules, publisher, events, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    process.env.CORE_FLAGS_JSON = '{}';
    at('2027-03-01T09:00:00.000Z');
    await expect(publisher.handle(due()[0])).resolves.toBe('failed');
    expect(events.publishResultPublished).not.toHaveBeenCalled();
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))!.errorCode).toBe(RESULTS_SCHEDULE_SWITCHED_OFF);
  });

  it('the switch cannot be read: nothing is published, the schedule is failed and the leaders are told', async () => {
    const { table, cards, messages, readIdentity, schedules, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    const publishExamCards = jest.spyOn(cards, 'publishExamCards');
    const clock = new Date('2027-03-01T09:00:00.000Z');
    const ids = ['claim-x'];
    const unreadable = new ScheduledResultsPublisher(table as never, cards, new IdentityTableScheduleAuthority(readIdentity), messages,
      () => clock, () => ids.shift()!, async () => { throw new Error('flags unavailable'); });
    at(clock.toISOString());
    await expect(unreadable.handle(due()[0])).resolves.toBe('failed');
    expect(publishExamCards).not.toHaveBeenCalled();
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))).toMatchObject({ status: 'failed', errorCode: RESULTS_SCHEDULE_SWITCHED_OFF });
    expect(messages.send).toHaveBeenCalledWith({ tenantId: TENANT }, expect.objectContaining({ recipients: ['staff:staff-vp1'], dedupeKey: `${EXAM}:${AT}:switched_off` }));
  });

  it('a switch turned off and back on before the time still publishes', async () => {
    const { table, schedules, publisher, due, at } = setup();
    await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadResultsSchedule: 'off' } });
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadResultsSchedule: 'on' } });
    at('2027-03-01T09:00:00.000Z');
    await expect(publisher.handle(due()[0])).resolves.toBe('published');
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))!.status).toBe('published');
  });
});

describe('the scheduled publish keeps the term attendance (acadCardAttendance)', () => {
  it('reads the term when the time is set, and hands it to the run that has no token', async () => {
    const { table, cards, publisher, at } = setup();
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadResultsSchedule: 'on', acadCardAttendance: 'on' } });
    const basis = { startDate: '2026-11-01', endDate: '2027-03-01', counting: {}, schoolDays: ['2027-01-05'] };
    const attendance = { termBasis: jest.fn(async () => basis) };
    const schedules = new ResultsScheduleService(table as never, new AcademicAuditService(table as never), undefined, attendance as never);
    table.row(`EXAM#${SCHOOL}#${EXAM}`)!.termId = 'term-1';
    table.row(`EXAM#${SCHOOL}#${EXAM}`)!.academicYearId = 'year-1';
    const out = await schedules.set(SCHOOL, EXAM, { publishAt: AT }, ctx, T0);
    expect(out).not.toHaveProperty('attendanceBasis');
    expect(attendance.termBasis).toHaveBeenCalledWith(SCHOOL, 'year-1', 'term-1', ctx, new Date(AT));
    expect(table.row(resultsScheduleKey(SCHOOL, EXAM))).toMatchObject({ attendanceBasis: basis });

    const publish = jest.spyOn(cards, 'publishExamCards');
    at(AT);
    await expect(publisher.handle(table.outbox()[0])).resolves.toBe('published');
    expect(publish).toHaveBeenCalledWith(
      { schoolId: SCHOOL, examId: EXAM }, expect.objectContaining({ jwtToken: '' }), expect.anything(), basis,
    );
  });
});
