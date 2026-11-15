/**
 * Reverify finding — parent gradeLevel leak on the school invoice list.
 *
 * A Parent passing ?studentId=<own-child>&gradeLevel=X previously skipped
 * the auto-scope (studentId present), passed ownership on their own child,
 * then hit the staff GSI14 branch which DROPS studentId — returning every
 * grade-X invoice school-wide. Parent/Student callers must now ALWAYS be
 * routed to listForStudents, never to listBySchoolAndGrade or list().
 */

import { ForbiddenException } from '@nestjs/common';
import { JobsDispatcherService } from '../bulk-ops/jobs-dispatcher.service';
import { InvoicesController } from './invoices.controller';
import { classifyFinanceAccess } from '../common/auth/finance-access';

const SCHOOL_ID = '44444444-4444-4444-8444-444444444444';
const OWN_CHILD = 'student-own-uuid';
const OTHER_CHILD = 'student-other-uuid';

const tenant = (globalRole: string) => ({
  userId: 'caller-uuid',
  tenantId: 'tenant-uuid',
  email: 'caller@example.com',
  globalRole,
});

const req = { headers: { authorization: 'Bearer jwt' } } as any;

function buildController(overrides: {
  schoolRole?: string | null;
  ownedStudentIds?: string[];
  linkedStudentIds?: string[];
} = {}) {
  const owned = new Set(overrides.ownedStudentIds ?? [OWN_CHILD]);

  const invoicesService: any = {
    list: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    listForStudents: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    listBySchoolAndGrade: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const identityClient: any = {
    getFinanceAccess: jest
      .fn()
      .mockResolvedValue(
        classifyFinanceAccess(overrides.schoolRole === null ? [] : [overrides.schoolRole ?? 'Parent']),
      ),
    getLinkedStudentIds: jest
      .fn()
      .mockResolvedValue(overrides.linkedStudentIds ?? [OWN_CHILD]),
    enforceStudentOwnership: jest.fn().mockImplementation(async (studentId: string) => {
      if (!owned.has(studentId)) {
        throw new ForbiddenException('Access denied to this resource');
      }
    }),
    checkPermission: jest.fn().mockResolvedValue(true),
  };

  const controller = new InvoicesController(
    invoicesService,
    identityClient,
    { get: jest.fn() } as any, // FinanceJobsService — unused by list()
    { run: jest.fn() } as any, // BulkInvoiceGenerateWorker — unused by list()
    { run: jest.fn() } as any, // BulkInvoicePdfExportWorker — unused by list(),
    new JobsDispatcherService({}), // C3.7 — inline transport, as before
  );
  return { controller, invoicesService, identityClient };
}

async function callList(
  controller: InvoicesController,
  t: any,
  opts: { studentId?: string; gradeLevel?: string; invoiceNumber?: string } = {},
) {
  return (controller as any).list(
    SCHOOL_ID,
    undefined, // status
    opts.studentId,
    undefined, // academicYear
    opts.gradeLevel,
    undefined, // billingSource
    opts.invoiceNumber, // #348 invoice-number lookup
    undefined, // limit
    undefined, // cursor
    t,
    req,
  );
}

describe('InvoicesController.list — parent scoping (reverify leak fix)', () => {
  it('Parent + own studentId + gradeLevel routes to listForStudents([child]) — never the school-wide GSI14 branch', async () => {
    const { controller, invoicesService } = buildController();

    await callList(controller, tenant('TenantUser'), {
      studentId: OWN_CHILD,
      gradeLevel: '5',
    });

    expect(invoicesService.listForStudents).toHaveBeenCalledTimes(1);
    expect(invoicesService.listForStudents.mock.calls[0][1]).toEqual([OWN_CHILD]);
    expect(invoicesService.listBySchoolAndGrade).not.toHaveBeenCalled();
    expect(invoicesService.list).not.toHaveBeenCalled();
  });

  it('Parent + unowned studentId → 403, no service call', async () => {
    const { controller, invoicesService } = buildController();

    await expect(
      callList(controller, tenant('TenantUser'), { studentId: OTHER_CHILD, gradeLevel: '5' }),
    ).rejects.toThrow(ForbiddenException);
    expect(invoicesService.listForStudents).not.toHaveBeenCalled();
    expect(invoicesService.listBySchoolAndGrade).not.toHaveBeenCalled();
  });

  it('Parent without studentId keeps the linked auto-scope (even with gradeLevel set)', async () => {
    const { controller, invoicesService } = buildController({
      linkedStudentIds: [OWN_CHILD, 'sibling-uuid'],
    });

    await callList(controller, tenant('TenantUser'), { gradeLevel: '5' });

    expect(invoicesService.listForStudents).toHaveBeenCalledTimes(1);
    expect(invoicesService.listForStudents.mock.calls[0][1]).toEqual([
      OWN_CHILD,
      'sibling-uuid',
    ]);
    expect(invoicesService.listBySchoolAndGrade).not.toHaveBeenCalled();
  });

  it('a Staff user (billing:view, neither finance staff nor family) is refused the list (FIN-1.3)', async () => {
    const { controller, invoicesService } = buildController({ schoolRole: 'Staff' });

    await expect(callList(controller, tenant('TenantUser'), {})).rejects.toMatchObject({
      response: { code: 'FINANCE_STAFF_REQUIRED' },
    });
    expect(invoicesService.list).not.toHaveBeenCalled();
    expect(invoicesService.listForStudents).not.toHaveBeenCalled();
  });

  it('staff role + gradeLevel still uses the GSI14 school-wide branch', async () => {
    const { controller, invoicesService } = buildController({ schoolRole: 'Accountant' });

    await callList(controller, tenant('TenantUser'), { gradeLevel: '5' });

    expect(invoicesService.listBySchoolAndGrade).toHaveBeenCalledTimes(1);
    expect(invoicesService.listForStudents).not.toHaveBeenCalled();
  });

  it('TenantAdmin skips the role probe entirely', async () => {
    const { controller, invoicesService, identityClient } = buildController();

    await callList(controller, tenant('TenantAdmin'), { gradeLevel: '5' });

    expect(identityClient.getFinanceAccess).not.toHaveBeenCalled();
    expect(invoicesService.listBySchoolAndGrade).toHaveBeenCalledTimes(1);
  });
  it('#348 — a Parent searching by invoice number stays scoped to their own children', async () => {
    const { controller, invoicesService } = buildController();

    await callList(controller, tenant('TenantUser'), {
      invoiceNumber: 'INV-420-2609-0151',
    });

    // The number narrows within the linked students; it must never reach the
    // school-wide branches.
    expect(invoicesService.listForStudents).toHaveBeenCalledTimes(1);
    expect(invoicesService.listBySchoolAndGrade).not.toHaveBeenCalled();
    expect(invoicesService.list).not.toHaveBeenCalled();
    expect(invoicesService.listForStudents.mock.calls[0][3]).toMatchObject({
      invoiceNumber: 'INV-420-2609-0151',
    });
  });
});

/**
 * #475 — the staff half of the same lookup. PR #473 wired invoiceNumber into
 * the two parent branches and left both staff branches passing their options
 * object without it, so a Principal's search returned the unfiltered list
 * while a Parent's identical request was filtered correctly. The service
 * supported it the whole time; only the controller dropped it. These assert
 * the parameter reaches the service, which is the layer the existing
 * service-level spec already covers.
 */
describe('InvoicesController.list — staff invoice-number lookup (#475)', () => {
  it('staff role forwards invoiceNumber to list() (GSI3 lookup)', async () => {
    const { controller, invoicesService } = buildController({ schoolRole: 'Accountant' });

    await callList(controller, tenant('TenantUser'), {
      invoiceNumber: 'INV-420-2605-0192',
    });

    expect(invoicesService.list).toHaveBeenCalledTimes(1);
    expect(invoicesService.list.mock.calls[0][2]).toMatchObject({
      invoiceNumber: 'INV-420-2605-0192',
    });
    expect(invoicesService.listForStudents).not.toHaveBeenCalled();
  });

  it('staff role + gradeLevel forwards invoiceNumber to listBySchoolAndGrade()', async () => {
    const { controller, invoicesService } = buildController({ schoolRole: 'Principal' });

    await callList(controller, tenant('TenantUser'), {
      gradeLevel: '5',
      invoiceNumber: 'INV-420-2605-0192',
    });

    expect(invoicesService.listBySchoolAndGrade).toHaveBeenCalledTimes(1);
    expect(invoicesService.listBySchoolAndGrade.mock.calls[0][3]).toMatchObject({
      invoiceNumber: 'INV-420-2605-0192',
    });
    expect(invoicesService.list).not.toHaveBeenCalled();
  });

  it('TenantAdmin forwards invoiceNumber to list()', async () => {
    const { controller, invoicesService } = buildController();

    await callList(controller, tenant('TenantAdmin'), {
      invoiceNumber: 'INV-420-2605-0192',
    });

    expect(invoicesService.list).toHaveBeenCalledTimes(1);
    expect(invoicesService.list.mock.calls[0][2]).toMatchObject({
      invoiceNumber: 'INV-420-2605-0192',
    });
  });
});

/**
 * A staff caller naming a student and a grade used to land on the GSI14
 * branch, which dropped the studentId and returned the whole grade.
 */
describe('InvoicesController.list — staff studentId + gradeLevel', () => {
  it('routes to list() on the student partition with the grade as a filter', async () => {
    const { controller, invoicesService } = buildController({ schoolRole: 'Accountant' });

    await callList(controller, tenant('TenantUser'), {
      studentId: OWN_CHILD,
      gradeLevel: '5',
    });

    expect(invoicesService.listBySchoolAndGrade).not.toHaveBeenCalled();
    expect(invoicesService.list).toHaveBeenCalledTimes(1);
    expect(invoicesService.list.mock.calls[0][2]).toMatchObject({
      studentId: OWN_CHILD,
      gradeLevel: '5',
    });
  });

  it('a Parent\'s grade reaches listForStudents as a filter', async () => {
    const { controller, invoicesService } = buildController();

    await callList(controller, tenant('TenantUser'), { studentId: OWN_CHILD, gradeLevel: '5' });

    expect(invoicesService.listForStudents.mock.calls[0][3]).toMatchObject({ gradeLevel: '5' });
  });
});

describe('InvoicesController — agreement provenance is finance-staff only (LOW-4)', () => {
  const priced = {
    id: 'inv-1',
    studentId: OWN_CHILD,
    agreementId: 'ag-1',
    agreementTermsVersion: 2,
    agreementTermsHash: 'a'.repeat(64),
    agreementApprovedBy: 'admin-1',
    agreementApprovedAt: '2026-04-01T00:00:00.000Z',
  };

  it.each(['Parent', 'Student'])('a %s reads the invoice and the list without the approver or terms hash', async (role) => {
    const { controller, invoicesService } = buildController({ schoolRole: role });
    invoicesService.get = jest.fn().mockResolvedValue(priced);
    invoicesService.listForStudents.mockResolvedValue({ items: [priced], hasMore: false });

    const one = await controller.get(SCHOOL_ID, 'inv-1', tenant('TenantUser'), req);
    const page = await callList(controller, tenant('TenantUser'));
    for (const inv of [one, page.items[0]]) {
      expect(inv).toMatchObject({ agreementId: 'ag-1', agreementTermsVersion: 2 });
      expect(inv).not.toHaveProperty('agreementApprovedBy');
      expect(inv).not.toHaveProperty('agreementTermsHash');
    }
  });

  it('a caller with no finance access (a Staff user reading their own linked invoice) gets the family view too', async () => {
    const { controller, invoicesService } = buildController({ schoolRole: 'Staff' });
    invoicesService.get = jest.fn().mockResolvedValue(priced);
    const one = await controller.get(SCHOOL_ID, 'inv-1', tenant('TenantUser'), req);
    expect(one).not.toHaveProperty('agreementApprovedBy');
    expect(one).not.toHaveProperty('agreementTermsHash');
  });

  it('finance staff keep them', async () => {
    const { controller, invoicesService } = buildController({ schoolRole: 'Accountant' });
    invoicesService.get = jest.fn().mockResolvedValue(priced);
    expect(await controller.get(SCHOOL_ID, 'inv-1', tenant('TenantUser'), req)).toEqual(priced);
  });
});
