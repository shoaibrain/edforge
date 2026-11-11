/**
 * Creating invoices is staff work.
 *
 * Parent and Student hold `billing:create` (it lets them start an online
 * payment for their own invoices), so the route permission alone would let
 * them create invoices for any student in the school.
 */

import { ForbiddenException } from '@nestjs/common';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { InvoicesController } from './invoices.controller';

const SCHOOL_ID = 'school-uuid';
const req = { headers: { authorization: 'Bearer jwt' }, ip: '10.0.0.1' } as any;
const tenant = (globalRole: string) =>
  ({ userId: 'user-1', tenantId: 'tenant-uuid', email: 'u@test.com', globalRole }) as any;

function makeController(role: string) {
  const invoicesService = {
    generate: jest.fn().mockResolvedValue({ id: 'inv-1' }),
    generateBulk: jest.fn(),
    assertAdHocLinesBillable: jest.fn(),
  };
  const identityClient = { getUserRole: jest.fn().mockResolvedValue({ role }) };
  const controller = new InvoicesController(
    invoicesService as any,
    identityClient as any,
    {} as any,
    {} as any,
    {} as any,
    new JobsDispatcherService({}),
  );
  return { controller, invoicesService, identityClient };
}

const single = { studentId: 's-1', feeStructureIds: ['fs-1'], academicYear: '2082-83', dueDate: '2026-08-15' } as any;
const bulk = { ...single, studentIds: ['s-1'], selectionMode: 'students' } as any;
const res = { status: jest.fn().mockReturnThis() } as any;

describe('InvoicesController — invoice creation is staff only', () => {
  it.each(['Parent', 'Student'])('%s cannot create an invoice', async (role) => {
    const { controller, invoicesService } = makeController(role);

    await expect(controller.generate(SCHOOL_ID, single, tenant('User'), req)).rejects.toThrow(
      ForbiddenException,
    );
    expect(invoicesService.generate).not.toHaveBeenCalled();
  });

  it.each(['Parent', 'Student'])('%s cannot bulk-generate invoices', async (role) => {
    const { controller, invoicesService } = makeController(role);

    await expect(
      controller.bulkGenerate(SCHOOL_ID, bulk, '', tenant('User'), req, res),
    ).rejects.toThrow(ForbiddenException);
    expect(invoicesService.assertAdHocLinesBillable).not.toHaveBeenCalled();
    expect(invoicesService.generateBulk).not.toHaveBeenCalled();
  });

  it('an accountant can create an invoice', async () => {
    const { controller, invoicesService } = makeController('Accountant');

    await controller.generate(SCHOOL_ID, single, tenant('User'), req);

    expect(invoicesService.generate).toHaveBeenCalledTimes(1);
  });

  it('a tenant admin is not probed for a role', async () => {
    const { controller, invoicesService, identityClient } = makeController('Parent');

    await controller.generate(SCHOOL_ID, single, tenant('TenantAdmin'), req);

    expect(identityClient.getUserRole).not.toHaveBeenCalled();
    expect(invoicesService.generate).toHaveBeenCalledTimes(1);
  });
});
