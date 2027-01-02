import { buildApiHandler, verificationSubject } from './signup-api';
import { buildVerifyHandler } from './signup-verify';
import { buildWorkerHandler } from './signup-worker';
import { SignupDeps } from './signup-core';

const cfg = { successDetailType: 'sbt_aws_provisionSuccess', failureDetailType: 'sbt_aws_provisionFailure', refusedDetailType: 'SignupProvisionRefused' };
const NOW = new Date('2026-12-17T08:00:00.000Z');

function deps(responses: Record<string, (c: any) => any> = {}) {
  const sent: any[] = [];
  const mail: any[] = [];
  const d: SignupDeps = {
    ddb: { send: async (c: any) => { sent.push(c); const f = responses[c.constructor.name]; return f ? f(c) : {}; } },
    table: 't', now: () => NOW, newId: () => 'sid-1', newToken: () => 'tok-1',
    verifyCaptcha: async (t) => t === 'ok', isDisposableDomain: () => false,
    sendVerification: async (...a) => { mail.push(a); }, emitApproved: async () => undefined,
  };
  return { d, sent, mail };
}
const body = (o: object) => ({ body: JSON.stringify(o), requestContext: { http: { sourceIp: '203.0.113.7' } } });
const good = { schoolName: 'Saraswati School', email: 'head@school.edu.np', country: 'NPL', archetype: 'PABSON', emisSchoolCode: 'ab-123', captchaToken: 'ok', acceptTerms: true, termsVersion: '2026-12-v1' };

describe('public sign-up handler', () => {
  it('accepts a valid request with 202 and sends the verification mail', async () => {
    const { d, mail } = deps();
    const res = await buildApiHandler(d)(body(good));
    expect(res.statusCode).toBe(202);
    expect(mail).toHaveLength(1);
  });

  it('serves the resend route, and answers 503 when trials are full', async () => {
    const resend = await buildApiHandler(deps().d)({ routeKey: 'POST /signup/resend', ...body({ email: good.email, captchaToken: 'ok' }) });
    expect(resend).toMatchObject({ statusCode: 202, body: JSON.stringify({ accepted: true }) });
    const full = await buildApiHandler(deps({ GetCommand: () => ({ Item: { trialCap: 1, trials: 1 } }) }).d)(body(good));
    expect(full.statusCode).toBe(503);
    expect(JSON.parse(full.body).error).toBe('AT_CAPACITY');
  });

  it('maps expected failures to their status and never leaks internals', async () => {
    expect((await buildApiHandler(deps().d)(body({ ...good, captchaToken: 'bad' }))).statusCode).toBe(400);
    expect((await buildApiHandler(deps().d)(body({ ...good, acceptTerms: 'yes' }))).statusCode).toBe(400);
    expect((await buildApiHandler(deps().d)(body({ ...good, termsVersion: 'old' }))).statusCode).toBe(400);
    expect((await buildApiHandler(deps().d)({ body: '{not json' })).statusCode).toBe(400);
    expect((await buildApiHandler(deps().d)({ body: 'x'.repeat(5000) })).statusCode).toBe(400);
    const limited = deps({ UpdateCommand: () => { throw Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' }); } });
    const tooMany = await buildApiHandler(limited.d)(body(good));
    expect(tooMany.statusCode).toBe(429);
    expect(JSON.parse(tooMany.body).retryAfterSeconds).toBe(3600);
    const boom = deps({ UpdateCommand: () => { throw new Error('secret table name edforge-platform-basic'); } });
    const res = await buildApiHandler(boom.d)(body(good));
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toMatch(/edforge-platform|secret/);
  });
});

describe('verification subject', () => {
  it('names the school on one line', () => {
    expect(verificationSubject('Alder Ridge\r\nBcc: x\tSchool')).toBe('Confirm Alder Ridge Bcc: x School');
  });

  it('leaves nothing a mail client would turn into a link or an address', () => {
    expect(verificationSubject('Pay at http://evil.example/x or www.evil.example, me@evil.example')).not.toMatch(/:\/\/|@|\w\.\w/);
    expect(verificationSubject('evil\uFF0Eexample')).toBe('Confirm evil. example');
    expect(verificationSubject('St. Mary\u2019s School')).toBe('Confirm St. Mary\u2019s School');
    expect(verificationSubject('//\\')).toBe('Confirm your EdForge sign-up');
  });

  it('keeps at most 80 characters of the school name', () => {
    expect(verificationSubject('a'.repeat(200))).toBe(`Confirm ${'a'.repeat(80)}`);
  });
});

describe('verify handler', () => {
  it('answers 400 for a link it does not know and 200 with the status otherwise', async () => {
    expect((await buildVerifyHandler(deps({ GetCommand: () => ({}) }).d)({ body: JSON.stringify({ signupId: 's', token: 't' }) })).statusCode).toBe(400);
    const done = deps({ GetCommand: () => ({ Item: { status: 'approved' } }) });
    const res = await buildVerifyHandler(done.d)({ body: JSON.stringify({ signupId: 's', token: 't' }) });
    expect(res).toMatchObject({ statusCode: 200, body: JSON.stringify({ status: 'approved' }) });
  });
});

describe('worker handler', () => {
  const approved = { GetCommand: () => ({ Item: { status: 'approved', contactEmail: 'a@b.np' } }) };

  it('applies provisionSuccess, provisionFailure and refusals that carry a signupId', async () => {
    for (const type of [cfg.successDetailType, cfg.failureDetailType, cfg.refusedDetailType]) {
      const { d, sent } = deps(approved);
      const out = await buildWorkerHandler(d, cfg)({ 'detail-type': type, detail: { signupId: 's1', tenantId: '11111111-2222-4333-8444-555555555555', reason: 'x' } });
      expect(out).toEqual({ applied: type });
      expect(sent.some((c) => c.constructor.name === 'TransactWriteCommand')).toBe(true);
    }
  });

  it('ignores answers for tenants that did not come from a sign-up, and unknown types', async () => {
    const { d, sent } = deps();
    expect(await buildWorkerHandler(d, cfg)({ 'detail-type': cfg.successDetailType, detail: { tenantId: 'x' } })).toEqual({ ignored: true });
    expect(await buildWorkerHandler(d, cfg)({ 'detail-type': 'other', detail: { signupId: 's' } })).toEqual({ ignored: true });
    expect(sent).toEqual([]);
  });

  it('re-emits on the schedule, and approves only through a direct invoke', async () => {
    const { d } = deps({ QueryCommand: () => ({ Items: [] }) });
    expect(await buildWorkerHandler(d, cfg)({ 'detail-type': 'Scheduled Event' })).toEqual({ reemitted: 0 });
    await expect(buildWorkerHandler(d, cfg)({ action: 'delete' } as any)).rejects.toThrow('unknown action');
  });

  it('lists, approves and rejects through a direct invoke', async () => {
    const waiting = { pk: 'SIGNUP#s1', status: 'pending_approval', verifiedAt: 'x', contactEmail: 'a@b.np', archetype: 'GENERIC' };
    const { d } = deps({ QueryCommand: () => ({ Items: [waiting] }), GetCommand: () => ({ Item: waiting }) });
    const h = buildWorkerHandler(d, cfg);
    expect(await h({ action: 'list' })).toMatchObject({ pending: [{ signupId: 's1' }] });
    expect(await h({ action: 'approve', signupId: 's1', actor: 'owner' })).toEqual({ approved: 's1' });
    expect(await h({ action: 'reject', signupId: 's1', actor: 'owner', reason: 'duplicate' })).toEqual({ rejected: 's1' });
  });
});
