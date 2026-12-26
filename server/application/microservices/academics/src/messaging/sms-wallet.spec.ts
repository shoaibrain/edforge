/**
 * #1933 (C2.3) — the prepaid SMS wallet: part counting, whole-paisa charges,
 * owner top-ups, and the charge riding in the absence send's own transaction
 * (all or nothing). There is no SMS provider yet, so these tests turn
 * delivery on with a spy; in the service it is off.
 */
import { SCHOOL } from '../../../../test/access-harness';
import { AbsenceTextsService } from './absence-texts.service';
import { SmsWalletService, SMS_PRICE_KEY } from './sms-wallet.service';
import {
  chargeItems, MAX_TOPUP_PAISA, paisaFromNpr, sendCharge, SMS_WALLET_ENTRY_PREFIX, SMS_WALLET_KEY, SMS_WALLET_TOPUP_PREFIX,
  smsSegments, topUpItems, topUpReferenceDigest, walletEntryKey,
} from './sms-wallet-rules';

const ctx = { tenantId: 't', userId: 'head-1', jwtToken: 'j', role: 'User' } as any;
const NOW = new Date('2026-12-17T03:00:00.000Z');
const flags = (extra: Record<string, unknown> = {}) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadAbsenceTexts: 'on', acadSmsWallet: 'on', [SMS_PRICE_KEY]: '120', ...extra } });
};
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);

describe('sms-wallet rules', () => {
  it('counts GSM-7 parts at 160 alone and 153 joined; extension characters take two', () => {
    expect(smsSegments('')).toBe(1);
    expect(smsSegments('a'.repeat(160))).toBe(1);
    expect(smsSegments('a'.repeat(161))).toBe(2);
    expect(smsSegments('a'.repeat(306))).toBe(2);
    expect(smsSegments('a'.repeat(307))).toBe(3);
    expect(smsSegments('€'.repeat(80))).toBe(1);
    expect(smsSegments('€'.repeat(81))).toBe(2);
  });

  it('counts any Nepali text as UCS-2: 70 alone, 67 joined', () => {
    expect(smsSegments('क'.repeat(70))).toBe(1);
    expect(smsSegments('क'.repeat(71))).toBe(2);
    expect(smsSegments(`Ram ${'क'.repeat(130)}`)).toBe(2);
    expect(smsSegments(`Ram ${'क'.repeat(131)}`)).toBe(3);
  });

  it('charges every part of every text, in whole paisa', () => {
    expect(sendCharge(['short', 'a'.repeat(200)], 120)).toEqual({ messages: 2, segments: 3, amountPaisa: 360 });
    expect(sendCharge([], 120)).toEqual({ messages: 0, segments: 0, amountPaisa: 0 });
    expect(() => sendCharge(['x'], 1.5)).toThrow('whole number');
    expect(() => sendCharge(['x'], 0)).toThrow('whole number');
  });

  it('reads rupees with at most two decimals as whole paisa', () => {
    expect(paisaFromNpr('1500')).toBe(150_000);
    expect(paisaFromNpr('1500.5')).toBe(150_050);
    expect(paisaFromNpr(' 0.75 ')).toBe(75);
    for (const bad of ['', '-5', '1.234', '1,500', 'abc']) expect(() => paisaFromNpr(bad)).toThrow('rupees');
  });

  it('orders ledger entries newest first', () => {
    const older = walletEntryKey('2026-12-17T03:00:00.000Z', 'a');
    const newer = walletEntryKey('2026-12-17T03:00:01.000Z', 'b');
    expect(newer < older).toBe(true);
    expect(newer.startsWith(SMS_WALLET_ENTRY_PREFIX)).toBe(true);
  });

  it('a charge only moves the balance down when it covers it, and writes one negative entry', () => {
    const [update, put] = chargeItems('table', 't', { sendId: 's1', schoolId: SCHOOL, messages: 2, segments: 3, pricePaisaPerSegment: 120, amountPaisa: 360 }, NOW.toISOString(), 'e1', 'head-1') as any[];
    expect(update.Update).toMatchObject({
      Key: { tenantId: 't', entityKey: SMS_WALLET_KEY },
      ConditionExpression: 'balancePaisa >= :amount',
      UpdateExpression: expect.stringContaining('ADD balancePaisa :debit'),
      ExpressionAttributeValues: expect.objectContaining({ ':amount': 360, ':debit': -360 }),
    });
    expect(put.Put.Item).toMatchObject({ kind: 'SEND_CHARGE', amountPaisa: -360, sendId: 's1', messages: 2, segments: 3, by: 'head-1' });
    expect(() => chargeItems('table', 't', { sendId: 's', schoolId: SCHOOL, messages: 0, segments: 0, pricePaisaPerSegment: 1, amountPaisa: 0 }, NOW.toISOString(), 'e', 'u')).toThrow('positive');
  });

  it('a top-up credits the wallet, records the method and reference, and locks the reference', () => {
    const items = topUpItems('table', 't', { amountPaisa: 150_000, reference: 'NIC Asia 4411', method: 'bank' }, NOW.toISOString(), 'e2', 'shoaib') as any[];
    expect(items[0].Update).toMatchObject({ Key: { tenantId: 't', entityKey: SMS_WALLET_KEY }, ExpressionAttributeValues: expect.objectContaining({ ':credit': 150_000 }) });
    expect(items[0].Update.ConditionExpression).toBeUndefined();
    expect(items[1].Put.Item).toMatchObject({ kind: 'TOP_UP', amountPaisa: 150_000, paymentMethod: 'bank', reference: 'NIC Asia 4411', by: 'owner:shoaib' });
    expect(items[2].Put).toMatchObject({
      ConditionExpression: 'attribute_not_exists(entityKey)',
      Item: { entityKey: `${SMS_WALLET_TOPUP_PREFIX}${topUpReferenceDigest('t', 'nic asia 4411')}` },
    });
    expect(() => topUpItems('table', 't', { amountPaisa: 0, reference: 'r', method: 'cash' }, NOW.toISOString(), 'e', 'shoaib')).toThrow('top-up');
    expect(() => topUpItems('table', 't', { amountPaisa: MAX_TOPUP_PAISA + 1, reference: 'r', method: 'cash' }, NOW.toISOString(), 'e', 'shoaib')).toThrow('top-up');
    expect(() => topUpItems('table', 't', { amountPaisa: 100, reference: ' ', method: 'cash' }, NOW.toISOString(), 'e', 'shoaib')).toThrow('reference');
  });
});

describe('SmsWalletService', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });
  const ddbWith = (balancePaisa?: number): any => ({
    getTableName: () => 'table',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === SMS_WALLET_KEY && balancePaisa !== undefined ? { balancePaisa, updatedAt: 'x' } : null)),
    query: jest.fn().mockResolvedValue({ items: [{ entityKey: 'k', kind: 'TOP_UP', amountPaisa: 500, at: 'a', reference: 'r', by: 'owner:x' }], hasMore: false }),
  });
  const send = { sendId: 's1', schoolId: SCHOOL, texts: ['Ram was absent on 2026-12-17.'] };

  it('has no delivery yet, so no send is charged even with the wallet on', async () => {
    flags();
    const svc = new SmsWalletService(ddbWith(10_000));
    expect(svc.deliveryAvailable()).toBe(false);
    expect(await svc.planCharge({} as any, ctx, send, NOW)).toBeNull();
  });

  it('with delivery: off flag or nothing to send is no charge; no price or too little balance is refused', async () => {
    const svc = new SmsWalletService(ddbWith(100));
    jest.spyOn(svc, 'deliveryAvailable').mockReturnValue(true);
    flags({ acadSmsWallet: 'off' });
    expect(await svc.planCharge({} as any, ctx, send, NOW)).toBeNull();
    flags();
    expect(await svc.planCharge({} as any, ctx, { ...send, texts: [] }, NOW)).toBeNull();
    expect(await code(svc.planCharge({} as any, ctx, send, NOW))).toBe('SMS_WALLET_INSUFFICIENT');
    flags({ [SMS_PRICE_KEY]: '' });
    expect(await code(svc.planCharge({} as any, ctx, send, NOW))).toBe('SMS_PRICE_NOT_SET');
    flags({ [SMS_PRICE_KEY]: '1.5' });
    expect(await code(svc.planCharge({} as any, ctx, send, NOW))).toBe('SMS_PRICE_NOT_SET');
  });

  it('a tenant price wins over the global one', async () => {
    flags({ [`${SMS_PRICE_KEY}@tenant:t`]: '90' });
    expect(await new SmsWalletService(ddbWith()).pricePaisaPerSegment('t')).toBe(90);
    expect(await new SmsWalletService(ddbWith()).pricePaisaPerSegment('other')).toBe(120);
  });

  it('plans the charge items for a covered send', async () => {
    flags();
    const svc = new SmsWalletService(ddbWith(10_000));
    jest.spyOn(svc, 'deliveryAvailable').mockReturnValue(true);
    const plan = (await svc.planCharge({} as any, ctx, { ...send, texts: ['a', 'b'.repeat(161)] }, NOW))!;
    expect(plan).toMatchObject({ messages: 2, segments: 3, pricePaisaPerSegment: 120, amountPaisa: 360 });
    expect(plan.items).toHaveLength(2);
  });

  it('reads the balance (0 with no wallet) and the ledger', async () => {
    expect(await new SmsWalletService(ddbWith()).balance({} as any, ctx)).toEqual({ balancePaisa: 0 });
    expect(await new SmsWalletService(ddbWith(250)).balance({} as any, ctx)).toEqual({ balancePaisa: 250, updatedAt: 'x' });
    expect(await new SmsWalletService(ddbWith()).entries({} as any, ctx)).toEqual([{ kind: 'TOP_UP', amountPaisa: 500, at: 'a', reference: 'r' }]);
  });
});

describe('absence send with the wallet', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });
  const DATE = '2026-11-20';
  const sid = (n: number) => `33333333-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const guardian = { guardianId: 'g-1', relationship: 'mother', firstName: 'A', lastName: 'B', phone: '+977 980-1234567', isPrimary: true, hasPortalAccess: false, canPickup: true };
  const TEMPLATE = { schoolId: SCHOOL, language: 'ne-NP', body: '{studentFirstName} आज {date} मा अनुपस्थित थिए।', version: 2 };

  async function setup(balancePaisa: number, commitError?: unknown) {
    flags();
    const students = [1, 2].map((n) => ({ studentId: sid(n), firstName: `Ram${n}`, guardians: [guardian] }));
    const ddb: any = {
      getSystemClient: () => ({}),
      query: async () => ({ items: [] }),
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'table',
      batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => {
        const k = keys[0]?.entityKey ?? '';
        if (k.startsWith('STUDENT#')) return students;
        if (k.startsWith('SCH_ATTEND#')) return students.map((s) => ({ studentId: s.studentId, schoolId: SCHOOL, date: DATE, status: 'absent' }));
        if (k.startsWith('MESSAGE_CONSENT#')) return consents;
        return [];
      }),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
        if (key.startsWith('ABSENCE_TEMPLATE#')) return TEMPLATE;
        if (key === SMS_WALLET_KEY) return { balancePaisa };
        if (key.startsWith('STUDENT#')) return students.find((s) => key === `STUDENT#${s.studentId}`) ?? null;
        return null;
      }),
    };
    const dataScope: any = { resolveScope: jest.fn().mockResolvedValue({}), checkStudentInScope: jest.fn().mockResolvedValue(true) };
    const audit: any = { commit: jest.fn(async () => 'committed') };
    const wallet = new SmsWalletService(ddb);
    jest.spyOn(wallet, 'deliveryAvailable').mockReturnValue(true);
    // A granted consent for the guardian's number, written through the real consent path.
    const svc = new AbsenceTextsService(ddb, dataScope, audit, wallet);
    await svc.recordConsent({ schoolId: SCHOOL, studentId: sid(1), guardianId: 'g-1', channel: 'sms', status: 'granted', evidence: { method: 'signed_form' } }, ctx);
    const consentRow = audit.commit.mock.calls[0]?.[2][0].Put.Item;
    const consents = consentRow ? [consentRow, { ...consentRow, studentId: sid(2) }] : [];
    audit.commit.mockClear();
    if (commitError) audit.commit.mockImplementation(async () => { throw commitError; });
    return { svc, audit };
  }

  it('charges every rendered text in the send transaction, right after the send row, and audits the charge', async () => {
    const { svc, audit } = await setup(10_000);
    const res = await svc.send({ schoolId: SCHOOL, date: DATE, studentIds: [sid(1), sid(2)] }, ctx, NOW);
    expect(res.counts).toEqual({ delivered: 0, suppressed: 0, notSent: 2 });
    const [, , items, events] = audit.commit.mock.calls[0];
    expect(items.map((i: any) => Object.keys(i)[0])).toEqual(['Put', 'Update', 'Put']);
    expect(items[0].Put.Item.entityType).toBe('MESSAGE_SEND');
    // Each rendered Nepali text is one UCS-2 part: 2 texts x 1 part x 120 paisa.
    expect(items[1].Update.ExpressionAttributeValues).toMatchObject({ ':amount': 240, ':debit': -240 });
    expect(items[2].Put.Item).toMatchObject({ kind: 'SEND_CHARGE', amountPaisa: -240, messages: 2, segments: 2 });
    expect(events[0].after.smsCharge).toEqual({ messages: 2, segments: 2, amountPaisa: 240 });
  });

  it('refuses the whole send when the balance does not cover it, before writing anything', async () => {
    const { svc, audit } = await setup(100);
    expect(await code(svc.send({ schoolId: SCHOOL, date: DATE, studentIds: [sid(1), sid(2)] }, ctx, NOW))).toBe('SMS_WALLET_INSUFFICIENT');
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('a concurrent send that spent the balance first makes the commit fail on the wallet: refused, nothing sent', async () => {
    const spent = Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }] });
    const { svc } = await setup(10_000, spent);
    expect(await code(svc.send({ schoolId: SCHOOL, date: DATE, studentIds: [sid(1), sid(2)] }, ctx, NOW))).toBe('SMS_WALLET_INSUFFICIENT');
  });
});
