import { SectionEnrollmentService } from './section-enrollment.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as never;

describe('a section association ends on the school\'s day when no date is sent', () => {
  afterEach(() => jest.useRealTimers());

  it('is the 16th in Nepal while UTC still says the 15th', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-15T19:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] });
    const identity = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
    const service = new SectionEnrollmentService({} as never, {} as never, {} as never, {} as never, {} as never, identity as never);
    const today = await service.today(ctx);
    expect(today).toBe('2026-12-16');
    expect(service.resolveEndDate({ enrolledAt: '2026-04-14' } as never, undefined, today)).toBe('2026-12-16');
  });
});
