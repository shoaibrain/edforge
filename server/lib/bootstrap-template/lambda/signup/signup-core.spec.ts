import { applyProvisionRefusal, applyProvisionResult, approveSignup, createSignup, reemitStuck, SignupDeps, SignupError, verifyEmail } from './signup-core';

const NOW = new Date('2026-12-17T08:00:00.000Z');
const input = { schoolName: 'Saraswati School', email: 'Head@School.edu.np ', country: 'NPL', archetype: 'PABSON' as const, emisSchoolCode: '12345', captchaToken: 't', ip: '203.0.113.9' };

function setup(responses: Record<string, (cmd: any) => any> = {}) {
  const sent: any[] = [];
  const verifications: any[] = [];
  const emitted: any[] = [];
  const deps: SignupDeps = {
    ddb: { send: async (cmd: any) => { sent.push(cmd); const f = responses[cmd.constructor.name]; return f ? f(cmd) : {}; } },
    table: 'edforge-platform-basic', now: () => NOW, newId: () => 'sid-1', newToken: () => 'tok-1',
    verifyCaptcha: async (t) => t === 't', isDisposableDomain: (d) => d === 'mailinator.com',
    sendVerification: async (...a) => { verifications.push(a); }, emitApproved: async (d) => { emitted.push(d); },
  };
  const transactions = () => sent.filter((c) => c.constructor.name === 'TransactWriteCommand').flatMap((c) => c.input.TransactItems);
  return { deps, sent, verifications, emitted, transactions };
}
const canceled = (codes: Array<string | undefined>) =>
  Object.assign(new Error('c'), { name: 'TransactionCanceledException', CancellationReasons: codes.map((Code) => ({ Code })) });
const pendingReq = (over: object = {}) => ({ pk: 'SIGNUP#sid-1', sk: 'REQUEST', status: 'pending_verify', archetype: 'PABSON', emisSchoolCode: '12345', schoolName: 'Saraswati School', contactEmail: 'head@school.edu.np', country: 'NPL', ...over });
const verifyResponses = (req: object, expiresAt = '2026-12-18T08:00:00.000Z') => {
  let n = 0;
  return { GetCommand: () => (n++ === 0 ? { Item: req } : { Item: { sk: 'VERIFY#x', expiresAt } }) };
};

describe('createSignup: before the e-mail is verified', () => {
  it('writes only request, e-mail lock, verify token and rate rows, and provisions nothing', async () => {
    const s = setup();
    await expect(createSignup(input, s.deps)).resolves.toEqual({ accepted: true });
    const keys = [...s.sent.filter((c) => c.constructor.name === 'UpdateCommand').map((c) => c.input.Key.pk), ...s.transactions().map((i: any) => i.Put.Item.pk)];
    expect(keys.every((k: string) => /^(RATE#|LOCK#email#|SIGNUP#)/.test(k))).toBe(true);
    expect(keys.some((k: string) => /LOCK#emis|PLATFORM#|^[0-9a-f-]{36}$/.test(k))).toBe(false);
    expect(s.emitted).toEqual([]);
    expect(s.verifications).toEqual([['head@school.edu.np', 'sid-1', 'tok-1']]);
    const req = s.transactions().find((i: any) => i.Put.Item.sk === 'REQUEST').Put.Item;
    expect(req.status).toBe('pending_verify');
    expect(req.tenantId).toBeUndefined();
  });

  it('refuses bad input, a failed CAPTCHA and disposable addresses without writing anything', async () => {
    for (const bad of [{ captchaToken: 'x' }, { email: 'a@mailinator.com' }, { email: 'nope' }, { emisSchoolCode: undefined }, { country: 'Nepal' }, { archetype: 'CBSE_IN' }]) {
      const s = setup();
      await expect(createSignup({ ...input, ...bad } as any, s.deps)).rejects.toBeInstanceOf(SignupError);
      expect(s.sent).toEqual([]);
    }
  });

  it('refuses over the per-IP or per-e-mail limit', async () => {
    const lost = Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
    const s = setup({ UpdateCommand: () => { throw lost; } });
    await expect(createSignup(input, s.deps)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(s.transactions()).toEqual([]);
  });

  it('answers a repeated e-mail the same way and sends nothing', async () => {
    const s = setup({ TransactWriteCommand: () => { throw canceled(['ConditionalCheckFailed', undefined, undefined]); } });
    await expect(createSignup(input, s.deps)).resolves.toEqual({ accepted: true });
    expect(s.verifications).toEqual([]);
  });
});

describe('verifyEmail', () => {
  it('PABSON: takes the IEMIS lock and a trial slot, then emits SignupApproved', async () => {
    const s = setup(verifyResponses(pendingReq()));
    await expect(verifyEmail('sid-1', 'tok-1', s.deps)).resolves.toEqual({ status: 'approved' });
    const items = s.transactions();
    expect(items.find((i: any) => i.Put)?.Put.Item.pk).toBe('LOCK#emis#12345');
    expect(items.some((i: any) => i.Update?.Key.pk === 'PLATFORM#CAPS')).toBe(true);
    expect(items.find((i: any) => i.Update?.Key.sk === 'REQUEST').Update.UpdateExpression).toContain('approvedAt = :at');
    expect(s.emitted).toEqual([{ signupId: 'sid-1', tenantName: 'Saraswati School', email: 'head@school.edu.np', country: 'NPL', archetype: 'PABSON' }]);
  });

  it('GENERIC: waits for the owner, takes no lock and emits nothing', async () => {
    const s = setup(verifyResponses(pendingReq({ archetype: 'GENERIC', emisSchoolCode: undefined })));
    await expect(verifyEmail('sid-1', 'tok-1', s.deps)).resolves.toEqual({ status: 'pending_approval' });
    expect(s.transactions().some((i: any) => i.Put)).toBe(false);
    expect(s.transactions().find((i: any) => i.Update?.Key.sk === 'REQUEST').Update.UpdateExpression).not.toContain('approvedAt');
    expect(s.emitted).toEqual([]);
  });

  it('refuses an unknown or expired link, and tells a second verify the current status', async () => {
    await expect(verifyEmail('sid-1', 'tok-1', setup({ GetCommand: () => ({}) }).deps)).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    let n = 0;
    await expect(verifyEmail('sid-1', 'tok-1', setup({ GetCommand: () => (n++ === 0 ? { Item: pendingReq() } : {}) }).deps)).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    await expect(verifyEmail('sid-1', 'tok-1', setup(verifyResponses(pendingReq(), '2026-12-16T00:00:00.000Z')).deps)).rejects.toMatchObject({ code: 'EXPIRED' });
    const again = setup({ GetCommand: () => ({ Item: pendingReq({ status: 'approved' }) }) });
    await expect(verifyEmail('sid-1', 'tok-1', again.deps)).resolves.toEqual({ status: 'approved' });
    expect(again.transactions()).toEqual([]);
  });

  it('maps a taken IEMIS code and a full trial cap to their own errors, emitting nothing', async () => {
    const taken = setup({ ...verifyResponses(pendingReq()), TransactWriteCommand: () => { throw canceled([undefined, undefined, 'ConditionalCheckFailed', undefined]); } });
    await expect(verifyEmail('sid-1', 'tok-1', taken.deps)).rejects.toMatchObject({ code: 'SCHOOL_TAKEN' });
    const full = setup({ ...verifyResponses(pendingReq()), TransactWriteCommand: () => { throw canceled([undefined, undefined, undefined, 'ConditionalCheckFailed']); } });
    await expect(verifyEmail('sid-1', 'tok-1', full.deps)).rejects.toMatchObject({ code: 'AT_CAPACITY' });
    expect(taken.emitted.concat(full.emitted)).toEqual([]);
  });
});

describe('approveSignup, reemitStuck, applyProvisionResult', () => {
  it('approves only a verified, waiting sign-up and then emits', async () => {
    const s = setup({ UpdateCommand: () => ({ Attributes: pendingReq({ archetype: 'GENERIC', status: 'approved' }) }) });
    await approveSignup('sid-1', s.deps);
    expect(s.sent[0].input.ConditionExpression).toBe('#s = :pa AND attribute_exists(verifiedAt)');
    expect(s.emitted).toHaveLength(1);
    const lost = Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
    await expect(approveSignup('sid-1', setup({ UpdateCommand: () => { throw lost; } }).deps)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('re-emits sign-ups stuck in approved', async () => {
    const s = setup({ QueryCommand: () => ({ Items: [pendingReq({ pk: 'SIGNUP#sid-9', status: 'approved' })] }) });
    await expect(reemitStuck(s.deps)).resolves.toBe(1);
    expect(s.emitted[0].signupId).toBe('sid-9');
  });

  it('a successful provision writes the trial PLAN row under the tenant id; a failure writes none', async () => {
    const ok = setup();
    await applyProvisionResult({ signupId: 'sid-1', tenantId: 'tenant-uuid-0001', success: true }, ok.deps);
    const plan = ok.transactions().find((i: any) => i.Put).Put;
    expect(plan.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(plan.Item).toMatchObject({ pk: 'tenant-uuid-0001', sk: 'PLAN', lifecycleState: 'trial', trialEndsOn: '2027-02-15' });
    const bad = setup();
    await applyProvisionResult({ signupId: 'sid-1', success: false }, bad.deps);
    expect(bad.transactions().some((i: any) => i.Put)).toBe(false);
    expect(bad.transactions()[0].Update.ExpressionAttributeValues[':next']).toBe('failed');
    const replay = setup({ TransactWriteCommand: () => { throw canceled(['ConditionalCheckFailed', undefined]); } });
    await expect(applyProvisionResult({ signupId: 'sid-1', tenantId: 'tenant-uuid-0001', success: true }, replay.deps)).resolves.toBeUndefined();
  });

  it('a provisioner refusal fails the sign-up with its reason, only from approved, and keeps the lock', async () => {
    const s = setup();
    await applyProvisionRefusal({ signupId: 'sid-1', reason: 'not verified' }, s.deps);
    const input = s.sent[0].input;
    expect(input.ConditionExpression).toBe('#s = :ap');
    expect(input.ExpressionAttributeValues).toMatchObject({ ':failed': 'failed', ':r': 'not verified' });
    expect(s.transactions()).toEqual([]);
    const lost = Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
    await expect(applyProvisionRefusal({ signupId: 'sid-1', reason: 'x' }, setup({ UpdateCommand: () => { throw lost; } }).deps)).resolves.toBeUndefined();
  });
});
