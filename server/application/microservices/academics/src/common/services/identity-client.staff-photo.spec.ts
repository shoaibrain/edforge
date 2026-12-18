import { IdentityClientService } from './identity-client.service';

/** #1777: staff photo bytes through identity's own read, for staff ID cards. */
describe('IdentityClientService.getStaffPhoto', () => {
  const ctx = { tenantId: 't', userId: 'op', jwtToken: 'j', userRole: 'TenantUser' };
  const client = (get: jest.Mock) => new IdentityClientService({ get } as never);

  it('reads /staff/:id/photo as bytes with an image Accept header, on the caller context', async () => {
    const get = jest.fn().mockResolvedValue({ data: new Uint8Array([0x89, 0x50]).buffer });
    const out = await client(get).getStaffPhoto('s1', 'v2', ctx as never);
    expect(out).toEqual(Buffer.from([0x89, 0x50]));
    expect(get.mock.calls[0][0]).toMatch(/\/staff\/s1\/photo$/);
    expect(get.mock.calls[0][1]).toMatchObject({ params: { v: 'v2' }, responseType: 'arraybuffer', headers: { Accept: 'image/*' } });
    expect(get.mock.calls[0][2]).toBe(ctx);
  });

  it('no photo or a refused read is null; other failures throw', async () => {
    await expect(client(jest.fn().mockRejectedValue({ response: { status: 404 } })).getStaffPhoto('s1', undefined, ctx as never)).resolves.toBeNull();
    await expect(client(jest.fn().mockRejectedValue({ response: { status: 403 } })).getStaffPhoto('s1', undefined, ctx as never)).resolves.toBeNull();
    await expect(client(jest.fn().mockRejectedValue(new Error('down'))).getStaffPhoto('s1', undefined, ctx as never)).rejects.toBeDefined();
  });
});
