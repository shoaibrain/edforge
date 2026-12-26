import { ConflictException } from '@nestjs/common';
import { EnrollmentController } from './enrollment.controller';
import { transferCertificateWrite } from './transfer-certificate';

const req = { headers: {} } as never;
const tenant = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'Principal', email: 'p@example.test' } as never;
const leaving = { withdrawalDate: '2026-12-15', reason: 'Family moved', transferCertificate: { issueDate: '2026-12-17', conduct: 'Good' } };

function build() {
  const calls: string[] = [];
  const service = { withdrawStudent: jest.fn(async () => { calls.push('recorded'); return { studentId: 's' }; }) };
  const issued = {
    beforeLeaving: jest.fn(async () => { calls.push('checked'); return { client: {}, role: 'Principal' }; }),
    issueFor: jest.fn(async (..._args: unknown[]) => { calls.push('issued'); return { serialNumber: 'TC-2083-0001', issuedOn: '2026-12-17' }; }),
  };
  return { calls, service, issued, controller: new EnrollmentController(service as never, issued as never) };
}

describe('leaving with a certificate', () => {
  it('checks the right to issue, records the leaving, then issues the numbered paper', async () => {
    const { calls, issued, controller } = build();
    const out = await controller.withdrawStudent('sch', 'y', 's', leaving as never, tenant, req);
    expect(calls).toEqual(['checked', 'recorded', 'issued']);
    expect(out).toMatchObject({ transferCertificateNumber: 'TC-2083-0001', transferCertificateIssueDate: '2026-12-17' });
    expect(issued.issueFor.mock.calls[0][4]).toMatchObject({ documentType: 'transfer_certificate', leavingDate: '2026-12-15', leavingReason: 'Family moved', conduct: 'Good' });
  });

  it('records nothing when the certificate is refused up front', async () => {
    const { service, issued, controller } = build();
    issued.beforeLeaving.mockRejectedValue(new ConflictException({ code: 'ISSUED_DOCUMENTS_FORBIDDEN' }));
    await expect(controller.withdrawStudent('sch', 'y', 's', leaving as never, tenant, req)).rejects.toBeInstanceOf(ConflictException);
    expect(service.withdrawStudent).not.toHaveBeenCalled();
  });

  it('keeps the leaving and names the fault when only the paper fails', async () => {
    const { issued, controller } = build();
    issued.issueFor.mockRejectedValue(new ConflictException({ code: 'SERIAL_BUSY' }));
    await expect(controller.withdrawStudent('sch', 'y', 's', leaving as never, tenant, req)).resolves.toMatchObject({ studentId: 's', transferCertificateError: 'SERIAL_BUSY' });
  });

  it('leaves a leaving without a certificate, or with a typed number, as it was', async () => {
    for (const transferCertificate of [undefined, { issueDate: '2026-12-17', transferCertificateNumber: '57' }]) {
      const { calls, controller } = build();
      await controller.withdrawStudent('sch', 'y', 's', { ...leaving, transferCertificate } as never, tenant, req);
      expect(calls).toEqual(['recorded']);
    }
  });
});

describe('a typed certificate number', () => {
  const write = (transferCertificateNumber?: string) =>
    transferCertificateWrite('tbl', 't', 'sch', 's', { issueDate: '2026-12-17', ...(transferCertificateNumber && { transferCertificateNumber }) }, '2026-12-17T00:00:00.000Z');
  const flags = (on: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: on }); };
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('is refused where the server issues certificates, and nothing is claimed for a leaving without one', async () => {
    flags({ acadTransferCertificate: 'enforce', acadIssuedDocuments: 'enforce' });
    await expect(write('57')).rejects.toMatchObject({ response: { code: 'TRANSFER_CERTIFICATE_NUMBER_ASSIGNED' } });
    await expect(write()).resolves.toBeUndefined();
  });

  it('is still recorded where certificates are not issued here', async () => {
    flags({ acadTransferCertificate: 'enforce' });
    await expect(write('57')).resolves.toMatchObject({ values: { ':tcNumber': '57' } });
  });
});
