/**
 * ACAD-6.B05 (#1261.5) — dismissed sibling suggestions: the key, refusals,
 * the repeat and the role table. Storage is proven over DynamoDB Local
 * (sibling-dismissals.integration.spec.ts).
 */
import { createSiblingDismissalSchema } from '@aibrains/shared-types';
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { DataScopeService } from '../common/services/data-scope.service';
import { FamiliesStaffOnlyGuard } from './families-staff-only.guard';
import { SiblingDismissalsController } from './sibling-dismissals.controller';
import { SiblingDismissalsService } from './sibling-dismissals';

const A = 'aaaaaaaa-0000-4000-8000-000000000002';
const B = 'aaaaaaaa-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'office-1', jwtToken: 'j', role: 'User' } as any;

describe('createSiblingDismissalSchema', () => {
  it('names 2 to 10 student ids', () => {
    expect(createSiblingDismissalSchema.safeParse({ studentIds: [A, B] }).success).toBe(true);
    expect(createSiblingDismissalSchema.safeParse({ studentIds: [A] }).success).toBe(false);
    expect(createSiblingDismissalSchema.safeParse({ studentIds: [A, 'x'] }).success).toBe(false);
  });
});

describe('SiblingDismissalsService.dismiss', () => {
  function build(students: any[], putError?: Error, existing?: unknown) {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      batchGetItems: jest.fn().mockResolvedValue(students),
      putItem: putError ? jest.fn().mockRejectedValue(putError) : jest.fn().mockResolvedValue(undefined),
      getItem: jest.fn().mockResolvedValue(existing),
    };
    return { svc: new SiblingDismissalsService(ddb), ddb };
  }
  const at = (id: string, over: Record<string, unknown> = {}) => ({ studentId: id, primarySchoolId: SCHOOL, ...over });

  it('stores the sorted pair as the Families tab key, with who and when, once', async () => {
    const { svc, ddb } = build([at(A), at(B)]);
    const res = await svc.dismiss(SCHOOL, { studentIds: [A, B] }, ctx);
    expect(res).toMatchObject({ key: `${B},${A}`, studentIds: [B, A], dismissedBy: 'office-1' });
    expect(ddb.putItem.mock.calls[0][1]).toMatchObject({ entityKey: `SIBLING_DISMISSAL#${SCHOOL}#${B},${A}`, entityType: 'SIBLING_DISMISSAL' });
    expect(ddb.putItem.mock.calls[0][2]).toBe('attribute_not_exists(entityKey)');
  });

  it('a repeat returns the first dismissal', async () => {
    const first = { key: `${B},${A}`, studentIds: [B, A], dismissedBy: 'office-0', dismissedAt: '2026-11-01T00:00:00.000Z' };
    const err = Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
    expect(await build([at(A), at(B)], err, first).svc.dismiss(SCHOOL, { studentIds: [A, B] }, ctx)).toEqual(first);
  });

  it('one student named twice, another school\'s student or a merged record is refused', async () => {
    const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);
    expect(await code(build([at(A)]).svc.dismiss(SCHOOL, { studentIds: [A, A] }, ctx))).toBe('SIBLING_DISMISSAL_NEEDS_TWO');
    expect(await code(build([at(A), at(B, { primarySchoolId: 'other' })]).svc.dismiss(SCHOOL, { studentIds: [A, B] }, ctx))).toBe('STUDENT_NOT_FOUND');
    expect(await code(build([at(A), at(B, { mergedIntoStudentId: A })]).svc.dismiss(SCHOOL, { studentIds: [A, B] }, ctx))).toBe('STUDENT_NOT_FOUND');
  });
});

describe('sibling-dismissals role table', () => {
  const harness = () => createAccessHarness({
    service: 'academics',
    guards: new Map([[FamiliesStaffOnlyGuard, (_r, identity) => new FamiliesStaffOnlyGuard(identity, new DataScopeService(identity, {} as never))]]),
  });
  const allowed = (out: Record<string, unknown>) => PERSONAS.filter((p) => out[p] === 'allow').sort();

  it('dismissing needs students:edit (TenantAdmin, Principal, VicePrincipal); reading is the family staff leaders', async () => {
    const post = await roleTable(harness(), { controller: SiblingDismissalsController, handler: SiblingDismissalsController.prototype.dismiss, params: { schoolId: SCHOOL }, body: { studentIds: [A, B] } }, async () => undefined);
    const get = await roleTable(harness(), { controller: SiblingDismissalsController, handler: SiblingDismissalsController.prototype.list, params: { schoolId: SCHOOL } }, async () => undefined);
    expect(allowed(post)).toEqual(['Principal', 'TenantAdmin', 'VicePrincipal']);
    expect(allowed(get)).toEqual(['Accountant', 'Principal', 'Staff', 'TenantAdmin', 'VicePrincipal']);
  });
});
