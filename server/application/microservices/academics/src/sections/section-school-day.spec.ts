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
    expect(service.resolveEndDate({ enrolledAt: '2026-04-14' } as never, undefined, 'Asia/Kathmandu')).toBe('2026-12-16');
  });
});

describe('behind UTC, a student added this evening can be removed this evening', () => {
  it('compares both days in the school zone', () => {
    const service = new SectionEnrollmentService({} as never, {} as never, {} as never, {} as never, {} as never);
    // 01:00 UTC on the 16th is 19:00 on the 15th in Chicago.
    const added = { enrolledAt: '2026-12-16T01:00:00.000Z' } as never;
    const now = new Date('2026-12-16T02:00:00.000Z');
    expect(service.resolveEndDate(added, undefined, 'America/Chicago', now)).toBe('2026-12-15');
    expect(() => service.resolveEndDate(added, '2026-12-14', 'America/Chicago', now)).toThrow('before the student joined');
  });
});

describe('drop and move use the school\'s day', () => {
  beforeEach(() => { jest.useFakeTimers({ now: new Date('2026-12-15T19:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval'] }); });
  afterEach(() => jest.useRealTimers());

  function setup() {
    const identity = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'tbl',
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('SEC_ENROLL')
        ? { isActive: true, enrolledAt: '2026-04-14T00:00:00.000Z' }
        : { entityType: 'SECTION', sectionId: key.split('#').pop(), courseId: 'c', academicYearId: 'y', isActive: true, currentEnrollment: 1, maxEnrollment: 30 })),
    };
    const scope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }), isSectionInScope: () => true };
    const service = new SectionEnrollmentService(ddb as never, {} as never, scope as never, {} as never, {} as never, identity as never);
    const resolved = jest.spyOn(service, 'resolveEndDate');
    return { service, resolved };
  }

  it('for a drop', async () => {
    const { service, resolved } = setup();
    await service.dropStudent('a', 's', 'st', ctx).catch(() => undefined);
    expect(resolved.mock.results[0]?.value).toBe('2026-12-16');
  });

  it('for a move', async () => {
    const { service, resolved } = setup();
    await service.moveStudent('a', 's', 'st', { toSectionId: 'b', reason: 'x' } as never, ctx).catch(() => undefined);
    expect(resolved.mock.results[0]?.value).toBe('2026-12-16');
  });
});
