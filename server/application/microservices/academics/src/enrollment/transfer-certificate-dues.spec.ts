/** #1479 — a transfer certificate for a student who owes fees is a warning until a school leader gives a reason. */
import { StudentDuesReader, transferCertificateDues } from './transfer-certificate-dues';
import { transferCertificateWrite } from './transfer-certificate';

const SCHOOL = 'bbbbbbbb-0000-4000-8000-000000000001';
const STUDENT = 'cccccccc-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'User' } as never;
const tc = { transferCertificateNumber: 'TC-1', issueDate: '2026-12-01' };
const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const readerOf = (balance: number | undefined) => ({ balance: jest.fn().mockResolvedValue(balance) }) as unknown as StudentDuesReader;

describe('transferCertificateDues', () => {
  it('does nothing while acadTransferCertificateDues is off, and never reads finance', async () => {
    flags({ acadTransferCertificate: 'on' });
    const reader = readerOf(5000);
    expect(await transferCertificateDues(reader, SCHOOL, STUDENT, tc, 'Principal', ctx)).toBeUndefined();
    expect((reader.balance as jest.Mock)).not.toHaveBeenCalled();
  });

  it('does nothing without a certificate', async () => {
    flags({ acadTransferCertificateDues: 'on' });
    expect(await transferCertificateDues(readerOf(5000), SCHOOL, STUDENT, undefined, 'Principal', ctx)).toBeUndefined();
  });

  it('a student who owes nothing is not asked', async () => {
    flags({ acadTransferCertificateDues: 'on' });
    expect(await transferCertificateDues(readerOf(0), SCHOOL, STUDENT, tc, 'Teacher', ctx)).toBeUndefined();
    expect(await transferCertificateDues(readerOf(-300), SCHOOL, STUDENT, { ...tc, duesOverrideReason: 'not needed here' }, 'Teacher', ctx)).toBeUndefined();
  });

  it('a student who owes money is a 409 with the balance, until a reason comes', async () => {
    flags({ acadTransferCertificateDues: 'on' });
    const err = await transferCertificateDues(readerOf(4200), SCHOOL, STUDENT, tc, 'Principal', ctx).catch((e) => e);
    expect(err.response).toMatchObject({ code: 'TRANSFER_CERTIFICATE_DUES_OUTSTANDING', meta: { checked: true, balance: 4200 } });
  });

  it('a balance that cannot be read is treated as owing, and says it was not checked', async () => {
    flags({ acadTransferCertificateDues: 'on' });
    const err = await transferCertificateDues(readerOf(undefined), SCHOOL, STUDENT, tc, 'Principal', ctx).catch((e) => e);
    expect(err.response).toMatchObject({ code: 'TRANSFER_CERTIFICATE_DUES_OUTSTANDING', meta: { checked: false } });
    expect(err.response.meta).not.toHaveProperty('balance');
  });

  it('a school leader with a reason goes through, and the reason and balance are returned for the audit row', async () => {
    flags({ acadTransferCertificateDues: 'on' });
    for (const role of ['TenantAdmin', 'Principal', 'VicePrincipal']) {
      expect(await transferCertificateDues(readerOf(4200), SCHOOL, STUDENT, { ...tc, duesOverrideReason: 'Family moved; plan agreed' }, role, ctx))
        .toEqual({ duesOverrideReason: 'Family moved; plan agreed', duesBalance: 4200 });
    }
  });

  it('anyone else with a reason is refused, and it is not a way around the warning', async () => {
    flags({ acadTransferCertificateDues: 'on' });
    for (const role of ['Teacher', 'Accountant', 'Staff', undefined]) {
      expect(await code(transferCertificateDues(readerOf(4200), SCHOOL, STUDENT, { ...tc, duesOverrideReason: 'Family moved; plan agreed' }, role, ctx))).toBe('TRANSFER_CERTIFICATE_OVERRIDE_NOT_ALLOWED');
    }
  });

  it('the audit data carries the reason and balance, not the entity', async () => {
    flags({ acadTransferCertificate: 'on' });
    const w = await transferCertificateWrite('table', 't', SCHOOL, STUDENT, tc, 'now', { duesOverrideReason: 'Family moved; plan agreed', duesBalance: 4200 });
    expect(w!.after).toEqual({ transferCertificateNumber: 'TC-1', transferCertificateIssueDate: '2026-12-01', duesOverrideReason: 'Family moved; plan agreed', duesBalance: 4200 });
    expect(JSON.stringify(w!.values)).not.toContain('Family');
  });
});

describe('StudentDuesReader', () => {
  const http = (impl: () => unknown) => ({ get: jest.fn(async () => impl()) }) as never;

  it('reads the one account for the student with the caller\'s own context', async () => {
    const get = jest.fn().mockResolvedValue({ data: { items: [{ studentId: 'other', balance: 1 }, { studentId: STUDENT, balance: 4200 }] } });
    expect(await new StudentDuesReader({ get } as never).balance(SCHOOL, STUDENT, ctx)).toBe(4200);
    expect(get).toHaveBeenCalledWith(expect.stringContaining(`/finance/schools/${SCHOOL}/student-accounts?studentId=${STUDENT}`), {}, ctx);
  });

  it('no account, a bad value or any failure is unknown, not zero', async () => {
    expect(await new StudentDuesReader(http(() => ({ data: { items: [] } }))).balance(SCHOOL, STUDENT, ctx)).toBeUndefined();
    expect(await new StudentDuesReader(http(() => ({ data: { items: [{ studentId: STUDENT, balance: 'x' }] } }))).balance(SCHOOL, STUDENT, ctx)).toBeUndefined();
    expect(await new StudentDuesReader(http(() => { throw new Error('403'); })).balance(SCHOOL, STUDENT, ctx)).toBeUndefined();
  });
});
