import { generateKeyPairSync } from 'crypto';
import { docContentHash, signDocToken } from '@app/common-utils';
import { DocVerifyService } from './doc-verify.service';
import { DocVerifyController } from './doc-verify.controller';

const ID = '0b8e4f2a-6c1d-4e5f-9a7b-3c2d1e0f9a8b';
const content = { kind: 'transfer_certificate', serialNumber: 'TC-2083-0001', student: { name: 'Test Student' } };
const hash = docContentHash(content);
const pair = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');

function build(item: Record<string, unknown> | undefined) {
  const svc = new DocVerifyService();
  const send = jest.fn(async () => ({ Item: item }));
  Object.assign(svc as unknown as Record<string, unknown>, {
    ddb: { send },
    keys: { publicKeys: async () => new Map([[1, pair.publicKey]]) },
  });
  return { svc, send };
}

const row = (patch: Record<string, unknown> = {}) => ({
  pk: `DOC_VERIFY#${ID}`, sk: 'DOC', tenantId: 'tenant-secret', schoolName: 'Scoggins Middle School',
  documentType: 'transfer_certificate', issuedOn: '2026-12-17', status: 'valid', contentHash: hash, updatedAt: 'x', ...patch,
});

const notFound = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (err: { getStatus?: () => number; getResponse?: () => { code?: string } }) => err);
  return e?.getStatus?.() === 404 && e.getResponse?.().code === 'DOCUMENT_NOT_VERIFIED';
};

describe('DocVerifyService', () => {
  beforeEach(() => { process.env.DOC_VERIFY_PUBLIC_KEYS_PARAM = '/p'; });
  afterEach(() => { delete process.env.DOC_VERIFY_PUBLIC_KEYS_PARAM; });

  it('answers a genuine paper with only status, school, kind, number and shortened name (#2386)', async () => {
    const { svc, send } = build(row({ duplicateNumber: 1, paperNumber: 'TC-2083-0001', holderName: 'Sita T.', validUntil: '2999-12-31' }));
    const out = await svc.verify(signDocToken(ID, hash, 1, pair.privateKey));
    expect(out).toEqual({ status: 'valid', schoolName: 'Scoggins Middle School', documentType: 'transfer_certificate', paperNumber: 'TC-2083-0001', holderName: 'Sita T.' });
    expect(Object.keys(out).sort()).toEqual(['documentType', 'holderName', 'paperNumber', 'schoolName', 'status']);
    expect(JSON.stringify(out)).not.toMatch(/tenant-secret|Test Student|2026-12-17|2999|duplicate/);
    const cmd = (send.mock.calls[0] as unknown[])[0] as { input?: unknown; params?: unknown };
    expect(cmd.input ?? cmd.params).toMatchObject({ TableName: 'edforge-platform-basic', Key: { pk: `DOC_VERIFY#${ID}`, sk: 'DOC' } });
  });

  it('adds the school colour a paper was indexed with, and no address', async () => {
    const { svc } = build(row({ schoolAddress: ['4 Mill Road'], schoolColor: '#1D4ED8' }));
    const out = await svc.verify(signDocToken(ID, hash, 1, pair.privateKey));
    expect(out.schoolColor).toBe('#1D4ED8');
    expect(JSON.stringify(out)).not.toContain('Mill Road');
  });

  it('leaves out number and name on a paper indexed before they were stored', async () => {
    const out = await build(row()).svc.verify(signDocToken(ID, hash, 1, pair.privateKey));
    expect(out).toEqual({ status: 'valid', schoolName: 'Scoggins Middle School', documentType: 'transfer_certificate' });
  });

  it('reads as expired only once the last valid day is over in every time zone', async () => {
    jest.useFakeTimers();
    try {
      const token = signDocToken(ID, hash, 1, pair.privateKey);
      jest.setSystemTime(new Date('2027-04-01T11:00:00Z'));
      expect((await build(row({ validUntil: '2027-03-31' })).svc.verify(token)).status).toBe('valid');
      jest.setSystemTime(new Date('2027-04-01T12:30:00Z'));
      expect((await build(row({ validUntil: '2027-03-31' })).svc.verify(token)).status).toBe('expired');
      expect((await build(row({ validUntil: '2027-03-31', status: 'revoked' })).svc.verify(token)).status).toBe('revoked');
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows a revoked paper as revoked', async () => {
    const { svc } = build(row({ status: 'revoked' }));
    expect((await svc.verify(signDocToken(ID, hash, 1, pair.privateKey))).status).toBe('revoked');
  });

  it('gives the same 404 for a forged token, an unknown paper and changed content, and reads nothing for a forged one', async () => {
    const forged = build(row());
    expect(await notFound(forged.svc.verify(signDocToken(ID, hash, 1, other.privateKey)))).toBe(true);
    expect(await notFound(forged.svc.verify('junk'))).toBe(true);
    expect(forged.send).not.toHaveBeenCalled();
    expect(await notFound(build(undefined).svc.verify(signDocToken(ID, hash, 1, pair.privateKey)))).toBe(true);
    const changed = docContentHash({ ...content, student: { name: 'Someone Else' } });
    expect(await notFound(build(row()).svc.verify(signDocToken(ID, changed, 1, pair.privateKey)))).toBe(true);
  });

  it('answers 404 while verification is not set up', async () => {
    delete process.env.DOC_VERIFY_PUBLIC_KEYS_PARAM;
    expect(await notFound(build(row()).svc.verify(signDocToken(ID, hash, 1, pair.privateKey)))).toBe(true);
  });

  it('answers 503, not "not issued", when the keys or the index cannot be read', async () => {
    const status = (p: Promise<unknown>) => p.then(() => 0, (e: { getStatus: () => number; getResponse: () => { code: string } }) => `${e.getStatus()} ${e.getResponse().code}`);
    const token = signDocToken(ID, hash, 1, pair.privateKey);
    const noKeys = build(row());
    Object.assign(noKeys.svc as unknown as Record<string, unknown>, { keys: { publicKeys: async () => { throw Object.assign(new Error('x'), { name: 'ParameterNotFound' }); } } });
    expect(await status(noKeys.svc.verify(token))).toBe('503 DOCUMENT_CHECK_UNAVAILABLE');
    const noIndex = build(row());
    noIndex.send.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'ProvisionedThroughputExceededException' }));
    expect(await status(noIndex.svc.verify(token))).toBe('503 DOCUMENT_CHECK_UNAVAILABLE');
  });

  it('the route is public and cacheable for a minute', () => {
    const handler = DocVerifyController.prototype.verify;
    expect(Reflect.getMetadata('path', handler)).toBe('verify/:token');
    expect(Reflect.getMetadata('__guards__', handler)).toBeUndefined();
    expect(Reflect.getMetadata('__guards__', DocVerifyController)).toBeUndefined();
    expect(Reflect.getMetadata('__headers__', handler)).toEqual([{ name: 'Cache-Control', value: 'public, max-age=60' }]);
  });
});
