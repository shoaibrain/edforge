import { ServiceUnavailableException } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';

/** The school calendar's blocks, read from identity's GET /calendar-blocks page by page. */
describe('IdentityClientService.listCalendarBlocks', () => {
  const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' };
  const client = (get: jest.Mock) => new IdentityClientService({ get } as never);
  const query = { academicYearId: 'ay-1', from: '2026-10-01', to: '2026-10-31' };
  const block = (blockId: string) => ({ blockId, blockName: blockId, blockDescriptor: 'other', startDate: '2026-10-02', endDate: '2026-10-03', childEventType: 'break', childDateCount: 2 });

  it('follows the cursor until identity has no more, with the caller\'s context', async () => {
    const get = jest.fn()
      .mockResolvedValueOnce({ data: { items: [block('a')], hasMore: true, cursor: '{"k":1}' } })
      .mockResolvedValueOnce({ data: { items: [block('b')], hasMore: false } });
    await expect(client(get).listCalendarBlocks('sch-1', query, ctx as never)).resolves.toEqual({ items: [block('a'), block('b')], hasMore: false });
    const urls = get.mock.calls.map((c) => new URL(c[0], 'http://x'));
    expect(urls[0].pathname).toMatch(/\/calendar-blocks$/);
    expect(Object.fromEntries(urls[0].searchParams)).toEqual({ schoolId: 'sch-1', academicYearId: 'ay-1', from: '2026-10-01', to: '2026-10-31', limit: '200' });
    expect(urls[1].searchParams.get('cursor')).toBe('{"k":1}');
    expect(get.mock.calls[0][2]).toBe(ctx);
  });

  it('stops at the page cap and says more was left', async () => {
    const get = jest.fn().mockResolvedValue({ data: { items: [block('a')], hasMore: true, cursor: 'c' } });
    await expect(client(get).listCalendarBlocks('sch-1', query, ctx as never, 3)).resolves.toMatchObject({ hasMore: true });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('a failed read throws', async () => {
    const get = jest.fn().mockRejectedValue({ response: { status: 502 }, message: 'bad gateway' });
    await expect(client(get).listCalendarBlocks('sch-1', query, ctx as never)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
