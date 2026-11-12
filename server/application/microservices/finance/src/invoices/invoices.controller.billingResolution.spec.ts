/**
 * Routes for server-side billing resolution:
 *   - POST invoices/preview: generation's own gates (staff, billing:manage
 *     for overrideAgreement) before the dry run.
 *   - GET invoices/bulk-preview: `detail`, `academicYear`, `customLineItems`
 *     and `skipZeroTotal` reach the service, validated.
 *   - GET students/:studentId/billable-fees: staff only, academicYear required.
 */

import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { InvoicesController, parseCustomLineItemsQuery } from './invoices.controller';
import { BillableFeesController } from './billable-fees.controller';

const SCHOOL_ID = 'school-uuid';
const STUDENT_ID = 'student-uuid';
const req = { headers: { authorization: 'Bearer jwt' }, ip: '10.0.0.1' } as any;
const tenant = (globalRole: string) => ({ userId: 'user-1', tenantId: 'tenant-uuid', email: 'op@test.com', globalRole }) as any;

function makeInvoicesController(role = 'Accountant') {
  const invoicesService = {
    previewInvoice: jest.fn().mockResolvedValue({ lines: [], blockers: [] }),
    bulkPreview: jest.fn().mockResolvedValue({ studentCount: 0 }),
  };
  const identityClient = {
    checkPermission: jest.fn().mockResolvedValue({ allowed: true }),
    getUserRole: jest.fn().mockResolvedValue({ role }),
  };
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

const body = (o: Record<string, unknown> = {}) =>
  ({ studentId: STUDENT_ID, feeStructureIds: ['fs-1'], academicYear: '2083', dueDate: '2026-12-01', ...o }) as any;

describe('InvoicesController.preview', () => {
  it('runs the dry run for staff', async () => {
    const { controller, invoicesService } = makeInvoicesController();

    await controller.preview(SCHOOL_ID, body(), tenant('TenantUser'), req);

    expect(invoicesService.previewInvoice).toHaveBeenCalledWith(
      SCHOOL_ID,
      body(),
      expect.objectContaining({ tenantId: 'tenant-uuid', jwtToken: 'jwt' }),
    );
  });

  it('a parent cannot preview an invoice', async () => {
    const { controller, invoicesService } = makeInvoicesController('Parent');

    await expect(controller.preview(SCHOOL_ID, body(), tenant('TenantUser'), req)).rejects.toThrow(ForbiddenException);
    expect(invoicesService.previewInvoice).not.toHaveBeenCalled();
  });

  it('overrideAgreement needs billing:manage, as generation does', async () => {
    const { controller, invoicesService, identityClient } = makeInvoicesController();
    identityClient.checkPermission.mockResolvedValue({ allowed: false });

    await expect(
      controller.preview(SCHOOL_ID, body({ overrideAgreement: true }), tenant('TenantUser'), req),
    ).rejects.toThrow(ForbiddenException);
    expect(identityClient.checkPermission).toHaveBeenCalledWith('user-1', 'billing', 'manage', SCHOOL_ID, expect.anything());
    expect(invoicesService.previewInvoice).not.toHaveBeenCalled();
  });
});

describe('InvoicesController.bulkPreview — detail=lines parameters', () => {
  const call = (controller: InvoicesController, q: Partial<Record<'academicYear' | 'customLineItems' | 'skipZeroTotal' | 'detail', string>>) =>
    controller.bulkPreview(
      SCHOOL_ID,
      'grades',
      '',
      '4,5',
      'fs-1,fs-2',
      'First Term',
      q.academicYear as string,
      q.customLineItems as string,
      q.skipZeroTotal as string,
      q.detail as string,
      tenant('TenantAdmin'),
      req,
    );

  it('passes detail, academicYear, one-off lines and skipZeroTotal through', async () => {
    const { controller, invoicesService } = makeInvoicesController();
    const lines = [{ name: 'Picnic', amount: 250, feeType: 'miscellaneous' }];

    await call(controller, {
      detail: 'lines',
      academicYear: '2083',
      customLineItems: JSON.stringify(lines),
      skipZeroTotal: 'true',
    });

    expect(invoicesService.bulkPreview).toHaveBeenCalledWith(
      SCHOOL_ID,
      expect.objectContaining({
        selectionMode: 'grades',
        gradeLevels: ['4', '5'],
        feeStructureIds: ['fs-1', 'fs-2'],
        billingPeriod: 'First Term',
        academicYear: '2083',
        customLineItems: lines,
        skipZeroTotal: true,
        detail: 'lines',
      }),
      expect.anything(),
    );
  });

  it('without the new parameters the service sees the old request', async () => {
    const { controller, invoicesService } = makeInvoicesController();

    await call(controller, {});

    expect(invoicesService.bulkPreview.mock.calls[0][1]).toMatchObject({
      academicYear: undefined,
      customLineItems: undefined,
      skipZeroTotal: false,
      detail: undefined,
    });
  });

  it('refuses an unknown detail value', async () => {
    const { controller } = makeInvoicesController();
    await expect(call(controller, { detail: 'everything' })).rejects.toThrow(BadRequestException);
  });

  it('customLineItems must be a JSON array of valid one-off lines', () => {
    expect(() => parseCustomLineItemsQuery('not json')).toThrow(BadRequestException);
    expect(() => parseCustomLineItemsQuery(JSON.stringify([{ name: 'x', amount: -1, feeType: 'miscellaneous' }]))).toThrow(
      BadRequestException,
    );
    expect(parseCustomLineItemsQuery(undefined)).toBeUndefined();
  });
});

describe('BillableFeesController', () => {
  function make(role = 'Accountant') {
    const invoicesService = { getBillableFees: jest.fn().mockResolvedValue({ fees: [] }) };
    const identityClient = { getUserRole: jest.fn().mockResolvedValue({ role }) };
    return {
      controller: new BillableFeesController(invoicesService as any, identityClient as any),
      invoicesService,
    };
  }

  it('reads the student\'s billable fees for the year and period', async () => {
    const { controller, invoicesService } = make();

    await controller.getBillableFees(SCHOOL_ID, STUDENT_ID, '2083', 'First Term', tenant('TenantUser'), req);

    expect(invoicesService.getBillableFees).toHaveBeenCalledWith(
      SCHOOL_ID,
      STUDENT_ID,
      { academicYear: '2083', billingPeriod: 'First Term' },
      expect.objectContaining({ tenantId: 'tenant-uuid' }),
    );
  });

  it('needs academicYear', async () => {
    const { controller } = make();
    await expect(
      controller.getBillableFees(SCHOOL_ID, STUDENT_ID, '', '', tenant('TenantAdmin'), req),
    ).rejects.toThrow(BadRequestException);
  });

  it('is staff only', async () => {
    const { controller, invoicesService } = make('Parent');
    await expect(
      controller.getBillableFees(SCHOOL_ID, STUDENT_ID, '2083', '', tenant('TenantUser'), req),
    ).rejects.toThrow(ForbiddenException);
    expect(invoicesService.getBillableFees).not.toHaveBeenCalled();
  });
});
