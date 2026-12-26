import { ServiceUnavailableException } from '@nestjs/common';
import { IdentityClientService } from './identity-client.service';

/** The three identity reads behind the school calendar's extra parts. */
describe('IdentityClientService calendar part reads', () => {
  const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as never;
  const client = (get: jest.Mock) => new IdentityClientService({ get } as never);
  const range = { from: '2027-01-01', to: '2027-01-31' };
  const sent = (get: jest.Mock) => {
    const url = new URL(get.mock.calls[0][0], 'http://x');
    expect(get.mock.calls[0][2]).toBe(ctx);
    return { path: url.pathname.replace(/^.*?(?=\/schools\/)/, ''), query: Object.fromEntries(url.searchParams) };
  };
  const reads = {
    dates: (c: IdentityClientService) => c.readCalendarDates('s', { ...range, limit: 400 }, ctx),
    leave: (c: IdentityClientService) => c.readApprovedSchoolLeave('s', range, ctx),
    periods: (c: IdentityClientService) => c.readGradingPeriods('s', 'y', ctx),
  };

  it('asks calendar-dates for the range and carries hasMore', async () => {
    const get = jest.fn().mockResolvedValue({ data: { items: [{ date: 'd' }], hasMore: true } });
    await expect(reads.dates(client(get))).resolves.toEqual({ items: [{ date: 'd' }], hasMore: true });
    expect(sent(get)).toEqual({ path: '/schools/s/calendar-dates', query: { ...range, limit: '400' } });
  });

  it('asks leave for approved rows only and carries truncated', async () => {
    const get = jest.fn().mockResolvedValue({ data: { items: [{ leaveId: 'l' }], truncated: true } });
    await expect(reads.leave(client(get))).resolves.toEqual({ items: [{ leaveId: 'l' }], truncated: true });
    expect(sent(get)).toEqual({ path: '/schools/s/leave', query: { ...range, status: 'approved' } });
  });

  it('asks the year\'s grading periods and carries hasMore', async () => {
    const get = jest.fn().mockResolvedValue({ data: { items: [{ termId: 't' }], hasMore: true } });
    await expect(reads.periods(client(get))).resolves.toEqual({ items: [{ termId: 't' }], hasMore: true });
    expect(sent(get).path).toBe('/schools/s/academic-years/y/grading-periods');
  });

  it.each(Object.entries(reads))('a failed %s read throws, never an empty list', async (_name, read) => {
    const get = jest.fn().mockRejectedValue({ response: { status: 502 }, message: 'bad gateway' });
    await expect(read(client(get))).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
