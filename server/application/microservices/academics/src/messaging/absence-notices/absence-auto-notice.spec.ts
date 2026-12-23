/**
 * #2498 — families are told of an absence automatically at the school's send
 * time, in the app and by push only, once per student per day; a mark corrected
 * before then sends nothing, and a late arrival after it gets one correction.
 * Every channel is a mock: nothing is ever sent.
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import { updateAbsenceAutoNoticeSchema } from '@aibrains/shared-types';
import { EntityKeyBuilder } from '../../common/entities/base.entity';
import { systemSendId } from '../system/system-messages.service';
import { guardianRecipients } from '../family-recipients';
import {
  ABSENCE_AUTO_NOTICE, ABSENCE_CORRECTION_SOURCE, ABSENCE_NOTICE_SOURCE, AbsenceAutoNoticeHandler,
  absenceAutoNoticeItem, sendInstant, type AbsenceAutoNoticePayload,
} from './absence-auto-notice';
import { AbsenceNoticeScheduler } from './absence-notice-scheduler.service';
import { AbsenceAutoNoticeSettingsService } from './absence-auto-notice-settings.service';

const TENANT = 'tenant-a';
const SCHOOL = '33333333-0000-4000-8000-000000000001';
const ABSENT = '55555555-0000-4000-8000-000000000001';
const LATE = '55555555-0000-4000-8000-000000000002';
const PRESENT = '55555555-0000-4000-8000-000000000003';
const DATE = '2026-12-23';
const SEND_AT = '2026-12-23T16:00:00.000Z';
const AFTER = new Date('2026-12-23T16:05:00.000Z');
const BEFORE = new Date('2026-12-23T14:00:00.000Z');

const flags = (mode: string, extra: Record<string, string> = {}) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAbsenceAutoNotify: mode, ...extra } });
};
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const payload = (over: Partial<AbsenceAutoNoticePayload> = {}): AbsenceAutoNoticePayload => ({
  schoolId: SCHOOL, date: DATE, sendAt: SEND_AT, displayDate: '2083-09-08', studentIds: [ABSENT, LATE, PRESENT], schoolWeek: [1, 2, 3, 4, 5], ...over,
});
const student = (studentId: string, firstName: string, over: Record<string, unknown> = {}) => ({
  tenantId: TENANT, studentId, firstName, status: 'active',
  guardians: [{ guardianId: `g-${firstName}`, userId: `u-${firstName}`, isPrimary: true }, { guardianId: `h-${firstName}`, isPrimary: false }],
  ...over,
});
const day = (studentId: string, status: string, schoolId = SCHOOL) => ({ tenantId: TENANT, studentId, schoolId, status });
const noticeSendId = (studentId: string) => systemSendId(TENANT, SCHOOL, ABSENCE_NOTICE_SOURCE, `${DATE}:${studentId}`);

function setup(opts: { settings?: unknown; days?: unknown[]; students?: unknown[]; told?: string[]; final?: string[]; now?: Date } = {}) {
  const settings = 'settings' in opts ? opts.settings : { enabled: true, sendAt: '21:45' };
  const days = opts.days ?? [day(ABSENT, 'absent'), day(LATE, 'present'), day(PRESENT, 'present')];
  const students = opts.students ?? [student(ABSENT, 'Ethan'), student(LATE, 'Mia'), student(PRESENT, 'Noah')];
  const told = new Set((opts.told ?? []).map(noticeSendId));
  const ddb = {
    getSystemClient: () => ({}),
    queryGSI: jest.fn(),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === EntityKeyBuilder.absenceAutoNotice(SCHOOL) ? settings : null)),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => {
      const k = keys[0]?.entityKey ?? '';
      if (k.startsWith('STUDENT#')) return students;
      if (k.startsWith('SCH_ATTEND#') || k.includes('ATTEND')) return days;
      return [...told].filter((id) => keys.some((x) => x.entityKey === EntityKeyBuilder.systemMessage(SCHOOL, id))).map((sendId) => ({ sendId }));
    }),
  };
  const systemMessages = { send: jest.fn().mockResolvedValue({ status: 'queued', sendId: 'x', recipients: 1 }) };
  const handler = new AbsenceAutoNoticeHandler(ddb as never, systemMessages, () => opts.now ?? AFTER);
  const finalFor = jest.fn(async (_c: unknown, _s: string, _d: string, ids: readonly string[]) => new Set((opts.final ?? ids) as string[]));
  handler.registerFor = () => ({ finalFor });
  const item = absenceAutoNoticeItem(TENANT, payload(), BEFORE);
  return { handler, systemMessages, finalFor, ddb, item };
}

describe('sendInstant', () => {
  it('is the school\'s wall-clock time on the day, in the tenant time zone', () => {
    expect(sendInstant('2026-12-23', '11:00', 'Asia/Kathmandu')).toBe('2026-12-23T05:15:00.000Z');
    expect(sendInstant('2026-12-23', '11:00', 'America/New_York')).toBe('2026-12-23T16:00:00.000Z');
    expect(sendInstant('2026-12-23', '09:30', null)).toBe('2026-12-23T09:30:00.000Z');
  });
});

describe('absenceAutoNoticeItem', () => {
  it('waits for the send time, and saving the same register again before it adds nothing', () => {
    const a = absenceAutoNoticeItem(TENANT, payload(), BEFORE);
    const b = absenceAutoNoticeItem(TENANT, payload({ studentIds: [PRESENT, ABSENT, LATE] }), new Date(BEFORE.getTime() + 60_000));
    expect(a).toMatchObject({ kind: ABSENCE_AUTO_NOTICE, status: 'pending', nextAttemptAt: SEND_AT, gsi15sk: SEND_AT });
    expect(b.entityKey).toBe(a.entityKey);
    expect(absenceAutoNoticeItem(TENANT, payload({ studentIds: [ABSENT] }), BEFORE).entityKey).not.toBe(a.entityKey);
  });

  it('after the send time is due at once, and each save is its own item', () => {
    const a = absenceAutoNoticeItem(TENANT, payload(), AFTER);
    const b = absenceAutoNoticeItem(TENANT, payload(), AFTER);
    expect(a.nextAttemptAt).toBe(AFTER.toISOString());
    expect(b.entityKey).not.toBe(a.entityKey);
  });
});

describe('AbsenceAutoNoticeHandler', () => {
  it('tells the family of a student still absent, in the app and by push, with the date in the school\'s calendar, once per student per day', async () => {
    flags('on');
    const { handler, systemMessages, item } = setup();
    expect(await handler.handle(item)).toEqual({ notices: 1, corrections: 0 });
    expect(systemMessages.send).toHaveBeenCalledTimes(1);
    const [ctx, input] = systemMessages.send.mock.calls[0];
    expect(ctx).toEqual({ tenantId: TENANT });
    expect(input).toMatchObject({
      schoolId: SCHOOL, source: ABSENCE_NOTICE_SOURCE, dedupeKey: `${DATE}:${ABSENT}`, category: 'attendance',
      recipients: ['guardian:u-Ethan'], channels: ['in_app', 'push'], title: 'Absence notice',
    });
    expect(input.channels).not.toContain('whatsapp');
    expect(input.body).toContain('Ethan');
    expect(input.body).toContain('2083-09-08');
    expect(input.body).not.toContain(DATE);
  });

  it('sends nothing for a mark corrected before the send time', async () => {
    flags('on');
    const { handler, systemMessages, item } = setup({ days: [day(ABSENT, 'present'), day(LATE, 'present'), day(PRESENT, 'present')] });
    expect(await handler.handle(item)).toEqual({ notices: 0, corrections: 0 });
    expect(systemMessages.send).not.toHaveBeenCalled();
  });

  it('sends one correction to a family told of an absence when the student is then marked present', async () => {
    flags('on');
    const { handler, systemMessages, item } = setup({ days: [day(LATE, 'present'), day(PRESENT, 'present')], told: [LATE] });
    expect(await handler.handle(item)).toEqual({ notices: 0, corrections: 1 });
    expect(systemMessages.send).toHaveBeenCalledTimes(1);
    expect(systemMessages.send.mock.calls[0][1]).toMatchObject({
      source: ABSENCE_CORRECTION_SOURCE, dedupeKey: `${DATE}:${LATE}`, recipients: ['guardian:u-Mia'], channels: ['in_app', 'push'], title: 'Attendance update',
    });
  });

  it('counts a repeat (the dedupe key answered duplicate) as nothing new', async () => {
    flags('on');
    const { handler, systemMessages, item } = setup();
    systemMessages.send.mockResolvedValue({ status: 'duplicate', sendId: 'x', recipients: 1 });
    expect(await handler.handle(item)).toEqual({ notices: 0, corrections: 0 });
  });

  it('holds a student whose register is not final yet', async () => {
    flags('on');
    const { handler, systemMessages, item, finalFor } = setup({ final: [] });
    expect(await handler.handle(item)).toEqual({ notices: 0, corrections: 0 });
    expect(finalFor).toHaveBeenCalledWith(expect.anything(), SCHOOL, DATE, [ABSENT], expect.objectContaining({ tenantId: TENANT }));
    expect(systemMessages.send).not.toHaveBeenCalled();
  });

  it('skips a row of another school, an inactive student and a family with no app', async () => {
    flags('on');
    const { handler, systemMessages, item } = setup({
      days: [day(ABSENT, 'absent', '33333333-0000-4000-8000-000000000009'), day(LATE, 'absent'), day(PRESENT, 'absent')],
      students: [student(ABSENT, 'Ethan'), student(LATE, 'Mia', { status: 'inactive' }), student(PRESENT, 'Noah', { guardians: [{ guardianId: 'g', isPrimary: true }] })],
    });
    expect(await handler.handle(item)).toEqual({ notices: 0, corrections: 0 });
    expect(systemMessages.send).not.toHaveBeenCalled();
  });

  it('skips a student who has left and a guardian with a contact restriction', async () => {
    flags('on');
    const { handler, systemMessages, item } = setup({
      days: [day(ABSENT, 'absent'), day(LATE, 'absent'), day(PRESENT, 'absent')],
      students: [
        student(ABSENT, 'Ethan', { status: 'withdrawn' }),
        student(LATE, 'Mia', { status: 'graduated' }),
        student(PRESENT, 'Noah', { guardians: [{ guardianId: 'g', userId: 'u-Noah', isPrimary: true, contactRestricted: true }] }),
      ],
    });
    expect(await handler.handle(item)).toEqual({ notices: 0, corrections: 0 });
    expect(systemMessages.send).not.toHaveBeenCalled();
  });

  it.each([
    ['the switch is off', 'off', { enabled: true, sendAt: '11:00' }],
    ['the school has not turned it on', 'on', null],
    ['the school turned it off', 'on', { enabled: false, sendAt: '11:00' }],
  ])('sends nothing when %s', async (_n, mode, settings) => {
    flags(mode);
    const { handler, systemMessages, item } = setup({ settings });
    expect(await handler.handle(item)).toBe('skipped');
    expect(systemMessages.send).not.toHaveBeenCalled();
  });

  it('throws on an early delivery so the outbox retries, and when a family could not be queued', async () => {
    flags('on');
    const early = setup({ now: BEFORE });
    await expect(early.handler.handle(early.item)).rejects.toThrow(/not due/);
    expect(early.systemMessages.send).not.toHaveBeenCalled();
    const failing = setup();
    failing.systemMessages.send.mockRejectedValue(new Error('down'));
    await expect(failing.handler.handle(failing.item)).rejects.toThrow(/could not be queued/);
  });

  it('skips a malformed item', async () => {
    flags('on');
    const { handler, item } = setup();
    expect(await handler.handle({ ...item, payload: { schoolId: SCHOOL } })).toBe('skipped');
  });
});

describe('absence notice recipients (family-message rule)', () => {
  it('is the guardians with the app, never a restricted contact', () => {
    expect(guardianRecipients({ guardians: [
      { userId: 'b', contactRestricted: false }, { userId: 'a' }, { userId: 'c', contactRestricted: true }, {},
    ] as never })).toEqual(['guardian:a', 'guardian:b']);
  });
});

describe('AbsenceNoticeScheduler', () => {
  const context = { tenantId: TENANT, userId: 'teacher-1', jwtToken: 't' } as never;
  function scheduler(settings: unknown = { enabled: true, sendAt: '11:00' }) {
    const send = jest.fn().mockResolvedValue({});
    const ddb = {
      getClient: jest.fn().mockResolvedValue({ send }),
      getTableName: () => 'table',
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === EntityKeyBuilder.absenceAutoNotice(SCHOOL) ? settings : null)),
    };
    const identity = { getTenantTimezone: jest.fn().mockResolvedValue('America/New_York'), getSchoolConfiguration: jest.fn().mockResolvedValue({ schoolDays: [1, 2, 3, 4, 5] }) };
    const policy = { resolveEffectivePolicy: jest.fn().mockResolvedValue({ effectiveMode: 'daily_presence' }) };
    const metadata = { getArchetype: jest.fn().mockResolvedValue('GENERIC') };
    const s = new AbsenceNoticeScheduler(ddb as never, identity as never, policy as never, metadata as never);
    const dispatch = jest.fn().mockResolvedValue(undefined);
    s.outbox = { dispatch };
    return { s, send, dispatch };
  }
  const saved = { schoolId: SCHOOL, date: DATE, studentIds: [ABSENT, PRESENT, ABSENT] };

  it('queues one outbox item for the send time with the register rule\'s inputs, and dispatches nothing early', async () => {
    flags('on');
    const { s, send, dispatch } = scheduler();
    expect(await s.afterSave(saved, context, BEFORE)).toBe('queued');
    const put = send.mock.calls[0][0].params ?? send.mock.calls[0][0].input;
    expect(put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(put.Item).toMatchObject({
      kind: ABSENCE_AUTO_NOTICE, nextAttemptAt: SEND_AT,
      payload: { schoolId: SCHOOL, date: DATE, sendAt: SEND_AT, displayDate: DATE, studentIds: [ABSENT, PRESENT].sort(), schoolWeek: [1, 2, 3, 4, 5], mode: 'daily_presence' },
    });
    expect(JSON.stringify(put.Item)).not.toMatch(/Ethan|guardian/);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('after the send time dispatches the item at once', async () => {
    flags('on');
    const { s, dispatch } = scheduler();
    expect(await s.afterSave(saved, context, AFTER)).toBe('queued');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('answers already-queued for the same register saved again', async () => {
    flags('on');
    const { s, send } = scheduler();
    send.mockRejectedValue(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }));
    expect(await s.afterSave(saved, context, BEFORE)).toBe('already-queued');
  });

  it.each([
    ['the switch is off', 'off', { enabled: true, sendAt: '11:00' }, saved],
    ['the school has not turned it on', 'on', null, saved],
    ['a back-filled day', 'on', { enabled: true, sendAt: '11:00' }, { ...saved, date: '2026-12-22' }],
    ['no students', 'on', { enabled: true, sendAt: '11:00' }, { ...saved, studentIds: [] }],
  ])('queues nothing for %s', async (_n, mode, settings, input) => {
    flags(mode);
    const { s, send } = scheduler(settings);
    expect(await s.afterSave(input, context, BEFORE)).toBe('off');
    expect(send).not.toHaveBeenCalled();
  });

  it('never fails the save', async () => {
    flags('on');
    const { s, send } = scheduler();
    send.mockRejectedValue(new Error('throttled'));
    await expect(s.afterSave(saved, context, BEFORE)).resolves.toBe('off');
  });
});

describe('AbsenceAutoNoticeSettingsService', () => {
  const context = { tenantId: TENANT, userId: 'admin-1', jwtToken: 't' } as never;
  function service(existing: unknown = null) {
    const ddb = { getClient: jest.fn().mockResolvedValue({}), getTableName: () => 'table', getItem: jest.fn().mockResolvedValue(existing) };
    const dataScope = { resolveScope: jest.fn().mockResolvedValue({}) };
    const audit = { commit: jest.fn().mockResolvedValue('committed') };
    return { svc: new AbsenceAutoNoticeSettingsService(ddb as never, dataScope as never, audit as never), audit, dataScope };
  }

  it('reads off, with the default time, until the switch and the school turn it on', async () => {
    flags('off');
    expect(await service({ enabled: true, sendAt: '10:30' }).svc.get(SCHOOL, context)).toEqual({ schoolId: SCHOOL, available: false, enabled: false, sendAt: '11:00' });
    flags('on');
    expect(await service().svc.get(SCHOOL, context)).toEqual({ schoolId: SCHOOL, available: true, enabled: false, sendAt: '11:00' });
    expect(await service({ enabled: true, sendAt: '10:30', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'u' }).svc.get(SCHOOL, context))
      .toMatchObject({ available: true, enabled: true, sendAt: '10:30' });
  });

  it('saves the choice with an audit row, and refuses a stale edit', async () => {
    flags('on');
    const { svc, audit } = service({ enabled: false, sendAt: '11:00', version: 2, createdAt: 'c', createdBy: 'u' });
    expect(await svc.update(SCHOOL, { enabled: true, sendAt: '10:30' }, context)).toMatchObject({ available: true, enabled: true, sendAt: '10:30' });
    const [, , [put], [event]] = audit.commit.mock.calls[0];
    expect(put.Put.Item).toMatchObject({ entityType: 'ABSENCE_AUTO_NOTICE', enabled: true, sendAt: '10:30', version: 3 });
    expect(put.Put.ExpressionAttributeValues).toEqual({ ':v': 2 });
    expect(event).toMatchObject({ action: 'ABSENCE_AUTO_NOTICE_UPDATED', before: { enabled: false }, after: { enabled: true, sendAt: '10:30' } });
    audit.commit.mockRejectedValue({ name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] });
    await expect(svc.update(SCHOOL, { enabled: false, sendAt: '10:30' }, context)).rejects.toBeInstanceOf(ConflictException);
  });

  it('answers 404 while the switch is off', async () => {
    flags('off');
    await expect(service().svc.update(SCHOOL, { enabled: true, sendAt: '11:00' }, context)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('takes a 24-hour HH:MM time only', () => {
    expect(updateAbsenceAutoNoticeSchema.safeParse({ enabled: true, sendAt: '11:00' }).success).toBe(true);
    for (const sendAt of ['11', '24:00', '9:30', '11:00 AM']) expect(updateAbsenceAutoNoticeSchema.safeParse({ enabled: true, sendAt }).success).toBe(false);
  });
});
