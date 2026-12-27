import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';

const SCHOOL = '22222222-2222-4222-8222-222222222222';
const req = { headers: { authorization: 'Bearer jwt' } } as any;
const tenant = { userId: 'user-1', tenantId: 'tenant-1', email: '', globalRole: 'TenantAdmin' };

function build() {
  const paymentsService = {
    listBySchool: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    listBySchoolAndGrade: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    listByStudents: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const familyBilling = {
    resolveFamilyMembersOrThrow: jest.fn(async (_s: string, familyId: string) => {
      if (familyId !== 'family-1') throw new NotFoundException({ code: 'FAMILY_NOT_FOUND' });
      return { family: { id: 'family-1', name: 'Rai' }, members: [{ studentId: 'stu-a' }, { studentId: 'stu-b' }] };
    }),
  };
  const controller = new PaymentsController(
    paymentsService as any, {} as any, {} as any, {} as any, new JobsDispatcherService({}), {} as any, familyBilling as any, {} as any,
    {} as any,
  );
  const list = (q: Record<string, string | undefined>) => controller.listSchoolPayments(
    SCHOOL, q.status as string, q.gateway as string, q.gradeLevel as string, q.limit as string, q.cursor as string,
    tenant, req, q.search, q.studentId, q.familyId,
  );
  return { list, paymentsService, familyBilling };
}

describe('PaymentsController.listSchoolPayments — by student or family', () => {
  it('a student or a family reads their payments with the list filters', async () => {
    const { list, paymentsService } = build();
    await list({ studentId: 'stu-a', status: 'completed', gradeLevel: '4', limit: '20', cursor: 'c' });
    await list({ familyId: 'family-1', gateway: 'cash' });

    expect(paymentsService.listByStudents.mock.calls[0]).toEqual([
      SCHOOL, ['stu-a'], expect.anything(), { status: 'completed', gateway: undefined, gradeLevel: '4', limit: 20, cursor: 'c' },
    ]);
    expect(paymentsService.listByStudents.mock.calls[1][1]).toEqual(['stu-a', 'stu-b']);
    expect(paymentsService.listByStudents.mock.calls[1][3]).toMatchObject({ gateway: 'cash', limit: undefined });
    expect(paymentsService.listBySchool).not.toHaveBeenCalled();
  });

  it('more than one of studentId, familyId and search is a 400 PAYMENT_FILTER_CONFLICT', async () => {
    const { list, paymentsService, familyBilling } = build();
    for (const q of [{ studentId: 'stu-a', familyId: 'family-1' }, { studentId: 'stu-a', search: 'rai' }, { familyId: 'family-1', search: 'RCP-1' }]) {
      const err = await list(q).catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse().code).toBe('PAYMENT_FILTER_CONFLICT');
    }
    expect(familyBilling.resolveFamilyMembersOrThrow).not.toHaveBeenCalled();
    expect(paymentsService.listByStudents).not.toHaveBeenCalled();
  });

  it('an unknown family is the family 404; search alone keeps the school list', async () => {
    const { list, paymentsService } = build();
    await expect(list({ familyId: 'family-x' })).rejects.toBeInstanceOf(NotFoundException);
    await list({ search: 'rai' });
    expect(paymentsService.listBySchool).toHaveBeenCalledTimes(1);
  });
});
