import { GuardianFormRemindService } from './guardian-form-remind.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const FORM = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2026-12-17T06:00:00.000Z');
const ctx = { tenantId: TENANT, userId: 'office-1', role: 'Staff', jwtToken: 't' } as never;
const key = (party: string) => `REMINDED#form#${SCHOOL}#${FORM}#${party}`;

const students = [
  { studentId: 's1', guardians: [{ userId: 'g1' }, { userId: 'g2' }] },
  { studentId: 's2', guardians: [{ userId: 'g1' }] },
  { studentId: 's3', guardians: [{ firstName: 'No login' }] },
  { studentId: 's4' },
];

function setup(opts: { reminded?: Array<{ party: string; remindedOn: string }>; sendStatus?: string; flagOff?: boolean } = {}) {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadGuardianForms: 'on', ...(!opts.flagOff && { acadFormRemind: 'on' }) } });
  const forms = { unanswered: jest.fn().mockResolvedValue({ form: { formId: FORM, title: 'Zoo trip' }, today: '2026-12-17', students }) };
  const dynamoDb = {
    getSystemClient: jest.fn().mockReturnValue({}),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => (opts.reminded ?? [])
      .map((r) => ({ entityType: 'REMINDED_PARTY', entityKey: key(r.party), ...r }))
      .filter((r) => keys.some((k) => k.entityKey === r.entityKey))),
    batchWriteItems: jest.fn().mockResolvedValue(undefined),
  };
  const audit = { commit: jest.fn().mockResolvedValue('committed') };
  const systemMessages = { send: jest.fn().mockResolvedValue({ status: opts.sendStatus ?? 'queued', sendId: 'x', recipients: 1 }) };
  const svc = new GuardianFormRemindService(forms as never, dynamoDb as never, audit as never, systemMessages as never);
  return { svc, forms, dynamoDb, audit, systemMessages };
}

describe('GuardianFormRemindService (#2421)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('is 404 while the switch is off', async () => {
    const { svc, forms, systemMessages } = setup({ flagOff: true });
    await expect(svc.remind(SCHOOL, FORM, ctx, NOW)).rejects.toMatchObject({ response: { code: 'FORM_REMIND_DISABLED' } });
    expect(forms.unanswered).not.toHaveBeenCalled();
    expect(systemMessages.send).not.toHaveBeenCalled();
  });

  it('leaves out a guardian with a contact restriction; a student with no other guardian counts as unreachable', async () => {
    const { svc, forms, systemMessages } = setup();
    forms.unanswered.mockResolvedValue({ form: { formId: FORM, title: 'Zoo trip' }, today: '2026-12-17', students: [
      { studentId: 's1', guardians: [{ userId: 'g1' }, { userId: 'g2', contactRestricted: true }] },
      { studentId: 's2', guardians: [{ userId: 'g3', contactRestricted: true }] },
    ] });
    const out = await svc.remind(SCHOOL, FORM, ctx, NOW);
    expect(out).toMatchObject({ missingTotal: 2, sent: 1, unreachable: 1 });
    expect(systemMessages.send.mock.calls[0][1].recipients).toEqual(['guardian:g1']);
  });

  it('reminds each signed-in guardian of an unanswered student once, in-app and push, never SMS', async () => {
    const { svc, systemMessages, dynamoDb, audit } = setup();
    const out = await svc.remind(SCHOOL, FORM, ctx, NOW);
    expect(out).toEqual({ status: 'sent', date: '2026-12-17', missingTotal: 4, sent: 2, skipped: 0, unreachable: 2 });
    expect(systemMessages.send).toHaveBeenCalledTimes(1);
    const [sendCtx, input] = systemMessages.send.mock.calls[0];
    expect(sendCtx).toEqual({ tenantId: TENANT });
    expect(input).toMatchObject({
      schoolId: SCHOOL, source: 'forms.reminder', category: 'reminder', recipients: ['guardian:g1', 'guardian:g2'],
      title: 'Zoo trip', body: 'Reminder: please answer this form.', link: `/forms/${FORM}`, channels: ['in_app', 'push'],
    });
    expect(input.dedupeKey).toMatch(new RegExp(`^${FORM}:2026-12-17:g:[0-9a-f]{24}$`));
    const rows = dynamoDb.batchWriteItems.mock.calls[0][1].map((w: { PutRequest: { Item: Record<string, unknown> } }) => w.PutRequest.Item);
    expect(rows.map((r: Record<string, unknown>) => r.entityKey)).toEqual([key('guardian:g1'), key('guardian:g2')]);
    expect(rows[0]).toMatchObject({ entityType: 'REMINDED_PARTY', remindedOn: '2026-12-17', remindedAt: NOW.toISOString() });
    expect(rows[0].ttl).toBeGreaterThan(NOW.getTime() / 1000);
    expect(audit.commit.mock.calls[0][3]).toEqual([expect.objectContaining({ action: 'FORM_REMINDED', after: { date: '2026-12-17', sent: 2, skipped: 0 } })]);
  });

  it('skips a guardian already reminded today, and reminds one reminded on an earlier day', async () => {
    const { svc, systemMessages } = setup({ reminded: [{ party: 'guardian:g1', remindedOn: '2026-12-17' }, { party: 'guardian:g2', remindedOn: '2026-12-16' }] });
    const out = await svc.remind(SCHOOL, FORM, ctx, NOW);
    expect(out).toMatchObject({ status: 'sent', sent: 1, skipped: 1 });
    expect(systemMessages.send.mock.calls[0][1].recipients).toEqual(['guardian:g2']);
  });

  it('sends nothing a second time the same day', async () => {
    const { svc, systemMessages, dynamoDb, audit } = setup({ reminded: [{ party: 'guardian:g1', remindedOn: '2026-12-17' }, { party: 'guardian:g2', remindedOn: '2026-12-17' }] });
    expect(await svc.remind(SCHOOL, FORM, ctx, NOW)).toMatchObject({ status: 'already_sent', sent: 0, skipped: 2 });
    expect(systemMessages.send).not.toHaveBeenCalled();
    expect(dynamoDb.batchWriteItems).not.toHaveBeenCalled();
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('counts a racing call\'s send as skipped', async () => {
    const { svc, dynamoDb } = setup({ sendStatus: 'duplicate' });
    expect(await svc.remind(SCHOOL, FORM, ctx, NOW)).toMatchObject({ status: 'already_sent', sent: 0, skipped: 2 });
    expect(dynamoDb.batchWriteItems).not.toHaveBeenCalled();
  });

  it('says nobody when every unanswered student has no guardian who signs in', async () => {
    const { svc, forms, systemMessages } = setup();
    forms.unanswered.mockResolvedValue({ form: { formId: FORM, title: 'Zoo trip' }, today: '2026-12-17', students: [students[2]] });
    expect(await svc.remind(SCHOOL, FORM, ctx, NOW)).toEqual({ status: 'nobody', date: '2026-12-17', missingTotal: 1, sent: 0, skipped: 0, unreachable: 1 });
    expect(systemMessages.send).not.toHaveBeenCalled();
  });

  it('records nothing when system messages are off for the school', async () => {
    const { svc, dynamoDb, audit } = setup({ sendStatus: 'disabled' });
    expect(await svc.remind(SCHOOL, FORM, ctx, NOW)).toMatchObject({ status: 'disabled', sent: 0 });
    expect(dynamoDb.batchWriteItems).not.toHaveBeenCalled();
    expect(audit.commit).not.toHaveBeenCalled();
  });
});
