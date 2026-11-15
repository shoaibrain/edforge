import { bsReadWindow, checkAgreements, type AgreementRows } from './agreements';
import { reconcile } from './reconcile';

const T = 'tenant-1';
const S = 'school-1';
const agreement = (over: Record<string, unknown> = {}) => ({
  tenantId: T, schoolId: S, agreementId: 'ag-1', status: 'active', studentIds: ['st-1', 'st-2'],
  coveredFeeTypes: ['tuition'], effectiveFrom: '2026-09-01', effectiveTo: '2027-06-30', ...over,
});
const invoice = (over: Record<string, unknown> = {}) => ({
  tenantId: T, schoolId: S, invoiceId: 'inv-1', studentId: 'st-1', status: 'issued', issuedDate: '2026-11-01',
  lineItems: [{ feeStructureId: 'fs-tuition', feeType: 'tuition' }], ...over,
});
const rows = (over: Partial<AgreementRows> = {}): AgreementRows => ({
  agreements: [], locks: [], invoices: [], feeTypes: new Map(), ...over,
});
const checks = (r: AgreementRows) => checkAgreements(r).map((f) => f.check).sort();

describe('checkAgreements (FIN-AG.3)', () => {
  it('a priced agreement with a held lock and no catalog line under it is clean', () => {
    expect(checkAgreements(rows({
      agreements: [agreement()],
      locks: [{ tenantId: T, schoolId: S, studentId: 'st-1', agreementId: 'ag-1' }],
      invoices: [invoice({ agreementId: 'ag-1', agreementChainId: 'ag-1', lineItems: [{ agreementId: 'ag-1' }] })],
    }))).toEqual([]);
  });

  it('AGREEMENT_DATE_OUT_OF_RANGE: active and draft rows with BS-typed dates, not cancelled ones', () => {
    const bs = { effectiveFrom: '2083-07-23', effectiveTo: '2083-12-30' };
    expect(checks(rows({ agreements: [agreement({ ...bs, status: 'draft' })] }))).toEqual(['AGREEMENT_DATE_OUT_OF_RANGE']);
    expect(checks(rows({ agreements: [agreement({ ...bs, status: 'cancelled' })] }))).toEqual([]);
    expect(checks(rows({ agreements: [agreement({ effectiveFrom: '2026-01-01', effectiveTo: '2027-06-30', status: 'draft' })] })))
      .toEqual(['AGREEMENT_DATE_OUT_OF_RANGE']);
  });

  it('AGREEMENT_NEVER_PRICED: an active agreement no live invoice of its chain carries', () => {
    expect(checks(rows({ agreements: [agreement()] }))).toEqual(['AGREEMENT_NEVER_PRICED']);
    expect(checks(rows({ agreements: [agreement()], invoices: [invoice({ agreementId: 'ag-1', status: 'cancelled', lineItems: [] })] })))
      .toEqual(['AGREEMENT_NEVER_PRICED']);
    expect(checks(rows({
      agreements: [agreement({ agreementId: 'ag-2', versionParentId: 'ag-1' })],
      invoices: [invoice({ agreementId: 'ag-1', agreementChainId: 'ag-1', lineItems: [] })],
    }))).toEqual([]);
  });

  it('CATALOG_LINE_UNDER_AGREEMENT: once per invoice and chain, for covered fee types and students in the window', () => {
    const priced = invoice({ invoiceId: 'inv-0', agreementId: 'ag-1', agreementChainId: 'ag-1', lineItems: [{ agreementId: 'ag-1' }] });
    const twoLines = invoice({ lineItems: [{ feeStructureId: 'a', feeType: 'tuition' }, { feeStructureId: 'b' }] });
    const found = checkAgreements(rows({
      agreements: [agreement(), agreement({ agreementId: 'ag-old', versionParentId: 'ag-1', status: 'superseded' })],
      invoices: [priced, twoLines],
      feeTypes: new Map([['b', 'tuition']]),
    }));
    expect(found).toEqual([expect.objectContaining({ check: 'CATALOG_LINE_UNDER_AGREEMENT', invoiceId: 'inv-1', actual: 2 })]);

    const none = (inv: Record<string, unknown>) =>
      checkAgreements(rows({ agreements: [agreement()], invoices: [priced, invoice(inv)] }))
        .filter((f) => f.check === 'CATALOG_LINE_UNDER_AGREEMENT');
    expect(none({ studentId: 'st-9' })).toEqual([]);
    expect(none({ issuedDate: '2027-07-01' })).toEqual([]);
    expect(none({ status: 'draft' })).toEqual([]);
    expect(none({ status: 'cancelled' })).toEqual([]);
    expect(none({ lineItems: [{ feeType: 'transport' }] })).toEqual([]);
    expect(none({ lineItems: [{ feeType: 'tuition', isCustom: true }] })).toEqual([]);
  });

  it('a cancelled agreement counts only for the students it priced (S4), not after a cancel before billing (T14)', () => {
    const cancelled = agreement({ status: 'cancelled' });
    const priced = invoice({ invoiceId: 'inv-0', agreementId: 'ag-1', agreementChainId: 'ag-1', lineItems: [{ agreementId: 'ag-1' }] });
    expect(checks(rows({ agreements: [cancelled], invoices: [priced, invoice()] }))).toEqual(['CATALOG_LINE_UNDER_AGREEMENT']);
    expect(checks(rows({ agreements: [cancelled], invoices: [invoice()] }))).toEqual([]);
  });

  it('a window stored in BS is also read as BS (S5)', () => {
    expect(bsReadWindow({ effectiveFrom: '2082-04-01', effectiveTo: '2083-03-31' })).toEqual({ from: '2025-07-16', to: '2026-07-15' });
    expect(bsReadWindow({ effectiveFrom: '2026-09-01', effectiveTo: '2027-06-30' })).toBeUndefined();
    const found = checkAgreements(rows({
      agreements: [agreement({ effectiveFrom: '2082-04-01', effectiveTo: '2083-03-31' })],
      invoices: [invoice({ issuedDate: '2026-01-15' })],
    }));
    expect(found.map((f) => f.check).sort()).toEqual(['AGREEMENT_DATE_OUT_OF_RANGE', 'AGREEMENT_NEVER_PRICED', 'CATALOG_LINE_UNDER_AGREEMENT']);
    expect(found.find((f) => f.check === 'CATALOG_LINE_UNDER_AGREEMENT')!.detail).toContain('read as BS');
  });

  it('AGREEMENT_LOCK_ORPHANED: a lock whose holder is missing, not active, or does not name the student', () => {
    const lock = (agreementId: string, studentId = 'st-1') => ({ tenantId: T, schoolId: S, studentId, agreementId });
    const priced = invoice({ agreementId: 'ag-1', agreementChainId: 'ag-1', lineItems: [] });
    const orphans = checkAgreements(rows({
      agreements: [agreement(), agreement({ agreementId: 'ag-c', status: 'cancelled' })],
      invoices: [priced],
      locks: [lock('ag-1'), lock('ag-1', 'st-9'), lock('ag-c'), lock('ag-gone')],
    })).filter((f) => f.check === 'AGREEMENT_LOCK_ORPHANED');
    expect(orphans.map((f) => `${f.agreementId}/${f.studentId}`)).toEqual(['ag-1/st-9', 'ag-c/st-1', 'ag-gone/st-1']);
  });

  it('reconcile() runs these checks when given agreement rows, and not otherwise', () => {
    const r = rows({ agreements: [agreement()] });
    expect(reconcile([], [], [], [], [], undefined, { agreements: r }).map((v) => v.check)).toEqual(['AGREEMENT_NEVER_PRICED']);
    expect(reconcile([], [], [], [], [])).toEqual([]);
  });
});
