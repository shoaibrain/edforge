import { ServiceUnavailableException } from '@nestjs/common';
/**
 * Enrollment Billing Service Unit Tests
 *
 * Tests the enrollment→billing pipeline: auto-invoice generation,
 * idempotency via enrollmentId, grade filtering, enrollment type filtering,
 * pro-rate discounts, and fallback duplicate detection.
 */

import { Test, TestingModule } from '@nestjs/testing';
import { EnrollmentBillingService, EnrollmentBillingParams } from './enrollment-billing.service';
import { FeeStructuresService } from '../fee-structures/fee-structures.service';
import { InvoicesService } from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import { ProRateService } from '../common/services/pro-rate.service';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import type { RequestContext } from '../common/entities/base.entity';

// ============================================================================
// Mocks
// ============================================================================

const mockFeeStructuresService = {
  getEnrollmentFees: jest.fn(),
};

const mockInvoicesService = {
  generate: jest.fn(),
  listForStudents: jest.fn(),
  issue: jest.fn(),
  feesClaimedForPeriod: jest.fn(),
  update: jest.fn(),
};

const mockStudentAccountsService = {
  getOrCreate: jest.fn(),
};


const mockEventsService = {
  publishBillingAccountCreated: jest.fn().mockResolvedValue(undefined),
};

const mockIdentityClient = {
  getStudentInfo: jest.fn(),
  getAcademicYears: jest.fn(),
  getTermsForYear: jest.fn(),
};

const mockContext: RequestContext = {
  tenantId: 'tenant-001',
  userId: 'user-001',
  email: 'admin@test.com',
  jwtToken: 'valid-jwt-token',
  role: 'TenantAdmin',
  schoolId: 'school-001',
};

const baseParams: EnrollmentBillingParams = {
  tenantId: 'tenant-001',
  schoolId: 'school-001',
  studentId: 'student-001',
  gradeLevel: '5',
  enrollmentDate: '2026-04-01',
  academicYearId: 'year-001',
  studentName: 'Test Student',
  enrollmentId: 'enrollment-001',
  enrollmentType: 'new_admission',
  entrySource: 'admission',
};

const mockFee = {
  feeStructureId: 'fee-001',
  name: 'Tuition Fee',
  amount: 5000,
  frequency: 'annual',
  gradeLevels: ['5'],
  enrollmentTypes: [],
  proRateOnMidTermEntry: false,
  dueDateRule: undefined,
};

const mockAccount = { accountId: 'account-001', studentId: 'student-001' };
const mockInvoice = { id: 'invoice-001', grandTotal: 5000, status: 'issued', lineItems: [{ feeStructureId: 'fee-001' }] };

// ============================================================================
// Test Suite
// ============================================================================

describe('EnrollmentBillingService', () => {
  let service: EnrollmentBillingService;

  beforeEach(async () => {
    jest.clearAllMocks();

    mockStudentAccountsService.getOrCreate.mockResolvedValue(mockAccount);
    mockInvoicesService.generate.mockResolvedValue(mockInvoice);
    mockInvoicesService.feesClaimedForPeriod.mockResolvedValue(new Set());
    mockInvoicesService.listForStudents.mockResolvedValue({ items: [], hasMore: false });
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([mockFee]);
    mockIdentityClient.getAcademicYears.mockResolvedValue([{ yearId: 'year-001', name: '2083-84' }]);
    mockIdentityClient.getStudentInfo.mockResolvedValue({ firstName: 'Test', lastName: 'Student' });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EnrollmentBillingService,
        { provide: FeeStructuresService, useValue: mockFeeStructuresService },
        { provide: InvoicesService, useValue: mockInvoicesService },
        { provide: StudentAccountsService, useValue: mockStudentAccountsService },
        ProRateService,
        { provide: FinanceEventsService, useValue: mockEventsService },
        { provide: IdentityClientService, useValue: mockIdentityClient },
      ],
    }).compile();

    service = module.get<EnrollmentBillingService>(EnrollmentBillingService);
  });

  // --------------------------------------------------------------------------
  // F-19 / FIN-1.14 — a student academics places at another school
  // --------------------------------------------------------------------------

  it('refuses a student academics places at another school, before any account or invoice', async () => {
    mockIdentityClient.getStudentInfo.mockResolvedValue({ firstName: 'Test', lastName: 'Student', schoolId: 'school-002' });

    await expect(service.handleEnrollment(baseParams, mockContext)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'STUDENT_NOT_IN_SCHOOL' }),
    });
    expect(mockIdentityClient.getStudentInfo).toHaveBeenCalledWith(
      'student-001',
      expect.objectContaining({ schoolId: 'school-001' }),
      { strict: true },
    );
    expect(mockStudentAccountsService.getOrCreate).not.toHaveBeenCalled();
    expect(mockInvoicesService.generate).not.toHaveBeenCalled();
  });

  it('checks the school even when the event names the student', async () => {
    mockIdentityClient.getStudentInfo.mockResolvedValue({ firstName: 'Test', lastName: 'Student', schoolId: 'school-002' });

    await expect(service.handleEnrollment({ ...baseParams, studentName: 'Named' }, mockContext)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'STUDENT_NOT_IN_SCHOOL' }),
    });
  });

  it('bills a student of this school, and keeps the provided name', async () => {
    mockIdentityClient.getStudentInfo.mockResolvedValue({ firstName: 'Test', lastName: 'Student', schoolId: 'school-001' });

    await service.handleEnrollment({ ...baseParams, studentName: 'Named' }, mockContext);

    expect(mockStudentAccountsService.getOrCreate).toHaveBeenCalledWith('school-001', 'student-001', 'Named', mockContext);
  });

  it('an identity outage bills nothing and answers 503 so the event can be retried', async () => {
    // The strict lookup throws this on any non-404 failure (identity-client.getStudentInfo.spec).
    mockIdentityClient.getStudentInfo.mockRejectedValue(
      new ServiceUnavailableException({ code: 'IDENTITY_UNAVAILABLE', message: 'try again' }),
    );

    await expect(service.handleEnrollment({ ...baseParams, studentName: 'Named' }, mockContext)).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({ code: 'IDENTITY_UNAVAILABLE' }),
    });
    expect(mockStudentAccountsService.getOrCreate).not.toHaveBeenCalled();
    expect(mockInvoicesService.generate).not.toHaveBeenCalled();
  });

  it('a student academics cannot confirm at this school is not billed', async () => {
    mockIdentityClient.getStudentInfo.mockResolvedValue(null);

    await expect(service.handleEnrollment({ ...baseParams, studentName: 'Named' }, mockContext)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'STUDENT_NOT_IN_SCHOOL' }),
    });
    expect(mockStudentAccountsService.getOrCreate).not.toHaveBeenCalled();
    expect(mockInvoicesService.generate).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------------------------
  // Happy path
  // --------------------------------------------------------------------------

  it('verification N2: fees an earlier enrollment invoice claimed are left out, never failing the invoice', async () => {
    const second = { ...mockFee, feeStructureId: 'fs-002', name: 'Uniform' };
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([mockFee, second]);
    mockInvoicesService.feesClaimedForPeriod.mockResolvedValue(new Set([mockFee.feeStructureId]));

    await service.handleEnrollment(baseParams, mockContext);

    expect(mockInvoicesService.feesClaimedForPeriod).toHaveBeenCalledWith(
      baseParams.schoolId, mockAccount.studentId, [mockFee, second], 'Enrollment',
      { enrollmentInvoice: true, academicYear: '2083-84' }, mockContext,
    );
    expect(mockInvoicesService.generate).toHaveBeenCalledWith(
      baseParams.schoolId, expect.objectContaining({ feeStructureIds: ['fs-002'] }), mockContext,
    );
  });

  it('verification N2: every fee already claimed bills nothing', async () => {
    mockInvoicesService.feesClaimedForPeriod.mockResolvedValue(new Set([mockFee.feeStructureId]));
    const result = await service.handleEnrollment(baseParams, mockContext);
    expect(result).toMatchObject({ feeCount: 0 });
    expect(mockInvoicesService.generate).not.toHaveBeenCalled();
  });

  it('verification N2: a claim taken between the read and the write is read again, and the rest is billed', async () => {
    const second = { ...mockFee, feeStructureId: 'fs-002', name: 'Uniform' };
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([mockFee, second]);
    mockInvoicesService.feesClaimedForPeriod
      .mockResolvedValueOnce(new Set())
      .mockResolvedValueOnce(new Set([mockFee.feeStructureId]));
    mockInvoicesService.generate
      .mockRejectedValueOnce(Object.assign(new Error('conflict'), { response: { code: 'DUPLICATE_PERIOD' } }))
      .mockResolvedValueOnce(mockInvoice);

    await service.handleEnrollment(baseParams, mockContext);

    expect(mockInvoicesService.generate).toHaveBeenCalledTimes(2);
    expect(mockInvoicesService.generate).toHaveBeenLastCalledWith(
      baseParams.schoolId, expect.objectContaining({ feeStructureIds: ['fs-002'] }), mockContext,
    );
  });

  it('should generate an invoice for a matching fee structure', async () => {
    const result = await service.handleEnrollment(baseParams, mockContext);

    expect(result.accountId).toBe('account-001');
    expect(result.invoiceId).toBe('invoice-001');
    expect(result.feeCount).toBe(1);

    expect(mockStudentAccountsService.getOrCreate).toHaveBeenCalledWith(
      'school-001', 'student-001', 'Test Student', mockContext,
    );
    expect(mockFeeStructuresService.getEnrollmentFees).toHaveBeenCalledWith(
      'school-001', '5', mockContext, 'new_admission',
    );
    expect(mockInvoicesService.generate).toHaveBeenCalledWith(
      'school-001',
      expect.objectContaining({
        feeStructureIds: ['fee-001'],
        studentId: 'student-001',
        autoIssue: true,
        enrollmentId: 'enrollment-001',
        gradeLevel: '5',
      }),
      mockContext,
    );
  });

  it('writes the enrolled year\'s id on the bill', async () => {
    await service.handleEnrollment(baseParams, mockContext);

    expect(mockInvoicesService.generate).toHaveBeenCalledWith(
      'school-001',
      expect.objectContaining({ academicYearId: baseParams.academicYearId, academicYear: '2083-84' }),
      mockContext,
    );
  });

  // --------------------------------------------------------------------------
  // Idempotency via enrollmentId
  // --------------------------------------------------------------------------

  it('should return existing invoice when enrollmentId matches (idempotency)', async () => {
    const existingInvoice = {
      id: 'existing-invoice-001',
      enrollmentId: 'enrollment-001',
      lineItems: [{ feeStructureId: 'fee-001' }],
    };
    mockInvoicesService.listForStudents.mockResolvedValue({
      items: [existingInvoice],
      hasMore: false,
    });

    const result = await service.handleEnrollment(baseParams, mockContext);

    expect(result.invoiceId).toBe('existing-invoice-001');
    expect(mockInvoicesService.generate).not.toHaveBeenCalled();
  });

  it('a re-delivery finishes an invoice left as a draft by a failed issue', async () => {
    mockInvoicesService.issue.mockReset().mockResolvedValue({});
    mockInvoicesService.listForStudents.mockResolvedValue({
      items: [{ id: 'existing-invoice-001', enrollmentId: 'enrollment-001', status: 'draft', lineItems: [] }],
      hasMore: false,
    });

    const result = await service.handleEnrollment(baseParams, mockContext);

    expect(mockInvoicesService.issue).toHaveBeenCalledWith(baseParams.schoolId, 'existing-invoice-001', mockContext);
    expect(result.invoiceId).toBe('existing-invoice-001');
    expect(mockInvoicesService.generate).not.toHaveBeenCalled();
  });

  it('a re-delivery leaves an already issued invoice alone', async () => {
    mockInvoicesService.issue.mockReset();
    mockInvoicesService.listForStudents.mockResolvedValue({
      items: [{ id: 'existing-invoice-001', enrollmentId: 'enrollment-001', status: 'issued', lineItems: [] }],
      hasMore: false,
    });

    await service.handleEnrollment(baseParams, mockContext);

    expect(mockInvoicesService.issue).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------------------------
  // No matching fees
  // --------------------------------------------------------------------------

  it('should return feeCount 0 when no fee structures match', async () => {
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([]);

    const result = await service.handleEnrollment(baseParams, mockContext);

    expect(result.feeCount).toBe(0);
    expect(result.invoiceId).toBeUndefined();
    expect(mockInvoicesService.generate).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------------------------
  // Grade filtering (verified via getEnrollmentFees mock)
  // --------------------------------------------------------------------------

  it('should pass gradeLevel to getEnrollmentFees for grade filtering', async () => {
    const gradeParams = { ...baseParams, gradeLevel: '10' };
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([]);

    await service.handleEnrollment(gradeParams, mockContext);

    expect(mockFeeStructuresService.getEnrollmentFees).toHaveBeenCalledWith(
      'school-001', '10', mockContext, 'new_admission',
    );
  });

  // --------------------------------------------------------------------------
  // Enrollment type filtering
  // --------------------------------------------------------------------------

  it('should pass enrollmentType to getEnrollmentFees for type filtering', async () => {
    const transferParams = { ...baseParams, enrollmentType: 'transfer' };
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([]);

    await service.handleEnrollment(transferParams, mockContext);

    expect(mockFeeStructuresService.getEnrollmentFees).toHaveBeenCalledWith(
      'school-001', '5', mockContext, 'transfer',
    );
  });

  // --------------------------------------------------------------------------
  // Fallback duplicate detection (no enrollmentId)
  // --------------------------------------------------------------------------

  it('should skip fees already invoiced when enrollmentId is absent', async () => {
    const noEnrollmentIdParams = { ...baseParams, enrollmentId: undefined };
    const existingInvoice = {
      id: 'old-invoice',
      lineItems: [{ feeStructureId: 'fee-001' }],
    };
    mockInvoicesService.listForStudents.mockResolvedValue({
      items: [existingInvoice],
      hasMore: false,
    });

    const result = await service.handleEnrollment(noEnrollmentIdParams, mockContext);

    expect(result.feeCount).toBe(0);
    expect(mockInvoicesService.generate).not.toHaveBeenCalled();
  });

  it('should generate invoice for new fees when some are already invoiced', async () => {
    const noEnrollmentIdParams = { ...baseParams, enrollmentId: undefined };
    const newFee = { ...mockFee, feeStructureId: 'fee-002', name: 'Lab Fee' };
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([mockFee, newFee]);
    mockInvoicesService.listForStudents.mockResolvedValue({
      items: [{ id: 'old-invoice', lineItems: [{ feeStructureId: 'fee-001' }] }],
      hasMore: false,
    });

    const result = await service.handleEnrollment(noEnrollmentIdParams, mockContext);

    expect(result.feeCount).toBe(1);
    expect(mockInvoicesService.generate).toHaveBeenCalledWith(
      'school-001',
      expect.objectContaining({ feeStructureIds: ['fee-002'] }),
      mockContext,
    );
  });

  // --------------------------------------------------------------------------
  // Pro-rate discounts
  // --------------------------------------------------------------------------

  it('prices the period the student joined in: an annual fee for the rest of the year', async () => {
    const proRateParams: EnrollmentBillingParams = {
      ...baseParams,
      termStartDate: '2026-01-01',
      termEndDate: '2026-12-31',
    };
    const proRateFee = { ...mockFee, proRateOnMidTermEntry: true, frequency: 'annual' };
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([proRateFee]);

    await service.handleEnrollment(proRateParams, mockContext);

    // 2026-04-01 leaves 275 of 365 days: billed 3,767.12, discounted 1,232.88.
    expect(mockInvoicesService.generate).toHaveBeenCalledWith(
      'school-001',
      expect.objectContaining({
        proRateDiscounts: [{ feeStructureId: 'fee-001', amount: 1232.88, reason: expect.stringContaining('Pro-rated') }],
      }),
      mockContext,
    );
  });

  it('a termly fee is pro-rated on the school\'s own term the student joined in (#1515)', async () => {
    mockIdentityClient.getTermsForYear.mockResolvedValue([
      { termId: 't1', name: 'First Terminal', sequence: 1, startDate: '2026-01-01', endDate: '2026-04-30' },
      { termId: 't2', name: 'Second Terminal', sequence: 2, startDate: '2026-05-01', endDate: '2026-08-31' },
    ]);
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([{ ...mockFee, proRateOnMidTermEntry: true, frequency: 'term' }]);

    await service.handleEnrollment({ ...baseParams, termStartDate: '2026-01-01', termEndDate: '2026-12-31' }, mockContext);

    // Joined 2026-04-01: 30 of First Terminal's 120 days remain; 5000 × 30 / 120 = 1250 billed, 3750 discounted.
    expect(mockIdentityClient.getTermsForYear).toHaveBeenCalledWith('school-001', 'year-001', expect.objectContaining({ schoolId: 'school-001' }));
    expect(mockInvoicesService.generate).toHaveBeenCalledWith(
      'school-001',
      expect.objectContaining({ proRateDiscounts: [{ feeStructureId: 'fee-001', amount: 3750, reason: expect.stringContaining('2026-01-01 to 2026-04-30') }] }),
      mockContext,
    );
  });

  it('a failed terms read bills nothing and answers 503 so the event is retried (#1515)', async () => {
    mockIdentityClient.getTermsForYear.mockResolvedValue(null);
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([{ ...mockFee, proRateOnMidTermEntry: true, frequency: 'term' }]);
    await expect(service.handleEnrollment({ ...baseParams, termStartDate: '2026-01-01', termEndDate: '2026-12-31' }, mockContext))
      .rejects.toMatchObject({ response: { code: 'PRO_RATE_LOOKUP_UNAVAILABLE' } });
    expect(mockInvoicesService.generate).not.toHaveBeenCalled();
  });

  it('an imported enrollment is not pro-rated: its date is the import day (review H1)', async () => {
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([{ ...mockFee, proRateOnMidTermEntry: true }]);

    await service.handleEnrollment(
      { ...baseParams, termStartDate: '2026-01-01', termEndDate: '2026-12-31', entrySource: 'import' },
      mockContext,
    );

    expect(mockInvoicesService.generate).toHaveBeenCalledWith(
      'school-001',
      expect.objectContaining({ proRateDiscounts: [] }),
      mockContext,
    );
  });

  it('a returning student is billed in full', async () => {
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([{ ...mockFee, proRateOnMidTermEntry: true }]);

    await service.handleEnrollment(
      { ...baseParams, enrollmentType: 'returning', termStartDate: '2026-01-01', termEndDate: '2026-12-31' },
      mockContext,
    );

    expect(mockInvoicesService.generate).toHaveBeenCalledWith(
      'school-001',
      expect.objectContaining({ proRateDiscounts: [] }),
      mockContext,
    );
  });

  it('a join after the year ends bills the other fees and leaves the pro-rated one out, never at 0', async () => {
    const flagged = { ...mockFee, proRateOnMidTermEntry: true };
    const admission = { ...mockFee, feeStructureId: 'fee-002', name: 'Admission', frequency: 'one_time' };
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([flagged, admission]);

    await service.handleEnrollment(
      { ...baseParams, enrollmentDate: '2027-01-10', termStartDate: '2026-01-01', termEndDate: '2026-12-31' },
      mockContext,
    );

    expect(mockInvoicesService.generate).toHaveBeenCalledWith(
      'school-001',
      expect.objectContaining({ feeStructureIds: ['fee-002'] }),
      mockContext,
    );
  });

  it('should not apply pro-rate when proRateOnMidTermEntry is false', async () => {
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([mockFee]);

    await service.handleEnrollment({ ...baseParams, termStartDate: '2026-01-01', termEndDate: '2026-12-31' }, mockContext);

    expect(mockInvoicesService.generate).toHaveBeenCalledWith(
      'school-001',
      expect.objectContaining({ proRateDiscounts: [] }),
      mockContext,
    );
  });

  it('should not apply pro-rate when term dates are absent', async () => {
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([{ ...mockFee, proRateOnMidTermEntry: true }]);

    await service.handleEnrollment(baseParams, mockContext);

    expect(mockInvoicesService.generate).toHaveBeenCalledWith(
      'school-001',
      expect.objectContaining({ proRateDiscounts: [] }),
      mockContext,
    );
  });

  // --------------------------------------------------------------------------
  // Student name resolution fallback
  // --------------------------------------------------------------------------

  it('should resolve student name from identity when not provided', async () => {
    const noNameParams = { ...baseParams, studentName: undefined };
    mockIdentityClient.getStudentInfo.mockResolvedValue({ firstName: 'Resolved', lastName: 'Name' });

    await service.handleEnrollment(noNameParams, mockContext);

    expect(mockIdentityClient.getStudentInfo).toHaveBeenCalledWith('student-001', mockContext, { strict: true });
    expect(mockStudentAccountsService.getOrCreate).toHaveBeenCalledWith(
      'school-001', 'student-001', 'Resolved Name', mockContext,
    );
  });

  // --------------------------------------------------------------------------
  // F-10.4 — the invoice stores the academic-year LABEL, not academics' id
  // --------------------------------------------------------------------------
  describe('academic year label (FIN-2.11)', () => {
    const generatedYear = () => mockInvoicesService.generate.mock.calls[0][1].academicYear;

    it('the invoice is stamped with the year label identity reports for the id', async () => {
      await service.handleEnrollment(baseParams, mockContext);
      expect(generatedYear()).toBe('2083-84');
    });

    it('falls back to the label on a fee of that year when identity has no row', async () => {
      mockIdentityClient.getAcademicYears.mockResolvedValue(null);
      mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([{ ...mockFee, academicYearId: 'year-001', academicYear: '2083-84' }]);
      await service.handleEnrollment(baseParams, mockContext);
      expect(generatedYear()).toBe('2083-84');
    });

    it("bills the enrollment's year only: another year's auto-apply fee is skipped, not refused (FIN-2.10)", async () => {
      mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([
        { ...mockFee, feeStructureId: 'this-year', academicYearId: 'year-001', academicYear: '2083-84' },
        { ...mockFee, feeStructureId: 'last-year', academicYearId: 'year-000', academicYear: '2082-83' },
        { ...mockFee, feeStructureId: 'by-label', academicYear: '2083-84' },
        { ...mockFee, feeStructureId: 'no-year' },
      ]);
      await service.handleEnrollment(baseParams, mockContext);
      expect(mockInvoicesService.generate.mock.calls[0][1].feeStructureIds).toEqual(['this-year', 'by-label', 'no-year']);
    });

    it('bills nothing when every auto-apply fee belongs to another year', async () => {
      mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([{ ...mockFee, academicYearId: 'year-000', academicYear: '2082-83' }]);
      const res = await service.handleEnrollment(baseParams, mockContext);
      expect(res.feeCount).toBe(0);
      expect(mockInvoicesService.generate).not.toHaveBeenCalled();
    });

    it('keeps the id, with a warning, only when nothing names the year', async () => {
      mockIdentityClient.getAcademicYears.mockResolvedValue([]);
      await service.handleEnrollment(baseParams, mockContext);
      expect(generatedYear()).toBe('year-001');
    });
  });

  // --------------------------------------------------------------------------
  // CORE-1.B12 — withdrawal only touches a real student of the school
  // --------------------------------------------------------------------------

  it('does not bill an annual fee again when its bill carries the name the year had before a rename', async () => {
    mockIdentityClient.getAcademicYears.mockResolvedValue([{ yearId: 'year-001', name: '2083-renamed' }]);
    mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([{ ...mockFee, academicYearId: 'year-001', academicYear: '2083' }]);
    mockInvoicesService.listForStudents.mockResolvedValue({
      items: [{ id: 'inv-old', status: 'issued', academicYear: '2083', lineItems: [{ feeStructureId: 'fee-001' }] }],
      hasMore: false,
    });

    await service.handleEnrollment(baseParams, mockContext);

    expect(mockInvoicesService.generate).not.toHaveBeenCalled();
  });

  describe('handleWithdrawal (CORE-1.B12)', () => {
    const drafts = { items: [{ id: 'inv-1', status: 'draft' }, { id: 'inv-2', status: 'issued' }], hasMore: false };

    it('an unknown student cancels nothing and lists nothing', async () => {
      mockIdentityClient.getStudentInfo.mockResolvedValue(null);
      mockInvoicesService.listForStudents.mockResolvedValue(drafts);
      await expect(service.handleWithdrawal('school-001', 'student-404', mockContext)).resolves.toEqual({ cancelledCount: 0, skippedCount: 0 });
      expect(mockIdentityClient.getStudentInfo).toHaveBeenCalledWith('student-404', mockContext, { strict: true });
      expect(mockInvoicesService.listForStudents).not.toHaveBeenCalled();
      expect(mockInvoicesService.update).not.toHaveBeenCalled();
    });

    it('a student of another school cancels nothing', async () => {
      mockIdentityClient.getStudentInfo.mockResolvedValue({ firstName: 'T', lastName: 'S', schoolId: 'school-002' });
      mockInvoicesService.listForStudents.mockResolvedValue(drafts);
      await expect(service.handleWithdrawal('school-001', 'student-001', mockContext)).resolves.toEqual({ cancelledCount: 0, skippedCount: 0 });
      expect(mockInvoicesService.update).not.toHaveBeenCalled();
    });

    it('a real student of the school has drafts cancelled and active invoices skipped', async () => {
      mockIdentityClient.getStudentInfo.mockResolvedValue({ firstName: 'T', lastName: 'S', schoolId: 'school-001' });
      mockInvoicesService.listForStudents.mockResolvedValue(drafts);
      mockInvoicesService.update.mockResolvedValue({});
      await expect(service.handleWithdrawal('school-001', 'student-001', mockContext)).resolves.toEqual({ cancelledCount: 1, skippedCount: 1 });
      expect(mockInvoicesService.update).toHaveBeenCalledWith('school-001', 'inv-1', expect.objectContaining({ status: 'cancelled' }), mockContext);
    });

    it('an academics outage fails the webhook instead of reading as "no student"', async () => {
      mockIdentityClient.getStudentInfo.mockRejectedValue(new Error('unavailable'));
      await expect(service.handleWithdrawal('school-001', 'student-001', mockContext)).rejects.toThrow('unavailable');
      expect(mockInvoicesService.update).not.toHaveBeenCalled();
    });
  });

  describe('#1553 duplicate one-time/annual guard on enrollment webhook', () => {
    it('skips a one-time admission fee already billed by a prior bulk invoice even when enrollmentId is new', async () => {
      mockIdentityClient.getStudentInfo.mockResolvedValue({ firstName: 'A', lastName: 'B', schoolId: 'school-001' });
      mockIdentityClient.getAcademicYears.mockResolvedValue([{ yearId: 'yr-2083', name: '2083' }]);
      mockStudentAccountsService.getOrCreate.mockResolvedValue({ accountId: 'acc-1', studentId: 'student-001' });
      mockInvoicesService.listForStudents.mockResolvedValue({
        items: [
          {
            id: 'inv-bulk-1',
            invoiceId: 'inv-bulk-1',
            invoiceNumber: 'INV-BULK-1',
            status: 'issued',
            academicYear: '2083',
            lineItems: [{ feeStructureId: 'fs-admission', name: 'Admission Fee', amount: 5000 }],
          },
        ],
        hasMore: false,
      });
      mockFeeStructuresService.getEnrollmentFees.mockResolvedValue([
        { feeStructureId: 'fs-admission', name: 'Admission Fee', frequency: 'one_time', academicYear: '2083', amount: 5000 },
      ]);

      const res = await service.handleEnrollment(
        {
          tenantId: 'tenant-001',
          schoolId: 'school-001',
          studentId: 'student-001',
          gradeLevel: '1',
          enrollmentDate: '2026-04-15',
          academicYearId: 'yr-2083',
          enrollmentId: 'enr-new-99',
        },
        mockContext,
      );

      expect(res).toEqual({ accountId: 'acc-1', feeCount: 0 });
      expect(mockInvoicesService.generate).not.toHaveBeenCalled();
    });
  });
});
