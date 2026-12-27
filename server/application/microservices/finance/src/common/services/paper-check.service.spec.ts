import { generateKeyPairSync } from 'crypto';
// jest.setup.js replaces the lib-dynamodb commands with { type, params }.
import { DocVerifyKeys, verifyDocToken } from '@app/common-utils';
import { InvoicesService } from '../../invoices/invoices.service';
import { statementPaper } from '../../statements/statement-paper';
import * as flags from '../flags/finance-flags';
import { receiptPaper } from '../../payments/receipt-paper';
import { PaperCheckService, type MoneyPaper } from './paper-check.service';

const ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const context = { tenantId: 't1', jwtToken: 'jwt' };
const paper: MoneyPaper = {
  kind: 'invoice', id: ID, schoolName: 'Test School', number: 'INV-1', studentName: 'Anisha Kumari Gurung',
  issuedOn: '2026-11-18T00:00:00Z', content: { number: 'INV-1', grandTotal: 8330 }, withdrawn: false,
};

describe('PaperCheckService', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const putItem = jest.fn();
  const service = new PaperCheckService({ getClient: jest.fn().mockResolvedValue({}), putItem } as never);
  const send = jest.fn();
  Object.assign(service, { ddb: { send } });
  let flag: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.DOC_VERIFY_SIGNING_KEY_PARAM = '/test';
    flag = jest.spyOn(flags, 'financeFlagOn').mockResolvedValue(true);
    jest.spyOn(DocVerifyKeys.prototype, 'signingKey').mockResolvedValue({ keyId: 1, key: privateKey, baseUrl: 'https://example.test' });
    send.mockResolvedValue({});
  });
  afterAll(() => { delete process.env.DOC_VERIFY_SIGNING_KEY_PARAM; });

  it('marks the offboarding marker first, then writes the public row with a short name and no amount', async () => {
    const url = await service.mark(paper, context);

    expect(putItem.mock.calls[0][1]).toMatchObject({ tenantId: 't1', entityKey: `ISSUED_DOCUMENT#invoice#${ID}` });
    const row = send.mock.calls[0][0].params.Item;
    expect(row).toMatchObject({ pk: `DOC_VERIFY#${ID}`, documentType: 'invoice', paperNumber: 'INV-1', holderName: 'Anisha G.', status: 'valid' });
    expect(JSON.stringify(row)).not.toContain('8330');
    const claims = verifyDocToken(url!.split('/verify/')[1], new Map([[1, publicKey]]));
    expect(claims?.documentId).toBe(ID);
    expect(row.contentHash.startsWith(claims!.contentHash)).toBe(true);
  });

  it('keeps an earlier invoice code good after a discount changes the total and it is reprinted', async () => {
    const invoice = { invoiceId: ID, status: 'issued', schoolName: 'Test School', invoiceNumber: 'INV-1', issuedDate: '2026-11-18', currency: 'NPR', grandTotal: 1000 };
    const print = (grandTotal: number) => InvoicesService.prototype.invoiceCheckAddress.call(
      { printCheck: service.mark.bind(service) }, { ...invoice, grandTotal } as never, context,
    );

    const first = await print(1000);
    await print(900);

    const claims = verifyDocToken(first!.split('/verify/')[1], new Map([[1, publicKey]]));
    expect(send.mock.calls[1][0].params.Item.contentHash.startsWith(claims!.contentHash)).toBe(true);
  });

  it('gives a reprinted statement the same id and a changed balance its own, so the earlier paper stays good', () => {
    const statement = { accountId: 'ACC-1', studentName: 'Anisha Gurung', periodFrom: '2026-11-01', periodTo: '2026-11-30', statementDate: '2026-11-30', closingBalance: 500, currency: 'NPR' } as never as Parameters<typeof statementPaper>[0];
    const id = statementPaper(statement, 'Test School', 't1').id;

    expect(statementPaper({ ...statement, statementDate: '2026-12-02' }, 'Test School', 't1').id).toBe(id);
    expect(statementPaper({ ...statement, closingBalance: 0 }, 'Test School', 't1').id).not.toBe(id);
    expect(statementPaper(statement, 'Test School', 't2').id).not.toBe(id);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('writes nothing while the switch is off', async () => {
    flag.mockResolvedValue(false);
    await expect(service.mark(paper, context)).resolves.toBeUndefined();
    expect(putItem).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('prints without a code when the row cannot be written', async () => {
    send.mockRejectedValue(new Error('down'));
    await expect(service.mark(paper, context)).resolves.toBeUndefined();
  });

  it('withdraws an existing row only for its own tenant, and ignores a paper never printed with a code', async () => {
    send.mockRejectedValue(Object.assign(new Error('none'), { name: 'ConditionalCheckFailedException' }));
    await expect(service.withdraw(ID, 't1')).resolves.toBeUndefined();
    const input = send.mock.calls[0][0].params;
    expect(input.ConditionExpression).toBe('attribute_exists(pk) AND tenantId = :tid');
    expect(input.ExpressionAttributeValues).toMatchObject({ ':s': 'revoked', ':tid': 't1' });
  });

  it('a voided or fully refunded receipt reads as withdrawn, a part refund does not', () => {
    const payment = { paymentId: ID, receiptNumber: 'RCP-1', paidAt: '2026-11-20', createdAt: '2026-11-20', amount: 100, currency: 'NPR' } as never;
    const withdrawn = (status: 'completed' | 'cancelled' | 'refunded' | 'partially_refunded') =>
      receiptPaper({ payment, state: { status } as never }).withdrawn;
    expect([withdrawn('completed'), withdrawn('cancelled'), withdrawn('refunded'), withdrawn('partially_refunded')])
      .toEqual([false, true, true, false]);
  });
});
