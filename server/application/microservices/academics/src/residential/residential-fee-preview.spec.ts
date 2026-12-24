/**
 * #2391 — a boarder's hostel fee preview for one billing period: who may ask,
 * the switches, and finance's answers passed through (never a guessed figure).
 */
import 'reflect-metadata';
import { hostelFeePreviewQuerySchema, updateResidenceSchema } from '@aibrains/shared-types';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { RESIDENCE_WARDEN_ACCESS_KEY } from '../common/decorators/residence-warden-access.decorator';
import { ResidentialController } from './residential.controller';
import { ResidentialFeesService } from './residential-fees.service';
import { ROOM_A, S1, S2, SCHOOL, build, code, ctx, flags, setUp } from './residential.test-kit';

const WARDEN = 'staff-warden-1';
const query = { academicYear: '2083', billingPeriod: 'January 2027' };
const answer = { studentId: S1, academicYear: '2083', billingPeriod: 'January 2027', currency: 'NPR', items: [], total: 0 };

afterEach(() => { delete process.env.CORE_FLAGS_JSON; delete process.env.INTERNAL_API_KEY; });

async function boarding(flagsOn: Record<string, string> = {}) {
  flags({ acadResidential: 'on', acadHostelFees: 'on', acadWardens: 'on', ...flagsOn });
  const t = build();
  (t.fees as any).preview = jest.fn().mockResolvedValue(answer);
  const mine = await setUp(t.svc, ['female']);
  const other = (await t.svc.createResidence(SCHOOL, { name: 'Boys Hostel', restrictedTo: ['male'] }, ctx)).residenceId;
  await t.svc.saveRoom(SCHOOL, other, ROOM_A, { name: '201', beds: ['A'], status: 'available' }, ctx);
  await t.svc.updateResidence(SCHOOL, mine, updateResidenceSchema.parse({ wardenStaffIds: [WARDEN] }), ctx);
  await t.svc.start(SCHOOL, { studentId: S1, residenceId: mine, roomId: ROOM_A, bed: 'A', startDate: '2026-04-01' }, ctx);
  await t.svc.start(SCHOOL, { studentId: S2, residenceId: other, roomId: ROOM_A, bed: 'A', startDate: '2026-04-01' }, ctx);
  const asWarden = () => {
    t.scope.resolveScope.mockResolvedValue({ type: 'section', schoolId: SCHOOL, role: 'Teacher', sectionIds: [], studentIds: [] });
    t.identity.getUserRole.mockResolvedValue({ role: 'Teacher', staffId: WARDEN });
  };
  return { ...t, asWarden, preview: (t.fees as any).preview as jest.Mock };
}

describe('hostel fee preview route', () => {
  it('asks for students:view and lets a warden through to the service', () => {
    const handler = ResidentialController.prototype.hostelFeePreview;
    expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toEqual({ resource: 'students', action: 'view' });
    expect(Reflect.getMetadata(RESIDENCE_WARDEN_ACCESS_KEY, handler)).toBe(true);
    expect(hostelFeePreviewQuerySchema.safeParse({ academicYear: '2083' }).success).toBe(false);
  });

  it('the administration previews any student; finance gets the school, student and period', async () => {
    const t = await boarding();
    expect(await t.svc.hostelFeePreview(SCHOOL, S2, query, ctx)).toEqual(answer);
    expect(t.preview).toHaveBeenCalledWith(SCHOOL, S2, query, ctx);
  });

  it('a warden previews a boarder of their residence, and nobody else', async () => {
    const t = await boarding();
    t.asWarden();
    expect(await code(t.svc.hostelFeePreview(SCHOOL, S1, query, ctx))).toBe('ok');
    expect(await code(t.svc.hostelFeePreview(SCHOOL, S2, query, ctx))).toBe('NOT_YOUR_RESIDENCE');
    expect(t.preview).toHaveBeenCalledTimes(1);
  });

  it('a teacher who keeps no residence is refused', async () => {
    const t = await boarding({ acadWardens: 'off' });
    t.asWarden();
    expect(await code(t.svc.hostelFeePreview(SCHOOL, S1, query, ctx))).toBe('RESIDENTIAL_FORBIDDEN');
  });

  it('the switches: residential off, then hostel fees off', async () => {
    const t = await boarding();
    flags({ acadResidential: 'off' });
    expect(await code(t.svc.hostelFeePreview(SCHOOL, S1, query, ctx))).toBe('RESIDENTIAL_DISABLED');
    flags({ acadResidential: 'on', acadHostelFees: 'off' });
    expect(await code(t.svc.hostelFeePreview(SCHOOL, S1, query, ctx))).toBe('HOSTEL_FEES_DISABLED');
    expect(t.preview).not.toHaveBeenCalled();
  });
});

describe('ResidentialFeesService.preview', () => {
  const svc = (post: jest.Mock) => {
    const s = new ResidentialFeesService({} as any);
    (s as any).webhooks = { post };
    return s;
  };

  it('returns finance\'s figures', async () => {
    process.env.INTERNAL_API_KEY = 'k';
    const post = jest.fn().mockResolvedValue({ data: answer });
    expect(await svc(post).preview(SCHOOL, S1, query, ctx)).toEqual(answer);
    expect(post).toHaveBeenCalledWith('hostel-fee-preview', { schoolId: SCHOOL, studentId: S1, ...query }, ctx);
  });

  it('passes finance\'s refusals through and turns every other failure into a 503', async () => {
    expect(await code(svc(jest.fn()).preview(SCHOOL, S1, query, ctx))).toBe('HOSTEL_FEE_PREVIEW_UNAVAILABLE');
    process.env.INTERNAL_API_KEY = 'k';
    const fails = (response: unknown) => svc(jest.fn().mockRejectedValue({ response })).preview(SCHOOL, S1, query, ctx);
    expect(await code(fails({ status: 409, data: { code: 'HOSTEL_PRORATION_DISABLED' } }))).toBe('HOSTEL_PRORATION_DISABLED');
    expect(await code(fails({ status: 422, data: { code: 'BILLING_PERIOD_UNKNOWN' } }))).toBe('BILLING_PERIOD_UNKNOWN');
    expect(await code(fails({ status: 400, data: {} }))).toBe('HOSTEL_FEE_PREVIEW_INVALID');
    expect(await code(fails({ status: 503, data: { code: 'PRO_RATE_LOOKUP_UNAVAILABLE' } }))).toBe('HOSTEL_FEE_PREVIEW_UNAVAILABLE');
    expect(await code(fails({ status: 409, data: { code: 'SOMETHING_ELSE' } }))).toBe('HOSTEL_FEE_PREVIEW_UNAVAILABLE');
    expect(await code(svc(jest.fn().mockRejectedValue(new Error('timeout of 10000ms exceeded'))).preview(SCHOOL, S1, query, ctx))).toBe('HOSTEL_FEE_PREVIEW_UNAVAILABLE');
  });
});
