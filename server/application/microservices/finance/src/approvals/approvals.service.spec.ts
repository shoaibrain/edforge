import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { financeApprovalsResponseSchema } from '@aibrains/shared-types';
import { encodeKey } from '@app/common-utils';
import { ApprovalsService, APPROVALS_PER_KIND } from './approvals.service';
import type { RequestContext } from '../common/entities/base.entity';

const SCHOOL = 'school-1';
const ctx = (over: Partial<RequestContext> = {}): RequestContext =>
  ({ userId: 'u-approver', tenantId: 't-1', email: 'a@example.com', role: 'Teacher', jwtToken: 'jwt', ...over }) as RequestContext;

const refund = (id: string, over: Record<string, unknown> = {}) => ({
  entityType: 'REFUND_REQUEST', refundId: id, schoolId: SCHOOL, studentId: `stu-${id}`, paymentId: 'p', invoiceId: 'i',
  amount: 1500, currency: 'NPR', reason: 'Paid twice', requestedBy: 'u-clerk', requestedAt: `2026-12-0${id.length}T00:00:00Z`,
  status: 'pending_approval', ...over,
});
const agreement = (id: string, over: Record<string, unknown> = {}) => ({
  entityType: 'AGREEMENT', agreementId: id, schoolId: SCHOOL, title: 'Sibling plan', studentIds: ['s1', 's2'], currency: 'NPR',
  createdBy: 'u-clerk', createdAt: '2026-12-01T00:00:00Z', status: 'draft', isActive: true, ...over,
});

function setup(
  rows: { refunds?: unknown[]; agreements?: unknown[]; refundsHasMore?: boolean },
  roles: string[] = [],
  grants: string[] = ['approve', 'manage'],
) {
  const queryGSI = jest.fn<any>(async (_c: unknown, _i: string, _pk: string, sk: string) => {
    if (sk.startsWith('REFUND#pending_approval#')) return { items: rows.refunds ?? [], hasMore: !!rows.refundsHasMore, lastEvaluatedKey: rows.refundsHasMore ? encodeKey({ tenantId: 't-1', entityKey: 'REFUND#x', gsi1pk: 'TENANT#t-1#SCHOOL#school-1', gsi1sk: 'REFUND#pending_approval#z' }) : undefined };
    if (sk.startsWith('AGREEMENT#draft#')) return { items: rows.agreements ?? [], hasMore: false };
    throw new Error(`unexpected sk ${sk}`);
  });
  const ddb = { getClient: jest.fn<any>().mockResolvedValue({}), queryGSI };
  const identity = {
    getSchoolRoles: jest.fn<any>().mockResolvedValue(roles),
    checkPermission: jest.fn<any>(async (_u: string, _r: string, action: string) => ({ allowed: grants.includes(action) })),
  };
  return { svc: new ApprovalsService(ddb as never, identity as never), queryGSI, identity };
}

describe('ApprovalsService.waiting (#2200 decision 4)', () => {
  const env = process.env.BILLING_AGREEMENTS_ENABLED;
  beforeEach(() => { delete process.env.BILLING_AGREEMENTS_ENABLED; });
  afterEach(() => { if (env === undefined) delete process.env.BILLING_AGREEMENTS_ENABLED; else process.env.BILLING_AGREEMENTS_ENABLED = env; });

  it('lists pending refunds and draft agreements in one shape, oldest first, with each kind\'s own routes', async () => {
    const { svc } = setup({ refunds: [refund('r22')], agreements: [agreement('a1')] }, ['Principal']);
    const out = await svc.waiting(SCHOOL, ctx());
    expect(financeApprovalsResponseSchema.parse(out)).toEqual(out);
    expect(out.kinds).toEqual(['refund', 'agreement']);
    expect(out.counts).toEqual({ refund: 1, agreement: 1 });
    expect(out.truncated).toBe(false);
    expect(out.items.map((i) => [i.kind, i.id])).toEqual([['agreement', 'a1'], ['refund', 'r22']]);
    expect(out.items[1]).toMatchObject({
      summary: 'Paid twice', studentIds: ['stu-r22'], amount: 1500, currency: 'NPR', canApprove: true, canDecline: true,
      approve: { method: 'POST', path: '/finance/schools/school-1/refunds/r22/approve' },
      decline: { method: 'POST', path: '/finance/schools/school-1/refunds/r22/reject' },
    });
    expect(out.items[0]).toMatchObject({
      summary: 'Sibling plan', studentIds: ['s1', 's2'], canApprove: true, canDecline: true,
      approve: { method: 'POST', path: '/finance/schools/school-1/agreements/a1/activate' },
      decline: { method: 'POST', path: '/finance/schools/school-1/agreements/a1/cancel' },
    });
    expect(out.items[0]).not.toHaveProperty('amount');
  });

  it('the requester cannot approve their own refund; a non-approver can decline but not activate an agreement', async () => {
    const { svc } = setup({ refunds: [refund('r1', { requestedBy: 'u-me' })], agreements: [agreement('a1')] }, ['Accountant']);
    const out = await svc.waiting(SCHOOL, ctx({ userId: 'u-me' }));
    expect(out.items.map((i) => [i.kind, i.canApprove, i.canDecline])).toEqual([['agreement', false, true], ['refund', false, true]]);
  });

  it('finance staff without billing:approve or billing:manage can neither approve nor decline', async () => {
    const { svc, identity } = setup({ refunds: [refund('r1')], agreements: [agreement('a1')] }, ['Principal'], ['view', 'create', 'edit']);
    const out = await svc.waiting(SCHOOL, ctx({ role: 'VicePrincipal' }));
    expect(out.items.map((i) => [i.kind, i.canApprove, i.canDecline])).toEqual([['agreement', false, false], ['refund', false, false]]);
    expect(identity.checkPermission).toHaveBeenCalledWith('u-approver', 'billing', 'approve', SCHOOL, expect.anything());
    expect(identity.checkPermission).toHaveBeenCalledWith('u-approver', 'billing', 'manage', SCHOOL, expect.anything());
  });

  it('an identity failure on the school roles reads as not approvable, never fails the read', async () => {
    const { svc, identity } = setup({ agreements: [agreement('a1')] });
    identity.getSchoolRoles.mockRejectedValue(new Error('identity down'));
    const out = await svc.waiting(SCHOOL, ctx());
    expect(out.items[0]).toMatchObject({ canApprove: false, canDecline: true });
  });

  it('makes no permission calls when nothing waits', async () => {
    const { svc, identity } = setup({});
    expect((await svc.waiting(SCHOOL, ctx())).items).toEqual([]);
    expect(identity.checkPermission).not.toHaveBeenCalled();
    expect(identity.getSchoolRoles).not.toHaveBeenCalled();
  });

  it('a TenantAdmin decides agreements without a role lookup', async () => {
    const { svc, identity } = setup({ agreements: [agreement('a1')] });
    const out = await svc.waiting(SCHOOL, ctx({ role: 'TenantAdmin' }));
    expect(out.items[0].canApprove).toBe(true);
    expect(identity.getSchoolRoles).not.toHaveBeenCalled();
  });

  it('reads only its own school\'s tenant-scoped partition and drops rows of another school, status or a deleted draft', async () => {
    const { svc, queryGSI } = setup({
      refunds: [refund('r1'), refund('r2', { schoolId: 'other' }), refund('r3', { status: 'approved' })],
      agreements: [agreement('a1', { isActive: false }), agreement('a2', { schoolId: 'other' }), agreement('a3')],
    }, ['Principal']);
    const out = await svc.waiting(SCHOOL, ctx());
    expect(out.items.map((i) => i.id).sort()).toEqual(['a3', 'r1']);
    for (const call of queryGSI.mock.calls) expect(call[2]).toBe('TENANT#t-1#SCHOOL#school-1');
  });

  it('leaves agreements out while billing agreements are switched off', async () => {
    process.env.BILLING_AGREEMENTS_ENABLED = 'false';
    const { svc, queryGSI, identity } = setup({ refunds: [refund('r1')], agreements: [agreement('a1')] });
    const out = await svc.waiting(SCHOOL, ctx());
    expect(out.kinds).toEqual(['refund']);
    expect(out.counts).toEqual({ refund: 1 });
    expect(queryGSI.mock.calls.every((c) => String(c[3]).startsWith('REFUND#'))).toBe(true);
    expect(identity.getSchoolRoles).not.toHaveBeenCalled();
  });

  it('says truncated when a kind has more than one read returns', async () => {
    const many = Array.from({ length: APPROVALS_PER_KIND }, (_, n) => refund(`r${n}`));
    const { svc } = setup({ refunds: many, refundsHasMore: true });
    const out = await svc.waiting(SCHOOL, ctx());
    expect(out.counts.refund).toBe(APPROVALS_PER_KIND);
    expect(out.truncated).toBe(true);
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
