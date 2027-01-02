import { createHash } from 'crypto';
import { resendVerification, applyProvisionRefusal, applyProvisionResult, approveSignup, createSignup, ipPrefix, listPendingApproval, rejectSignup, reemitStuck, SignupDeps, SignupError, verifyEmail } from './signup-core';

const NOW = new Date('2026-12-17T08:00:00.000Z');
const input = { schoolName: 'Saraswati School', email: 'Head@School.edu.np ', country: 'NPL', archetype: 'PABSON' as const, emisSchoolCode: '12345', captchaToken: 't', ip: '203.0.113.9', acceptTerms: true, termsVersion: '2026-12-v1' };

function setup(responses: Record<string, (cmd: any) => any> = {}) {
  const sent: any[] = [];
  const verifications: any[] = [];
  const emitted: any[] = [];
  const logs: string[] = [];
  const deps: SignupDeps = {
    ddb: { send: async (cmd: any) => { sent.push(cmd); const f = responses[cmd.constructor.name]; return f ? f(cmd) : {}; } },
    table: 'edforge-platform-basic', now: () => NOW, newId: () => 'sid-1', newToken: () => 'tok-1',
    verifyCaptcha: async (t) => t === 't', isDisposableDomain: (d) => d === 'mailinator.com',
    sendVerification: async (...a) => { verifications.push(a); }, emitApproved: async (d) => { emitted.push(d); }, log: (m) => { logs.push(m); },
  };
  const transactions = () => sent.filter((c) => c.constructor.name === 'TransactWriteCommand').flatMap((c) => c.input.TransactItems);
  return { deps, sent, verifications, emitted, logs, transactions };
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
    await expect(createSignup(input, s.deps)).resolves.toEqual({ accepted: true, changeKey: 'sid-1.tok-1' });
    const keys = [...s.sent.filter((c) => c.constructor.name === 'UpdateCommand').map((c) => c.input.Key.pk), ...s.transactions().map((i: any) => i.Put.Item.pk)];
    expect(keys.every((k: string) => /^(RATE#|LOCK#email#|SIGNUP#)/.test(k))).toBe(true);
    expect(keys.some((k: string) => /LOCK#emis|PLATFORM#|^[0-9a-f-]{36}$/.test(k))).toBe(false);
    expect(s.emitted).toEqual([]);
    expect(s.verifications).toEqual([['head@school.edu.np', 'sid-1', 'tok-1', 'Saraswati School']]);
    const req = s.transactions().find((i: any) => i.Put.Item.sk === 'REQUEST').Put.Item;
    expect(req.status).toBe('pending_verify');
    expect(req.tenantId).toBeUndefined();
    expect(req.emisSchoolCode).toBe('12345');
  });

  it('stores one canonical IEMIS code, and leaves the key out for a GENERIC school', async () => {
    const a = setup();
    await createSignup({ ...input, emisSchoolCode: ' ab-123 ' }, a.deps);
    expect(a.transactions().find((i: any) => i.Put.Item.sk === 'REQUEST').Put.Item.emisSchoolCode).toBe('AB-123');
    const g = setup();
    await createSignup({ ...input, archetype: 'GENERIC', emisSchoolCode: undefined }, g.deps);
    expect('emisSchoolCode' in g.transactions().find((i: any) => i.Put.Item.sk === 'REQUEST').Put.Item).toBe(false);
  });

  it('refuses bad input, a failed CAPTCHA and disposable addresses without writing anything', async () => {
    for (const bad of [{ captchaToken: 'x' }, { email: 'a@mailinator.com' }, { email: 'nope' }, { emisSchoolCode: undefined }, { country: 'Nepal' }, { archetype: 'CBSE_IN' }, { acceptTerms: false }, { acceptTerms: undefined }, { termsVersion: '2020-01-v0' }, { termsVersion: undefined }]) {
      const s = setup();
      await expect(createSignup({ ...input, ...bad } as any, s.deps)).rejects.toBeInstanceOf(SignupError);
      expect(s.sent).toEqual([]);
    }
  });

  it('records the accepted terms version at server time with only the IP network, never the address', async () => {
    const s = setup();
    await createSignup({ ...input, termsAcceptedAt: '1999-01-01T00:00:00.000Z' } as any, s.deps);
    const req = s.transactions().find((i: any) => i.Put.Item.sk === 'REQUEST').Put.Item;
    expect(req).toMatchObject({ termsVersion: '2026-12-v1', termsAcceptedAt: NOW.toISOString(), termsIpPrefix: '203.0.113.0/24' });
    expect(JSON.stringify(req)).not.toContain('203.0.113.9');
  });

  it('cuts IPv4 to /24 and IPv6 to /48', () => {
    expect(ipPrefix('198.51.100.77')).toBe('198.51.100.0/24');
    expect(ipPrefix('2001:DB8:abcd:12:1:2:3:4')).toBe('2001:db8:abcd::/48');
    expect(ipPrefix('2001:db8::1')).toBe('2001:db8:0::/48');
    expect(ipPrefix('unknown')).toBe('unknown');
  });

  it('needs only a school name and e-mail: GENERIC, with no country stored', async () => {
    const s = setup();
    const { country: _c, archetype: _a, emisSchoolCode: _e, ...minimal } = input;
    await createSignup(minimal, s.deps);
    const req = s.transactions().find((i: any) => i.Put.Item.sk === 'REQUEST').Put.Item;
    expect(req.archetype).toBe('GENERIC');
    expect('country' in req).toBe(false);
    expect('emisSchoolCode' in req).toBe(false);
  });

  it('says when every trial slot is in use, and still saves the request', async () => {
    const s = setup({ GetCommand: () => ({ Item: { trialCap: 2, trials: 2 } }) });
    await expect(createSignup(input, s.deps)).resolves.toEqual({ accepted: true, changeKey: 'sid-1.tok-1', trialsFull: true });
    expect(s.verifications).toHaveLength(1);
  });

  it('refuses over the per-IP or per-e-mail limit', async () => {
    const lost = Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
    const s = setup({ UpdateCommand: () => { throw lost; } });
    await expect(createSignup(input, s.deps)).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: 3600 });
    expect(s.transactions()).toEqual([]);
  });

  it('holds the e-mail lock only for the verify window and takes over an expired one', async () => {
    const s = setup();
    await createSignup(input, s.deps);
    const lock = s.transactions().find((i: any) => i.Put.Item.pk.startsWith('LOCK#email#')).Put;
    const now = Math.floor(NOW.getTime() / 1000);
    expect(lock.Item.holdUntil).toBe(now + 24 * 3600);
    expect(lock.Item.ttl).toBe(now + 7 * 24 * 3600);
    expect(lock.ConditionExpression).toBe('attribute_not_exists(pk) OR #ttl < :now OR holdUntil < :now');
    expect(lock.ExpressionAttributeValues).toEqual({ ':now': now });
  });

  it('answers a repeated e-mail the same way and sends nothing', async () => {
    const s = setup({ TransactWriteCommand: () => { throw canceled(['ConditionalCheckFailed', undefined, undefined]); } });
    await expect(createSignup(input, s.deps)).resolves.toEqual({ accepted: true, changeKey: 'sid-1.tok-1' });
    expect(s.verifications).toEqual([]);
  });
});

describe('verifyEmail', () => {
  it('PABSON: takes the IEMIS lock and a trial slot, then emits SignupApproved', async () => {
    const s = setup(verifyResponses(pendingReq()));
    await expect(verifyEmail('sid-1', 'tok-1', s.deps)).resolves.toEqual({ status: 'approved', schoolName: 'Saraswati School' });
    const items = s.transactions();
    expect(items.find((i: any) => i.Put)?.Put.Item.pk).toBe('LOCK#emis#12345');
    expect(items.some((i: any) => i.Update?.Key.pk === 'PLATFORM#CAPS')).toBe(true);
    const reqUpdate = items.find((i: any) => i.Update?.Key.sk === 'REQUEST').Update;
    expect(reqUpdate.UpdateExpression).toContain('approvedAt = :at');
    expect(reqUpdate.UpdateExpression).toContain('gsi1sk = :sk');
    expect(reqUpdate.ExpressionAttributeValues[':sk']).toBe('2026-12-17T08:00:00.000Z#sid-1');
    expect(reqUpdate.UpdateExpression).toContain('REMOVE #ttl');
    expect(items.some((i: any) => i.Update?.Key.pk.startsWith('LOCK#email#') && i.Update.UpdateExpression === 'REMOVE #ttl, holdUntil' && i.Update.ConditionExpression === 'signupId = :id' && i.Update.ExpressionAttributeValues[':id'] === 'sid-1')).toBe(true);
    expect(s.emitted).toEqual([{ signupId: 'sid-1', tenantName: 'Saraswati School', email: 'head@school.edu.np', country: 'NPL', archetype: 'PABSON' }]);
  });

  it('GENERIC: waits for the owner, takes no lock and emits nothing', async () => {
    const s = setup(verifyResponses(pendingReq({ archetype: 'GENERIC', emisSchoolCode: undefined })));
    await expect(verifyEmail('sid-1', 'tok-1', s.deps)).resolves.toEqual({ status: 'pending_approval', schoolName: 'Saraswati School' });
    expect(s.transactions().some((i: any) => i.Put)).toBe(false);
    expect(s.transactions().find((i: any) => i.Update?.Key.sk === 'REQUEST').Update.UpdateExpression).not.toContain('approvedAt');
    expect(s.transactions().some((i: any) => i.Update?.Key.pk === 'PLATFORM#CAPS')).toBe(false);
    expect(s.emitted).toEqual([]);
  });

  it('refuses an unknown or expired link, and tells a second verify the current status', async () => {
    await expect(verifyEmail('sid-1', 'tok-1', setup({ GetCommand: () => ({}) }).deps)).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    let n = 0;
    await expect(verifyEmail('sid-1', 'tok-1', setup({ GetCommand: () => (n++ === 0 ? { Item: pendingReq() } : {}) }).deps)).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    await expect(verifyEmail('sid-1', 'tok-1', setup(verifyResponses(pendingReq(), '2026-12-16T00:00:00.000Z')).deps)).rejects.toMatchObject({ code: 'EXPIRED' });
    const again = setup({ GetCommand: () => ({ Item: pendingReq({ status: 'approved' }) }) });
    await expect(verifyEmail('sid-1', 'tok-1', again.deps)).resolves.toEqual({ status: 'approved', schoolName: 'Saraswati School' });
    expect(again.transactions()).toEqual([]);
  });

  it('checks the token before it reveals anything about the request', async () => {
    let n = 0;
    const wrongToken = setup({ GetCommand: () => (n++ === 0 ? { Item: pendingReq({ status: 'approved' }) } : {}) });
    await expect(verifyEmail('sid-1', 'guess', wrongToken.deps)).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    const rightToken = setup({ GetCommand: (c: any) => (c.input.Key.sk === 'REQUEST' ? { Item: pendingReq({ status: 'approved' }) } : { Item: { sk: 'VERIFY#x', expiresAt: '2026-12-16T00:00:00.000Z' } }) });
    await expect(verifyEmail('sid-1', 'tok-1', rightToken.deps)).resolves.toEqual({ status: 'approved', schoolName: 'Saraswati School' });
  });

  it('maps a taken IEMIS code to its own error, emitting nothing', async () => {
    const taken = setup({ ...verifyResponses(pendingReq()), TransactWriteCommand: () => { throw canceled([undefined, 'ConditionalCheckFailed', undefined, undefined]); } });
    await expect(verifyEmail('sid-1', 'tok-1', taken.deps)).rejects.toMatchObject({ code: 'SCHOOL_TAKEN' });
    expect(taken.emitted).toEqual([]);
  });

  it('a concurrent verify returns the row\'s real status, not a guess', async () => {
    let n = 0;
    const s = setup({
      GetCommand: () => (n++ === 0 ? { Item: pendingReq() } : n === 2 ? { Item: { sk: 'VERIFY#x', expiresAt: '2026-12-18T08:00:00.000Z' } } : { Item: pendingReq({ status: 'approved' }) }),
      TransactWriteCommand: () => { throw canceled(['ConditionalCheckFailed']); },
    });
    await expect(verifyEmail('sid-1', 'tok-1', s.deps)).resolves.toEqual({ status: 'approved', schoolName: 'Saraswati School' });
  });
});

describe('approveSignup, reemitStuck, applyProvisionResult', () => {
  it('approves a verified GENERIC school, takes its trial slot then, and emits', async () => {
    const waiting = pendingReq({ archetype: 'GENERIC', status: 'pending_approval', verifiedAt: '2026-12-16T00:00:00.000Z' });
    const s = setup({ GetCommand: () => ({ Item: waiting }) });
    await approveSignup('sid-1', s.deps, 'owner');
    const items = s.transactions();
    expect(items[0].Update.ExpressionAttributeValues[':sk']).toBe('2026-12-17T08:00:00.000Z#sid-1');
    expect(items.some((i: any) => i.Update?.Key.pk === 'PLATFORM#CAPS')).toBe(true);
    expect(s.emitted).toHaveLength(1);
    const audit = items.find((i: any) => i.Update?.Key.sk?.startsWith('AUDIT#')).Update;
    expect(audit.Key).toEqual({ pk: 'SIGNUP#sid-1', sk: 'AUDIT#2026-12-17T08:00:00.000Z#approve' });
    expect(audit.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(audit.ExpressionAttributeValues).toMatchObject({ ':a': 'owner', ':act': 'approve' });
  });

  it('takes the IEMIS lock on approval only when it is free or already its own', async () => {
    const waiting = pendingReq({ status: 'pending_approval', verifiedAt: '2026-12-16T00:00:00.000Z' });
    const s = setup({ GetCommand: () => ({ Item: waiting }) });
    await approveSignup('sid-1', s.deps, 'owner');
    const lock = s.transactions()[3].Update;
    expect(lock.Key).toEqual({ pk: 'LOCK#emis#12345', sk: 'LOCK' });
    expect(lock.ConditionExpression).toBe('attribute_not_exists(pk) OR signupId = :id');
    expect(lock.ExpressionAttributeValues).toEqual({ ':id': 'sid-1' });
  });

  it('needs an actor that is not an e-mail address before it approves', async () => {
    const waiting = pendingReq({ archetype: 'GENERIC', status: 'pending_approval', verifiedAt: 'x' });
    for (const actor of [undefined, '', 'head@school.edu.np']) {
      const s = setup({ GetCommand: () => ({ Item: waiting }) });
      await expect(approveSignup('sid-1', s.deps, actor)).rejects.toMatchObject({ code: 'INVALID' });
      expect(s.sent).toEqual([]);
    }
  });

  it('refuses to approve a sign-up that is not verified and waiting, or when no trial slot is free', async () => {
    await expect(approveSignup('sid-1', setup({ GetCommand: () => ({ Item: pendingReq() }) }).deps, 'owner')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(approveSignup('sid-1', setup({ GetCommand: () => ({}) }).deps, 'owner')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const waiting = pendingReq({ archetype: 'GENERIC', status: 'pending_approval', verifiedAt: 'x' });
    const full = setup({ GetCommand: () => ({ Item: waiting }), TransactWriteCommand: () => { throw canceled([undefined, 'ConditionalCheckFailed']); } });
    await expect(approveSignup('sid-1', full.deps, 'owner')).rejects.toMatchObject({ code: 'AT_CAPACITY' });
    expect(full.emitted).toEqual([]);
  });

  it('re-emits sign-ups stuck in approved', async () => {
    const s = setup({ QueryCommand: () => ({ Items: [pendingReq({ pk: 'SIGNUP#sid-9', status: 'approved' })] }) });
    await expect(reemitStuck(s.deps)).resolves.toBe(1);
    expect(s.emitted[0].signupId).toBe('sid-9');
  });

  const approvedRow = () => ({ GetCommand: () => ({ Item: pendingReq({ status: 'approved' }) }) });

  it('a successful provision writes the trial PLAN row under the tenant id and drops the contact e-mail', async () => {
    const ok = setup(approvedRow());
    await applyProvisionResult({ signupId: 'sid-1', tenantId: '11111111-2222-4333-8444-555555555555', success: true }, ok.deps);
    const items = ok.transactions();
    const plan = items.find((i: any) => i.Put).Put;
    expect(plan.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(plan.Item).toMatchObject({
      pk: '11111111-2222-4333-8444-555555555555', sk: 'PLAN', planCode: 'FREE_TRIAL', lifecycleState: 'trial', trialStartsOn: '2026-12-17', trialEndsOn: '2027-02-15',
      gsi1pk: 'LIFECYCLE#trial', gsi1sk: '2027-02-15#11111111-2222-4333-8444-555555555555', version: 1,
    });
    expect(plan.Item.activeStudentCap).toBeUndefined();
    expect(items[0].Update.UpdateExpression).toContain('REMOVE contactEmail');
    expect(items[1].Update.Key.pk).toMatch(/^LOCK#email#/);
    expect(items[1].Update).toMatchObject({ ConditionExpression: 'signupId = :id', ExpressionAttributeValues: { ':id': 'sid-1' } });
  });

  it('a successful provision keeps the terms consent under the tenant id, without the e-mail or the full IP', async () => {
    const ok = setup({ GetCommand: () => ({ Item: pendingReq({ status: 'approved', termsVersion: '2026-12-v1', termsAcceptedAt: '2026-12-16T10:00:00.000Z', termsIpPrefix: '203.0.113.0/24' }) }) });
    await applyProvisionResult({ signupId: 'sid-1', tenantId: '11111111-2222-4333-8444-555555555555', success: true }, ok.deps);
    const put = ok.transactions().find((i: any) => i.Put?.Item.sk?.startsWith('CONSENT#')).Put;
    expect(put.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(put.Item).toEqual({
      pk: '11111111-2222-4333-8444-555555555555', sk: 'CONSENT#terms#2026-12-v1', termsVersion: '2026-12-v1',
      acceptedAt: '2026-12-16T10:00:00.000Z', ipPrefix: '203.0.113.0/24', signupId: 'sid-1', source: 'signup',
    });
    const failed = setup({ GetCommand: () => ({ Item: pendingReq({ status: 'approved', termsVersion: '2026-12-v1' }) }) });
    await applyProvisionResult({ signupId: 'sid-1', success: false }, failed.deps);
    expect(failed.transactions().some((i: any) => i.Put?.Item.sk?.startsWith('CONSENT#'))).toBe(false);
  });

  it('rejects a tenant id that is not UUID-shaped before writing anything', async () => {
    const bad = setup(approvedRow());
    await expect(applyProvisionResult({ signupId: 'sid-1', tenantId: 'not-a-uuid', success: true }, bad.deps)).rejects.toMatchObject({ code: 'INVALID' });
    expect(bad.transactions()).toEqual([]);
  });

  it('a failure writes no PLAN, keeps the contact e-mail and the school lock, and starts the 30-day clock', async () => {
    const bad = setup(approvedRow());
    await applyProvisionResult({ signupId: 'sid-1', success: false }, bad.deps);
    const items = bad.transactions();
    expect(items.some((i: any) => i.Put)).toBe(false);
    expect(items.some((i: any) => i.Update?.Key.pk.startsWith('LOCK#emis#'))).toBe(false);
    expect(items[0].Update.ExpressionAttributeValues[':next']).toBe('failed');
    expect(items[0].Update.UpdateExpression).not.toContain('REMOVE');
    expect(items[0].Update.ExpressionAttributeValues[':ttl']).toBe(Math.floor(NOW.getTime() / 1000) + 30 * 86400);
  });

  it('logs and ignores an answer for a row that is not approved, or a cancelled update', async () => {
    const late = setup({ GetCommand: () => ({ Item: pendingReq({ status: 'failed' }) }) });
    await applyProvisionResult({ signupId: 'sid-1', tenantId: '11111111-2222-4333-8444-555555555555', success: true }, late.deps);
    expect(late.transactions()).toEqual([]);
    expect(late.logs[0]).toMatch(/was failed, ignored/);
    const replay = setup({ ...approvedRow(), TransactWriteCommand: () => { throw canceled(['ConditionalCheckFailed', undefined]); } });
    await expect(applyProvisionResult({ signupId: 'sid-1', tenantId: '11111111-2222-4333-8444-555555555555', success: true }, replay.deps)).resolves.toBeUndefined();
    expect(replay.logs[0]).toMatch(/cancelled/);
  });

  it('a provisioner refusal fails the sign-up with its reason, only from approved, and keeps the school lock', async () => {
    const s = setup(approvedRow());
    await applyProvisionRefusal({ signupId: 'sid-1', reason: 'not approved' }, s.deps);
    const update = s.transactions()[0].Update;
    expect(update.ConditionExpression).toBe('#s = :ap');
    expect(update.ExpressionAttributeValues).toMatchObject({ ':next': 'failed', ':r': 'not approved' });
    expect(s.transactions().some((i: any) => i.Update?.Key.pk.startsWith('LOCK#emis#'))).toBe(false);
    const gone = setup({ GetCommand: () => ({}) });
    await applyProvisionRefusal({ signupId: 'sid-1', reason: 'x' }, gone.deps);
    expect(gone.transactions()).toEqual([]);
  });
});

describe('owner review: listPendingApproval and rejectSignup', () => {
  const waiting = () => pendingReq({ archetype: 'GENERIC', emisSchoolCode: undefined, status: 'pending_approval', verifiedAt: '2026-12-16T00:00:00.000Z' });

  it('lists verified sign-ups waiting for approval from GSI1', async () => {
    const s = setup({ QueryCommand: () => ({ Items: [waiting()] }) });
    await expect(listPendingApproval(s.deps)).resolves.toEqual([{
      signupId: 'sid-1', schoolName: 'Saraswati School', contactEmail: 'head@school.edu.np', country: 'NPL', archetype: 'GENERIC', createdAt: undefined, verifiedAt: '2026-12-16T00:00:00.000Z',
    }]);
    expect(s.sent[0].input).toMatchObject({ IndexName: 'GSI1', ExpressionAttributeValues: { ':g': 'SIGNUP#pending_approval' } });
  });

  it('rejects: marks the request rejected, drops the e-mail, starts the 30-day clock on it and its own lock, and audits', async () => {
    const s = setup({ GetCommand: () => ({ Item: waiting() }) });
    await rejectSignup('sid-1', s.deps, 'owner', '  not a school  ');
    const [req, lock, audit] = s.transactions();
    expect(req.Update.ConditionExpression).toBe('#s = :pa');
    expect(req.Update.UpdateExpression).toContain('REMOVE contactEmail');
    expect(req.Update.ExpressionAttributeValues).toMatchObject({ ':rj': 'rejected', ':r': 'not a school' });
    expect(lock.Update.Key.pk).toMatch(/^LOCK#email#/);
    expect(lock.Update.ConditionExpression).toBe('signupId = :id');
    expect(audit.Update.Key.sk).toBe('AUDIT#2026-12-17T08:00:00.000Z#reject');
    expect(audit.Update.ExpressionAttributeValues).toMatchObject({ ':a': 'owner', ':r': 'not a school' });
    expect(s.emitted).toEqual([]);
  });

  it('refuses without a reason, with a bad actor, or when nothing is waiting', async () => {
    await expect(rejectSignup('sid-1', setup({ GetCommand: () => ({ Item: waiting() }) }).deps, 'owner', ' ')).rejects.toMatchObject({ code: 'INVALID' });
    await expect(rejectSignup('sid-1', setup({ GetCommand: () => ({ Item: waiting() }) }).deps, 'a@b.np', 'x')).rejects.toMatchObject({ code: 'INVALID' });
    await expect(rejectSignup('sid-1', setup({ GetCommand: () => ({ Item: pendingReq({ status: 'approved' }) }) }).deps, 'owner', 'x')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const raced = setup({ GetCommand: () => ({ Item: waiting() }), TransactWriteCommand: () => { throw canceled(['ConditionalCheckFailed']); } });
    await expect(rejectSignup('sid-1', raced.deps, 'owner', 'x')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('resendVerification', () => {
  const ask = { email: 'Head@School.edu.np', captchaToken: 't', ip: '203.0.113.9' };
  const hash = (v: string) => require('crypto').createHash('sha256').update(v).digest('hex');
  const rows = (req: object | undefined) => ({
    GetCommand: (c: any) => (c.input.Key.pk.startsWith('LOCK#') ? { Item: req && { signupId: 'sid-1' } } : { Item: req }),
  });

  it('sends a new link to a waiting sign-up and records it as the only live one', async () => {
    const s = setup(rows(pendingReq()));
    s.deps.newToken = () => 'tok-2';
    await expect(resendVerification(ask, s.deps)).resolves.toEqual({ accepted: true });
    expect(s.verifications).toEqual([['head@school.edu.np', 'sid-1', 'tok-2', 'Saraswati School']]);
    const [row, request] = s.transactions() as any[];
    expect(row.Put.Item.sk).toBe(`VERIFY#${hash('tok-2')}`);
    expect(request.Update.ExpressionAttributeValues[':h']).toBe(hash('tok-2'));
  });

  it.each([['an unknown address', undefined], ['a verified sign-up', pendingReq({ status: 'approved' })]])(
    'answers the same and sends nothing for %s', async (_n, req) => {
      const s = setup(rows(req));
      await expect(resendVerification(ask, s.deps)).resolves.toEqual({ accepted: true });
      expect(s.verifications).toEqual([]);
      expect(s.transactions()).toEqual([]);
    });

  it('counts against the sign-up limits and needs the CAPTCHA', async () => {
    const lost = Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
    const s = setup({ UpdateCommand: () => { throw lost; } });
    await expect(resendVerification(ask, s.deps)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(resendVerification({ ...ask, captchaToken: 'x' }, setup().deps)).rejects.toMatchObject({ code: 'CAPTCHA' });
  });

  it('ends the earlier link', async () => {
    const s = setup(verifyResponses(pendingReq({ tokenHash: hash('tok-2') })));
    await expect(verifyEmail('sid-1', 'tok-1', s.deps)).rejects.toMatchObject({ code: 'EXPIRED' });
    expect(s.transactions()).toEqual([]);
  });
});

describe('a full trial cap', () => {
  const full = () => {
    let n = 0;
    return { TransactWriteCommand: () => { if (n++ === 0) throw canceled([undefined, undefined, undefined, 'ConditionalCheckFailed']); return {}; } };
  };

  it('puts a PABSON school on the waiting list without its IEMIS lock or a slot, emitting nothing', async () => {
    const s = setup({ ...verifyResponses(pendingReq()), ...full() });
    await expect(verifyEmail('sid-1', 'tok-1', s.deps)).resolves.toEqual({ status: 'pending_approval', schoolName: 'Saraswati School' });
    const second = s.sent.filter((c) => c.constructor.name === 'TransactWriteCommand')[1].input.TransactItems;
    expect(second.map((i: any) => i.Update.Key.pk)).toEqual(['SIGNUP#sid-1', expect.stringMatching(/^LOCK#email#/)]);
    expect(second[0].Update.ExpressionAttributeValues[':next']).toBe('pending_approval');
    expect(s.emitted).toEqual([]);
  });

  it('takes the IEMIS lock when the owner approves a waiting PABSON school', async () => {
    const s = setup({ GetCommand: () => ({ Item: pendingReq({ status: 'pending_approval', verifiedAt: 'x' }) }) });
    await approveSignup('sid-1', s.deps, 'owner');
    expect(s.transactions().some((i: any) => i.Update?.Key.pk === 'LOCK#emis#12345')).toBe(true);
    const taken = setup({ GetCommand: () => ({ Item: pendingReq({ status: 'pending_approval', verifiedAt: 'x' }) }), TransactWriteCommand: () => { throw canceled([undefined, undefined, undefined, 'ConditionalCheckFailed']); } });
    await expect(approveSignup('sid-1', taken.deps, 'owner')).rejects.toMatchObject({ code: 'SCHOOL_TAKEN' });
  });

  it('refuses the link of a sign-up whose e-mail lock a newer one holds', async () => {
    const s = setup({ ...verifyResponses(pendingReq()), TransactWriteCommand: () => { throw canceled([undefined, undefined, 'ConditionalCheckFailed']); } });
    await expect(verifyEmail('sid-1', 'tok-1', s.deps)).rejects.toMatchObject({ code: 'EXPIRED' });
  });

  it('answers the same for a known and a new address', async () => {
    const caps = { GetCommand: () => ({ Item: { trialCap: 1, trials: 1 } }) };
    const fresh = setup(caps);
    const known = setup({ ...caps, TransactWriteCommand: () => { throw canceled(['ConditionalCheckFailed']); } });
    await expect(createSignup(input, fresh.deps)).resolves.toEqual({ accepted: true, changeKey: 'sid-1.tok-1', trialsFull: true });
    await expect(createSignup(input, known.deps)).resolves.toEqual({ accepted: true, changeKey: 'sid-1.tok-1', trialsFull: true });
  });
});

describe('changing the e-mail', () => {
  const earlier = (over: object = {}) => pendingReq({ changeHash: createHash('sha256').update('secret').digest('hex'), ...over });
  const updates = (s: ReturnType<typeof setup>) => s.sent.filter((c) => c.constructor.name === 'UpdateCommand' && !c.input.Key.pk.startsWith('RATE#')).map((c) => c.input);

  it('ends the earlier link and frees its address, then signs up the new one', async () => {
    const s = setup({ GetCommand: (c) => (c.input.Key.pk === 'SIGNUP#old' ? { Item: earlier() } : {}) });
    const out = await createSignup({ ...input, email: 'new@school.edu.np', changeKey: 'old.secret' }, s.deps);
    expect(out).toEqual({ accepted: true, changeKey: 'sid-1.tok-1' });
    expect(updates(s).map((u) => u.Key.pk)).toEqual(['SIGNUP#old', expect.stringMatching(/^LOCK#email#/)]);
    expect(updates(s)[0].ExpressionAttributeValues[':gone']).toBe('replaced');
    expect(s.verifications).toHaveLength(1);
  });

  it('leaves the earlier link alone on a wrong key, a verified request or no such request', async () => {
    for (const [key, item] of [['old.wrong', earlier()], ['old.secret', earlier({ status: 'approved' })], ['old.secret', undefined], ['junk', earlier()]] as const) {
      const s = setup({ GetCommand: (c) => (c.input.Key.pk === 'SIGNUP#old' ? { Item: item } : {}) });
      await createSignup({ ...input, changeKey: key }, s.deps);
      expect(updates(s)).toEqual([]);
    }
  });

  it('sends nothing on resend for a replaced request', async () => {
    const s = setup({ GetCommand: (c) => (c.input.Key.pk.startsWith('LOCK#') ? { Item: { signupId: 'old' } } : { Item: earlier({ replacedAt: NOW.toISOString() }) }) });
    await resendVerification({ email: 'head@school.edu.np', captchaToken: 't', ip: input.ip }, s.deps);
    expect(s.verifications).toEqual([]);
  });
});
