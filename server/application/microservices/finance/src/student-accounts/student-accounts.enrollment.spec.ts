import { BadRequestException } from '@nestjs/common';
import { StudentAccountsService, isEnrolled } from './student-accounts.service';
import { StudentAccountsController, parseEnrollmentFilter } from './student-accounts.controller';
import { clearAccountNamesCache } from '../common/search/finance-search';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import type { StudentDirectoryEntry } from '../common/services/identity-client.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const ctx = { tenantId: TENANT, userId: 'user-1', role: 'TenantAdmin', jwtToken: 'jwt' } as any;

function account(studentId: string, name: string, overrides: Partial<BillingAccountEntity> = {}): BillingAccountEntity {
  return {
    tenantId: TENANT,
    entityKey: `BILLING_ACCOUNT#${SCHOOL}#${studentId}`,
    entityType: 'BILLING_ACCOUNT',
    accountId: `acc-${studentId}`,
    studentId,
    schoolId: SCHOOL,
    studentName: name,
    balance: 100,
    totalPaid: 50,
    lastPaymentDate: null,
    gsi1pk: `TENANT#${TENANT}#SCHOOL#${SCHOOL}`,
    gsi1sk: `BILLING_ACCOUNT#${name}`,
    createdAt: '2026-04-14T00:00:00Z',
    createdBy: 'u',
    updatedAt: '2026-04-14T00:00:00Z',
    updatedBy: 'u',
    version: 1,
    ...overrides,
  } as BillingAccountEntity;
}

const ACCOUNTS = [
  account('stu-active', 'ASHA RAI'),
  account('stu-graduated', 'BINA RAI', { balance: 0, totalPaid: 900 }),
  account('stu-unlisted', 'CHIRAG RAI', { balance: 300 }),
];
const DIRECTORY = new Map<string, StudentDirectoryEntry>([
  ['stu-active', { fullName: 'Asha Rai', status: 'active' }],
  ['stu-graduated', { fullName: 'Bina Rai', status: 'graduated' }],
]);

function build() {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => ACCOUNTS.find((a) => a.entityKey.endsWith(key.split('#').pop()!)) ?? null),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) =>
      ACCOUNTS.filter((a) => keys.some((k) => k.entityKey.endsWith(a.studentId)))),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string, _op?: string, _filter?: string) =>
      ({ items: sk === 'BILLING_ACCOUNT' ? ACCOUNTS : [], hasMore: false })),
  };
  const identity = {
    getStudentDirectoryBySchool: jest.fn().mockResolvedValue(DIRECTORY),
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
  };
  return { service: new StudentAccountsService(ddb as any, identity as any), ddb };
}

beforeEach(() => clearAccountNamesCache());

describe('isEnrolled', () => {
  it('only a student the roster has as active', () => {
    expect(isEnrolled(DIRECTORY, 'stu-active')).toBe(true);
    expect(isEnrolled(DIRECTORY, 'stu-graduated')).toBe(false);
    expect(isEnrolled(DIRECTORY, 'stu-unlisted')).toBe(false);
  });
});

describe('StudentAccountsService — studentStatus and enrollment=active', () => {
  it('list items carry the roster status, absent for a student not in it', async () => {
    const { service } = build();
    const res = await service.list(SCHOOL, ctx);
    expect(res.items.map((a) => [a.studentId, a.studentStatus])).toEqual([
      ['stu-active', 'active'], ['stu-graduated', 'graduated'], ['stu-unlisted', undefined],
    ]);
    expect(res.items[2]).not.toHaveProperty('studentStatus');
  });

  it('the default list keeps only enrolled students, read through to fill the page', async () => {
    const { service, ddb } = build();
    const res = await service.list(SCHOOL, ctx, { enrollment: 'active', limit: 10 });
    expect(res.items.map((a) => a.studentId)).toEqual(['stu-active']);
    expect(res.hasMore).toBe(false);
    const accountRead = ddb.queryGSI.mock.calls.find((c) => c[3] === 'BILLING_ACCOUNT')!;
    expect(accountRead[5]).toBeUndefined();
  });

  it('the student lookup and the search leave out a student who is not enrolled', async () => {
    const { service } = build();
    expect((await service.list(SCHOOL, ctx, { studentId: 'stu-graduated', enrollment: 'active' })).items).toEqual([]);
    expect((await service.list(SCHOOL, ctx, { studentId: 'stu-active', enrollment: 'active' })).items).toHaveLength(1);

    const all = await service.list(SCHOOL, ctx, { search: 'rai' });
    const enrolled = await service.list(SCHOOL, ctx, { search: 'rai', enrollment: 'active' });
    expect(all.items.map((a) => a.studentId).sort()).toEqual(['stu-active', 'stu-graduated', 'stu-unlisted']);
    expect(enrolled.items.map((a) => a.studentId)).toEqual(['stu-active']);
  });

  it('the summary counts enrolled students only', async () => {
    const { service } = build();
    await expect(service.getSummary(SCHOOL, ctx)).resolves.toMatchObject({
      totalAccounts: 3, accountsWithBalance: 2, accountsFullyPaid: 1, totalOutstanding: 400, totalPaid: 1000,
    });
    await expect(service.getSummary(SCHOOL, ctx, { enrollment: 'active' })).resolves.toMatchObject({
      totalAccounts: 1, accountsWithBalance: 1, accountsFullyPaid: 0, totalOutstanding: 100, totalPaid: 50, truncated: false,
    });
  });
});

describe('enrollment query parameter', () => {
  const req = { headers: { authorization: 'Bearer jwt' } } as any;
  const tenant = { userId: 'user-1', tenantId: TENANT, email: '', globalRole: 'TenantAdmin' };

  it('absent or active; anything else is a 400 INVALID_ENROLLMENT_FILTER', () => {
    expect(parseEnrollmentFilter(undefined)).toBeUndefined();
    expect(parseEnrollmentFilter('')).toBeUndefined();
    expect(parseEnrollmentFilter('active')).toBe('active');
    for (const bad of ['all', 'Active', ['active']]) {
      try {
        parseEnrollmentFilter(bad);
        throw new Error('expected a 400');
      } catch (err) {
        expect(err).toBeInstanceOf(BadRequestException);
        expect(((err as BadRequestException).getResponse() as { code: string }).code).toBe('INVALID_ENROLLMENT_FILTER');
      }
    }
  });

  it('reaches the list and the summary', async () => {
    const service = { list: jest.fn().mockResolvedValue({ items: [] }), getSummary: jest.fn().mockResolvedValue({}) };
    const controller = new StudentAccountsController(service as any, {} as any, {} as any);

    await controller.list(SCHOOL, '', '', '', '', tenant, req, undefined, 'active');
    await controller.summary(SCHOOL, tenant, req, 'active');
    await expect(controller.summary(SCHOOL, tenant, req, 'enrolled')).rejects.toBeInstanceOf(BadRequestException);

    expect(service.list.mock.calls[0][2]).toMatchObject({ enrollment: 'active' });
    expect(service.getSummary.mock.calls[0][2]).toEqual({ enrollment: 'active' });
    expect(service.getSummary).toHaveBeenCalledTimes(1);
  });
});
