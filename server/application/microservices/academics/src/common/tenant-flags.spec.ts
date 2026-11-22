/**
 * The per-tenant override of the acad* flags reaches the helpers that read
 * them with the verified tenant: the token user in the strict-body
 * interceptor, the request context in the section and term locks, and each
 * outbox item in the letter re-derive worker. A JWT for tenant B with the
 * x-tenant-id header set to tenant A never gets A's override.
 */
import { BadRequestException } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { z } from 'zod';
import { newOutboxItem, tenantFlagKey } from '@app/common-utils';
import * as academicFlags from '@app/common-utils/academic-flags';
import { StrictBodyInterceptor } from './dto/strict-body';
import { assertCourseOpen, assertSectionOpen, assertSectionTermOpen, assertTermOpen, sectionLockEnforced } from './section-state';
import { GradeLetterRederiver, REDERIVE_GRADE_LETTERS } from '../grades/letter-rederive';
import type { RequestContext } from './entities/base.entity';

const TENANT_A = '11111111-aaaa-4aaa-8aaa-111111111111';
const TENANT_B = '22222222-bbbb-4bbb-8bbb-222222222222';
const SCHOOL = 'school-1';
const ctx = (tenantId: string) => ({ tenantId, userId: 'u1', jwtToken: 'jwt', email: 'op@school.test', role: 'User' }) as RequestContext;
const onFor = (tenantId: string, keys: string[], mode = 'enforce') => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: Object.fromEntries(keys.map((k) => [tenantFlagKey(k as never, tenantId), mode])) });
};
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);

let read: jest.SpyInstance;
beforeEach(() => {
  read = jest.spyOn(academicFlags, 'academicFlag');
  jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => {
  delete process.env.CORE_FLAGS_JSON;
  jest.restoreAllMocks();
});

describe('strict-body interceptor: the tenant comes from the verified token', () => {
  const schema = z.object({ name: z.string() });
  const run = (req: Record<string, unknown>) => {
    const context = { switchToHttp: () => ({ getRequest: () => req }) } as never;
    const handled = jest.fn(() => of('handled'));
    return { result: lastValueFrom(new StrictBodyInterceptor(schema, 'test.route').intercept(context, { handle: handled })), handled };
  };

  it('reads acadStrictDtos for req.user.tenantId', async () => {
    onFor(TENANT_A, ['acadStrictDtos']);
    const { result } = run({ body: { name: 'n', extra: 1 }, user: { tenantId: TENANT_A } });
    await expect(result).rejects.toBeInstanceOf(BadRequestException);
    expect(read).toHaveBeenCalledWith('acadStrictDtos', TENANT_A);
  });

  it('a JWT for tenant B with the header set to tenant A does not get A\'s override', async () => {
    onFor(TENANT_A, ['acadStrictDtos']);
    const { result, handled } = run({ body: { name: 'n', extra: 1 }, user: { tenantId: TENANT_B }, tenantId: TENANT_A, headers: { 'x-tenant-id': TENANT_A } });
    await expect(result).resolves.toBe('handled');
    expect(handled).toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith('acadStrictDtos', TENANT_B);
    expect(read).not.toHaveBeenCalledWith('acadStrictDtos', TENANT_A);
  });

  it('with no user it reads the global value only', async () => {
    onFor(TENANT_A, ['acadStrictDtos']);
    const { result } = run({ body: { name: 'n', extra: 1 }, tenantId: TENANT_A, headers: { 'x-tenant-id': TENANT_A } });
    await expect(result).resolves.toBe('handled');
    expect(read).toHaveBeenCalledWith('acadStrictDtos', undefined);
  });
});

describe('section and term locks: the tenant comes from the request context', () => {
  const closed = { sectionId: 'sec-closed', schoolId: SCHOOL, status: 'closed', courseId: 'course-1', termId: 'term-1' };
  const db = {
    getClient: async () => ({}),
    getItem: async () => closed,
    queryGSI: async () => ({ items: [{ gradeId: 'g1', isFinal: true }], lastEvaluatedKey: undefined }),
  } as never;

  it('assertSectionOpen refuses a closed classroom only for the tenant whose key is on', async () => {
    onFor(TENANT_A, ['acadSectionClosedLock']);
    expect(await code(assertSectionOpen(db, ctx(TENANT_A), SCHOOL, 'sec-closed', 'r'))).toBe('SECTION_CLOSED');
    expect(await code(assertSectionOpen(db, ctx(TENANT_B), SCHOOL, 'sec-closed', 'r'))).toBe('ok');
    expect(read.mock.calls).toEqual([['acadSectionClosedLock', TENANT_A], ['acadSectionClosedLock', TENANT_B]]);
  });

  it('sectionLockEnforced forwards its tenant', async () => {
    onFor(TENANT_A, ['acadSectionClosedLock']);
    await expect(sectionLockEnforced(TENANT_A)).resolves.toBe(true);
    await expect(sectionLockEnforced(TENANT_B)).resolves.toBe(false);
    expect(read.mock.calls).toEqual([['acadSectionClosedLock', TENANT_A], ['acadSectionClosedLock', TENANT_B]]);
  });

  it('the term and course locks read acadTermCourseLock for the context\'s tenant', async () => {
    onFor(TENANT_A, ['acadTermCourseLock']);
    const archived = { courseId: 'course-1', archived: true };
    expect(await code(assertCourseOpen(archived, 'r', TENANT_A))).toBe('COURSE_ARCHIVED');
    expect(await code(assertCourseOpen(archived, 'r', TENANT_B))).toBe('ok');
    expect(await code(assertTermOpen(db, ctx(TENANT_A), SCHOOL, 'sec-closed', 'course-1', 'term-1', 'r'))).toBe('TERM_FINALIZED');
    expect(await code(assertTermOpen(db, ctx(TENANT_B), SCHOOL, 'sec-closed', 'course-1', 'term-1', 'r'))).toBe('ok');
    expect(await code(assertSectionTermOpen(db, ctx(TENANT_A), SCHOOL, 'sec-closed', 'r'))).toBe('TERM_FINALIZED');
    expect(await code(assertSectionTermOpen(db, ctx(TENANT_B), SCHOOL, 'sec-closed', 'r'))).toBe('ok');
    expect(read.mock.calls.map((c) => c[1])).toEqual([TENANT_A, TENANT_B, TENANT_A, TENANT_B, TENANT_A, TENANT_A, TENANT_B]);
  });
});

describe('letter re-derive worker: each item is read with its own tenant', () => {
  it('a warn key for tenant A runs A\'s item and leaves B\'s at off', async () => {
    onFor(TENANT_A, ['acadRederiveLetters'], 'warn');
    const ddb = { getClientForJob: jest.fn(async () => ({})), getItem: jest.fn(async () => null), getTableName: () => 'academics' } as never;
    const worker = new GradeLetterRederiver(ddb);
    const payload = { schoolId: SCHOOL, policyId: 'policy-1' };
    const a = await worker.handle(newOutboxItem(TENANT_A, REDERIVE_GRADE_LETTERS, payload));
    const b = await worker.handle(newOutboxItem(TENANT_B, REDERIVE_GRADE_LETTERS, payload));
    expect(a).toEqual({ mode: 'warn', checked: 0, changed: 0, skipped: 'policy-not-default' });
    expect(b).toEqual({ mode: 'off', checked: 0, changed: 0 });
    expect(read.mock.calls).toEqual([['acadRederiveLetters', TENANT_A], ['acadRederiveLetters', TENANT_B]]);
  });
});
