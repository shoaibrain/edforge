/**
 * fee-structures.service spec — P3.4 soft-warn grade-level validator.
 *
 * Locks the new resolution chain: enabledGradeLevels (P1) supersedes
 * gradeRange (legacy); a fee structure referencing codes outside the
 * school's configured set warns + saves rather than 400-ing the request.
 *
 * Pre-P3.4 behavior (`throw new BadRequestException`) was rejected per
 * architectural decision #3 — narrowing a school's enabledGradeLevels
 * would silently break previously-working fee-structure flows.
 */

import { ConflictException } from '@nestjs/common';
import { FeeStructuresService } from './fee-structures.service';
import { feeStructureEntityToDto } from '../common/mappers/fee-structure.mapper';
import { createFeeStructureEntity } from '../common/entities/fee-structure.entity';
import type { CreateFeeStructureDto } from '@aibrains/shared-types';

const ctx = {
  tenantId: 'tenant-x',
  userId: 'user-1',
  email: 'admin@example.com',
  role: 'TenantAdmin',
  jwtToken: 'jwt-x',
} as any;

const SCHOOL_ID = 'b8f7a7e3-1234-5678-90ab-cdef01234567';

function makeMockDdb() {
  return {
    getClient: jest.fn().mockResolvedValue({}),
    putItemWithAudit: jest.fn().mockResolvedValue(undefined),
    getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
    // The duplicate guard reads the year's active catalog; empty by default.
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  } as any;
}

function makeMockEvents() {
  return {
    publishFeeStructureCreated: jest.fn().mockResolvedValue(undefined),
  } as any;
}

function makeMockIdentity(schoolDetails: unknown) {
  return {
    validateSchoolExists: jest.fn().mockResolvedValue(true),
    getWorkspaceSettings: jest.fn().mockResolvedValue(null),
    getSchoolDetails: jest.fn().mockResolvedValue(schoolDetails),
  } as any;
}

function makeDto(gradeLevels: string[]): CreateFeeStructureDto {
  return {
    name: 'Tuition',
    feeType: 'tuition',
    amount: 5000,
    currency: 'NPR',
    frequency: 'annual',
    gradeLevels,
  } as CreateFeeStructureDto;
}

describe('FeeStructuresService.create — P3.4 grade-level soft-warn validator', () => {
  it('saves successfully when every code is in the school enabledGradeLevels', async () => {
    const identity = makeMockIdentity({
      gradeRange: { start: '1', end: '5' },
      enabledGradeLevels: ['PG', 'NUR', 'LKG', 'UKG', '1', '2', '3'],
    });
    const svc = new FeeStructuresService(makeMockDdb(), makeMockEvents(), identity);
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => {});

    await svc.create(SCHOOL_ID, makeDto(['PG', 'NUR']), ctx);

    expect(warn).not.toHaveBeenCalled();
  })

  it('warns + saves when a code is outside enabledGradeLevels (does NOT throw)', async () => {
    const identity = makeMockIdentity({
      gradeRange: { start: '1', end: '10' },
      enabledGradeLevels: ['1', '2', '3', '4', '5'],
    });
    const ddb = makeMockDdb();
    const svc = new FeeStructuresService(ddb, makeMockEvents(), identity);
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => {});

    await expect(
      svc.create(SCHOOL_ID, makeDto(['1', '2', '11', '12']), ctx),
    ).resolves.toBeDefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('11');
    expect(warn.mock.calls[0][0]).toContain('12');
    expect(warn.mock.calls[0][0]).not.toContain('"1"');  // valid codes not in warn message
    expect(ddb.putItemWithAudit).toHaveBeenCalledTimes(1);
    const [, fee, audit] = ddb.putItemWithAudit.mock.calls[0];
    expect(audit.Put.Item).toMatchObject({
      action: 'fee_structure.created',
      subjectType: 'FEE_STRUCTURE',
      subjectId: fee.feeStructureId,
      amount: fee.amount,
    });
  })

  it('prefers enabledGradeLevels over gradeRange when both are present', async () => {
    // gradeRange allows 1–10, but enabledGradeLevels is narrower (1–5).
    // The validator must use enabledGradeLevels (warn on '7') NOT gradeRange.
    const identity = makeMockIdentity({
      gradeRange: { start: '1', end: '10' },
      enabledGradeLevels: ['1', '2', '3', '4', '5'],
    });
    const svc = new FeeStructuresService(makeMockDdb(), makeMockEvents(), identity);
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => {});

    await svc.create(SCHOOL_ID, makeDto(['7']), ctx);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('7');
  })

  it('falls back to gradeRange slice when enabledGradeLevels is missing (legacy schools)', async () => {
    const identity = makeMockIdentity({
      gradeRange: { start: '1', end: '5' },
      // no enabledGradeLevels at all
    });
    const svc = new FeeStructuresService(makeMockDdb(), makeMockEvents(), identity);
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => {});

    await svc.create(SCHOOL_ID, makeDto(['7']), ctx);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('7');
  })

  it('falls back to gradeRange when enabledGradeLevels is an empty array', async () => {
    // Operator un-checked everything → empty array. Treat as "use legacy
    // gradeRange" rather than "no codes are valid" (which would warn on
    // every fee structure ever).
    const identity = makeMockIdentity({
      gradeRange: { start: '1', end: '5' },
      enabledGradeLevels: [],
    });
    const svc = new FeeStructuresService(makeMockDdb(), makeMockEvents(), identity);
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => {});

    await svc.create(SCHOOL_ID, makeDto(['3']), ctx);

    expect(warn).not.toHaveBeenCalled();
  })

  it('warns about transport failure when schoolDetails is null (post-validateSchoolExists)', async () => {
    // validateSchoolExists succeeded but getSchoolDetails returned null →
    // identity is reachable enough to confirm existence but the details
    // fetch failed. P3.4-review: log a DISTINCT warn (different from the
    // "out-of-range" warn) so ops sees the silent miss.
    const identity = makeMockIdentity(null);
    const svc = new FeeStructuresService(makeMockDdb(), makeMockEvents(), identity);
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => {});

    await svc.create(SCHOOL_ID, makeDto(['7']), ctx);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/getSchoolDetails returned null/);
    expect(warn.mock.calls[0][0]).toContain(SCHOOL_ID);
  })

  it('does NOT emit the transport warn when schoolDetails is populated but has no configured grades', async () => {
    // schoolDetails came back fine — just no enabledGradeLevels and no
    // gradeRange. resolveValidGradeCodes returns null → we skip validation
    // silently (no warn), distinct from the transport-failure case above.
    const identity = makeMockIdentity({});
    const svc = new FeeStructuresService(makeMockDdb(), makeMockEvents(), identity);
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => {});

    await svc.create(SCHOOL_ID, makeDto(['7']), ctx);

    expect(warn).not.toHaveBeenCalled();
  })

  it('skips validation when dto.gradeLevels is empty (fee applies to all)', async () => {
    const identity = makeMockIdentity({
      enabledGradeLevels: ['1', '2'],
    });
    const svc = new FeeStructuresService(makeMockDdb(), makeMockEvents(), identity);
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => {});

    await svc.create(SCHOOL_ID, makeDto([]), ctx);

    expect(warn).not.toHaveBeenCalled();
    // getSchoolDetails is gated on dto.gradeLevels.length > 0 — confirm
    // we didn't even call out to identity for an empty array
    expect(identity.getSchoolDetails).not.toHaveBeenCalled();
  })
});

describe('FeeStructuresService — one active copy of each fee', () => {
  const existing = {
    feeStructureId: 'fs-existing',
    schoolId: SCHOOL_ID,
    academicYear: '2083',
    name: 'Annual Tuition Fee',
    feeType: 'tuition',
    amount: 50000,
    frequency: 'annual',
    gradeLevels: ['2', '1'],
    isActive: true,
  };
  const dto = (overrides: Partial<CreateFeeStructureDto> = {}): CreateFeeStructureDto =>
    ({
      name: '  annual   tuition FEE ',
      academicYear: '2083',
      feeType: 'tuition',
      amount: 50000,
      currency: 'NPR',
      frequency: 'annual',
      gradeLevels: ['1', '2'],
      ...overrides,
    }) as CreateFeeStructureDto;

  function service(catalog: unknown[]) {
    const ddb = makeMockDdb();
    ddb.queryGSI.mockResolvedValue({ items: catalog, hasMore: false });
    const svc = new FeeStructuresService(ddb, makeMockEvents(), makeMockIdentity({ enabledGradeLevels: ['1', '2'] }));
    return { svc, ddb };
  }

  it('refuses a copy of an active fee with 409 naming it — name case/spacing and grade order do not make it different', async () => {
    const { svc, ddb } = service([existing]);

    const err = await svc.create(SCHOOL_ID, dto(), ctx).catch(e => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({
      code: 'FEE_STRUCTURE_DUPLICATE',
      existingFeeStructureId: 'fs-existing',
    });
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
    // The guard read the year's active catalog.
    expect(ddb.queryGSI.mock.calls[0][5]).toBe('isActive = :isActive AND academicYear = :academicYear');
    expect(ddb.queryGSI.mock.calls[0][6]).toEqual({ ':isActive': true, ':academicYear': '2083' });
  });

  it.each([
    ['amount', { amount: 55000 }],
    ['frequency', { frequency: 'monthly' }],
    ['grades', { gradeLevels: ['1', '2', '3'] }],
    ['fee type', { feeType: 'admission' }],
    ['name', { name: 'Annual Tuition Fee (Hostel)' }],
    ['enrollment types', { enrollmentTypes: ['new_admission'] }],
    ['auto-apply at enrollment', { autoApplyOnEnrollment: true }],
    ['tax', { taxRate: 13, taxType: 'vat' }],
    ['effective dates', { effectiveFrom: '2026-04-14' }],
  ] as const)('creates a fee that differs by %s', async (_label, change) => {
    const { svc, ddb } = service([existing]);

    await svc.create(SCHOOL_ID, dto(change as Partial<CreateFeeStructureDto>), ctx);

    expect(ddb.putItemWithAudit).toHaveBeenCalledTimes(1);
  });

  it('a stored row with the create defaults is still the same fee as a DTO that leaves them out', async () => {
    const stored = { ...existing, taxRate: 0, taxType: 'none', autoApplyOnEnrollment: false, enrollmentTypes: [] };
    const { svc, ddb } = service([stored]);

    await expect(svc.create(SCHOOL_ID, dto(), ctx)).rejects.toBeInstanceOf(ConflictException);
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('listActiveForYear reads every page, not just the first', async () => {
    const ddb = makeMockDdb();
    ddb.queryGSI
      .mockResolvedValueOnce({ items: [{ feeStructureId: 'a' }], hasMore: true, lastEvaluatedKey: Buffer.from('{"k":1}').toString('base64') })
      .mockResolvedValueOnce({ items: [], hasMore: true, lastEvaluatedKey: Buffer.from('{"k":2}').toString('base64') })
      .mockResolvedValueOnce({ items: [{ feeStructureId: 'b' }], hasMore: false });
    const svc = new FeeStructuresService(ddb, makeMockEvents(), makeMockIdentity(null));

    const fees = await svc.listActiveForYear(SCHOOL_ID, '2083', ctx);

    expect(fees.map(f => f.feeStructureId)).toEqual(['a', 'b']);
    expect(ddb.queryGSI.mock.calls.map((c: unknown[]) => c[10])).toEqual([undefined, { k: 1 }, { k: 2 }]);
  });
});

describe('FeeStructuresService.getEnrollmentFees (review L7)', () => {
  it('reads every page of the partition, so an auto-apply fee on a later page is billed', async () => {
    const fee = (id: string, gradeLevels: string[] = []) => ({ feeStructureId: id, gradeLevels, enrollmentTypes: [] });
    const cursor = Buffer.from(JSON.stringify({ k: 'next' })).toString('base64');
    const ddb = makeMockDdb();
    ddb.queryGSI
      .mockResolvedValueOnce({ items: [fee('a')], hasMore: true, lastEvaluatedKey: cursor })
      .mockResolvedValueOnce({ items: [fee('b', ['5']), fee('c', ['6'])], hasMore: false });
    const svc = new FeeStructuresService(ddb, makeMockEvents(), makeMockIdentity(null));

    const fees = await svc.getEnrollmentFees(SCHOOL_ID, '5', ctx);

    expect(fees.map((f) => f.feeStructureId)).toEqual(['a', 'b']);
    expect(ddb.queryGSI).toHaveBeenCalledTimes(2);
    expect(ddb.queryGSI.mock.calls[0][8]).toBeUndefined();
    expect(ddb.queryGSI.mock.calls[1][10]).toEqual({ k: 'next' });
  });
});


describe('FeeStructuresService — opt-in fees (#1589)', () => {
  it('never auto-applies an opt-in fee at enrollment: a new student has no assignment', async () => {
    const ddb = makeMockDdb();
    ddb.queryGSI.mockResolvedValueOnce({
      items: [
        { feeStructureId: 'grade', gradeLevels: [], enrollmentTypes: [], assignmentMode: 'grade' },
        { feeStructureId: 'legacy', gradeLevels: [], enrollmentTypes: [] },
        { feeStructureId: 'bus', gradeLevels: [], enrollmentTypes: [], assignmentMode: 'opt_in' },
      ],
      hasMore: false,
    });
    const svc = new FeeStructuresService(ddb, makeMockEvents(), makeMockIdentity(null));

    const fees = await svc.getEnrollmentFees(SCHOOL_ID, '5', ctx);

    expect(fees.map((f) => f.feeStructureId)).toEqual(['grade', 'legacy']);
  });

  it('a fee stored before assignmentMode existed reads as a grade fee', () => {
    const entity = { feeStructureId: 'x', gradeLevels: [], academicYearId: 'ay' } as any;
    expect(feeStructureEntityToDto(entity).assignmentMode).toBe('grade');
    expect(feeStructureEntityToDto({ ...entity, assignmentMode: 'opt_in' }).assignmentMode).toBe('opt_in');
  });

  it('a create defaults to grade and stores opt_in when asked', () => {
    const base = { name: 'Bus', academicYear: '2083', academicYearId: 'ay', feeType: 'transport', amount: 400, frequency: 'monthly', effectiveFrom: '2026-04-14' } as any;
    expect(createFeeStructureEntity('t', 's', base, 'u').assignmentMode).toBe('grade');
    expect(createFeeStructureEntity('t', 's', { ...base, assignmentMode: 'opt_in' }, 'u').assignmentMode).toBe('opt_in');
  });
});
