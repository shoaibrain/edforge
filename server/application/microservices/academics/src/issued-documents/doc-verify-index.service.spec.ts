import { DocVerifyIndexService } from './doc-verify-index.service';

const ID = '0b8e4f2a-6c1d-4e5f-9a7b-3c2d1e0f9a8b';
const inputOf = (call: unknown[]) => {
  const cmd = call[0] as { input?: Record<string, unknown>; params?: Record<string, unknown> };
  return (cmd.input ?? cmd.params) as Record<string, any>;
};

function build(send = jest.fn(async () => ({}))) {
  const svc = new DocVerifyIndexService();
  Object.assign(svc as unknown as Record<string, unknown>, { ddb: { send } });
  return { svc, send };
}

describe('DocVerifyIndexService', () => {
  afterEach(() => { delete process.env.DOC_VERIFY_SIGNING_KEY_PARAM; });

  it('is off without the verify settings, whatever the flag', async () => {
    expect(await build().svc.docVerifyOn('t')).toBe(false);
  });

  it('writes the row under DOC_VERIFY#<id>, never over another tenant\'s row', async () => {
    const { svc, send } = build();
    await svc.put(ID, 't', { schoolName: 'S', documentType: 'transfer_certificate', issuedOn: '2026-12-17', contentHash: 'h' });
    const input = inputOf(send.mock.calls[0] as unknown[]);
    expect(input.Item).toMatchObject({ pk: `DOC_VERIFY#${ID}`, sk: 'DOC', tenantId: 't', status: 'valid', contentHash: 'h' });
    expect(input.ConditionExpression).toBe('attribute_not_exists(pk) OR tenantId = :tid');
  });

  it('changes status only on this tenant\'s rows, skips a missing row, and does nothing when not set up', async () => {
    const none = build();
    await none.svc.setStatus([ID], 't', 'revoked');
    expect(none.send).not.toHaveBeenCalled();

    process.env.DOC_VERIFY_SIGNING_KEY_PARAM = '/s';
    const send = jest.fn()
      .mockRejectedValueOnce(Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' }))
      .mockResolvedValueOnce({});
    const { svc } = build(send);
    await svc.setStatus([ID, 'dddddddd-0000-4000-8000-000000000002'], 't', 'revoked');
    expect(send).toHaveBeenCalledTimes(2);
    expect(inputOf(send.mock.calls[1] as unknown[])).toMatchObject({ ConditionExpression: 'attribute_exists(pk) AND tenantId = :tid', ExpressionAttributeValues: { ':s': 'revoked', ':tid': 't' } });

    const failing = build(jest.fn().mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })));
    await expect(failing.svc.setStatus([ID], 't', 'revoked')).rejects.toThrow('denied');
  });

  it('discards only this tenant\'s row and never throws', async () => {
    const { svc, send } = build(jest.fn().mockRejectedValue(new Error('x')));
    await expect(svc.discard(ID, 't')).resolves.toBeUndefined();
    expect(inputOf(send.mock.calls[0] as unknown[])).toMatchObject({ ConditionExpression: 'tenantId = :tid' });
  });
});
