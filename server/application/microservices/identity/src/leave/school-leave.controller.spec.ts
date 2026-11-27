import { ForbiddenException } from '@nestjs/common';
import { ZodValidationPipe } from 'nestjs-zod';
import { SchoolLeaveController, SchoolLeaveQueryDtoZ, schoolLeaveQuerySchema } from './leave.controller';

const tenant = { userId: 'u', tenantId: 't', email: 'e', globalRole: 'User', username: 'e' } as any;
const req = { headers: { authorization: 'Bearer jwt' } } as any;
const range = { from: '2026-11-16', to: '2026-12-15' };

function build(lead: string[]) {
  const leaveService = { listSchoolLeave: jest.fn().mockResolvedValue({ items: [], truncated: false }) };
  const scope = { leadSchools: jest.fn().mockResolvedValue(new Set(lead)) };
  return { ctrl: new SchoolLeaveController(leaveService as any, scope as any), leaveService, scope };
}

describe('SchoolLeaveController', () => {
  it('lets a principal of the school read its leave', async () => {
    const { ctrl, leaveService } = build(['sch']);
    await expect(ctrl.listSchoolLeave('sch', range, tenant, req)).resolves.toEqual({ items: [], truncated: false });
    expect(leaveService.listSchoolLeave).toHaveBeenCalledWith('sch', range, expect.objectContaining({ tenantId: 't', jwtToken: 'jwt' }));
  });

  it('refuses staff who do not lead the school', async () => {
    const { ctrl, leaveService } = build(['other']);
    await expect(ctrl.listSchoolLeave('sch', range, tenant, req)).rejects.toBeInstanceOf(ForbiddenException);
    expect(leaveService.listSchoolLeave).not.toHaveBeenCalled();
  });

  it('lets a TenantAdmin through without a role lookup', async () => {
    const { ctrl, scope } = build([]);
    await ctrl.listSchoolLeave('sch', range, { ...tenant, globalRole: 'TenantAdmin' }, req);
    expect(scope.leadSchools).not.toHaveBeenCalled();
  });
});

describe('schoolLeaveQuerySchema', () => {
  it('accepts a month and a status', () => {
    expect(schoolLeaveQuerySchema.safeParse({ ...range, status: 'pending' }).success).toBe(true);
  });
  it.each([
    [{ from: '2026-12-15', to: '2026-11-16' }],
    [{ from: '2026-01-01', to: '2027-03-01' }],
    [{ from: '16-11-2026', to: '2026-12-15' }],
    [{ ...range, status: 'maybe' }],
  ])('rejects %j', (q) => {
    expect(schoolLeaveQuerySchema.safeParse(q).success).toBe(false);
  });

  it('is enforced on the query by the global pipe, so the controller takes it as parsed', () => {
    const pipe = new ZodValidationPipe();
    const meta = { type: 'query' as const, metatype: SchoolLeaveQueryDtoZ };
    expect(pipe.transform(range, meta)).toEqual(range);
    expect(() => pipe.transform({ from: '2026-12-15', to: '2026-11-16' }, meta)).toThrow();
  });
});
