import { BadRequestException } from '@nestjs/common';
import { BULK_ISSUE_MAX_INVOICES, InvoicesService } from './invoices.service';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'j', role: 'TenantAdmin' } as any;
const ids = (n: number) => Array.from({ length: n }, (_, i) => `inv-${i}`);

function service() {
  const svc = Object.create(InvoicesService.prototype) as any;
  svc.logger = { log: jest.fn(), warn: jest.fn() };
  svc.issue = jest.fn().mockResolvedValue(undefined);
  return svc as InvoicesService & { issue: jest.Mock };
}

describe('InvoicesService.bulkIssue size cap', () => {
  it('issues a list at the cap', async () => {
    const svc = service();
    await expect(svc.bulkIssue('s1', ids(BULK_ISSUE_MAX_INVOICES), ctx)).resolves.toEqual({
      issued: BULK_ISSUE_MAX_INVOICES, failed: 0, errors: [],
    });
  });

  it('refuses a longer list with 400 BULK_ISSUE_TOO_MANY and issues nothing', async () => {
    const svc = service();
    const err = await svc.bulkIssue('s1', ids(BULK_ISSUE_MAX_INVOICES + 1), ctx).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'BULK_ISSUE_TOO_MANY', params: { max: BULK_ISSUE_MAX_INVOICES } });
    expect(svc.issue).not.toHaveBeenCalled();
  });

  it('counts a repeated id once, so duplicates cannot pad the list or issue twice', async () => {
    const svc = service();
    const res = await svc.bulkIssue('s1', [...ids(BULK_ISSUE_MAX_INVOICES), ...ids(50)], ctx);
    expect(res.issued).toBe(BULK_ISSUE_MAX_INVOICES);
    expect(svc.issue).toHaveBeenCalledTimes(BULK_ISSUE_MAX_INVOICES);
  });
});
