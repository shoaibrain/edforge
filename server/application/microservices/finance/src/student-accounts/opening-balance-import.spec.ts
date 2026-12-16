/**
 * #1939 — previous dues from one file: the row check, the account decision,
 * writes through setOpeningBalance, and a rerun that converges.
 */
import { ConflictException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { openingBalanceImportSchema } from '@aibrains/shared-types';
import { checkBalanceRows, importAmount, openingBalanceImportResult } from './opening-balance-import';
import { StudentAccountsService } from './student-accounts.service';
import { StudentAccountsController } from './student-accounts.controller';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';

const SCHOOL = 'school-1';
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const S3 = '33333333-3333-4333-8333-333333333333';
const TODAY = '2026-12-17';

describe('importAmount', () => {
  it('reads money as sheets write it, in whole paisa', () => {
    expect([1500, '1,500.50', 'Rs 200', 'NPR 0', '0.1'].map(importAmount)).toEqual([1500, 1500.5, 200, 0, 0.1]);
    expect([-5, '1.234', 'abc', '', 10_000_001].map(importAmount)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
});

describe('checkBalanceRows', () => {
  it('fix rows say what to fix; an empty row is skipped; a good row takes the default date', () => {
    const out = checkBalanceRows([
      { studentId: S1, amount: '1,200' }, {}, { studentId: 'x', amount: 1 }, { studentId: S2, amount: 'lots' },
      { studentId: S2, amount: 1, asOf: '17/12/2026' }, { studentId: S2, amount: 1, asOf: '2027-01-01' }, { studentId: S2, amount: 1, note: 'n'.repeat(501) },
      { studentId: S1, amount: 5 },
    ], '2026-04-13', TODAY);
    expect(out.map((r) => [r.outcome, r.reasons[0]?.code])).toEqual([
      ['new', undefined], ['skip', 'empty_row'], ['fix', 'student_id_invalid'], ['fix', 'amount_invalid'],
      ['fix', 'as_of_invalid'], ['fix', 'as_of_future'], ['fix', 'note_too_long'], ['fix', 'repeated_in_file'],
    ]);
    expect(out[0]).toMatchObject({ studentId: S1, amount: 1200, asOf: '2026-04-13' });
    expect(out[7].reasons[0].otherRow).toBe(1);
  });
});

describe('StudentAccountsService.importOpeningBalances', () => {
  function build(accounts: Record<string, unknown>) {
    const service = Object.create(StudentAccountsService.prototype) as any;
    service.logger = { log: jest.fn() };
    service.tenantTimezone = jest.fn().mockResolvedValue('Asia/Kathmandu');
    service.dynamoDBClient = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockImplementation((_c, _t, key: string) => Promise.resolve(accounts[key.split('#')[2]])),
    };
    service.identityClient = {
      getStudentInfo: jest.fn().mockImplementation((id: string) => Promise.resolve(id === S3 ? { studentId: S3, schoolId: SCHOOL, firstName: 'Asha', lastName: 'Rai' } : null)),
    };
    service.getOrCreate = jest.fn().mockResolvedValue({ accountId: 'acc-new' });
    service.setOpeningBalance = jest.fn().mockResolvedValue({});
    return service;
  }
  const ctx = { tenantId: 't', userId: 'u' } as any;
  const accounts = { [S1]: { accountId: 'acc-1', openingBalance: 500 }, [S2]: { accountId: 'acc-2' } };
  const rows = [{ studentId: S1, amount: 500 }, { studentId: S2, amount: 900 }, { studentId: S3, amount: 300 }, { studentId: '44444444-4444-4444-8444-444444444444', amount: 1 }, { studentId: S1.replace('1111-4111', '1111-4112'), amount: 700 }];

  it('decides each row by its account and writes nothing on a dry run', async () => {
    const service = build({ ...accounts, [rows[4].studentId]: { accountId: 'acc-5', openingBalance: 100 } });
    const out = await service.importOpeningBalances(SCHOOL, { rows, asOf: '2026-04-13', dryRun: true }, ctx);
    expect(out.rows.map((r: any) => [r.outcome, r.reasons[0]?.code, r.accountId, r.previousAmount])).toEqual([
      ['skip', 'unchanged', 'acc-1', 500], ['new', undefined, 'acc-2', undefined], ['new', undefined, undefined, undefined],
      ['fix', 'student_not_in_school', undefined, undefined], ['update', undefined, 'acc-5', 100],
    ]);
    expect(service.setOpeningBalance).not.toHaveBeenCalled();
    expect(service.getOrCreate).not.toHaveBeenCalled();
    expect(out.written).toBe(0);
  });

  it('writes through setOpeningBalance, opening an account for a confirmed student; an unchanged balance is not written again', async () => {
    const service = build(accounts);
    const out = await service.importOpeningBalances(SCHOOL, { rows: rows.slice(0, 3), asOf: '2026-04-13' }, ctx);
    expect(service.getOrCreate).toHaveBeenCalledWith(SCHOOL, S3, 'Asha Rai', ctx);
    expect(service.setOpeningBalance.mock.calls).toEqual([
      [SCHOOL, 'acc-2', 900, '2026-04-13', undefined, ctx, { today: expect.any(String) }],
      [SCHOOL, 'acc-new', 300, '2026-04-13', undefined, ctx, { today: expect.any(String) }],
    ]);
    expect(service.tenantTimezone).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ written: 2, counts: { new: 2, update: 0, fix: 0, skip: 1 } });
  });

  it('a refusal by the one-account rule is a fix carrying its code; other errors fail the request', async () => {
    const service = build(accounts);
    service.setOpeningBalance = jest.fn().mockRejectedValue(new ConflictException({ code: 'OPENING_BALANCE_HAS_HISTORY', message: 'This account already has invoices' }));
    const out = await service.importOpeningBalances(SCHOOL, { rows: [rows[1]], asOf: '2026-04-13' }, ctx);
    expect(out.rows[0]).toMatchObject({ outcome: 'fix', reasons: [{ code: 'set_refused', errorCode: 'OPENING_BALANCE_HAS_HISTORY', message: 'This account already has invoices' }] });
    service.setOpeningBalance = jest.fn().mockRejectedValue(new Error('network'));
    await expect(service.importOpeningBalances(SCHOOL, { rows: [rows[1]], asOf: '2026-04-13' }, ctx)).rejects.toThrow('network');
  });
});

describe('openingBalanceImportResult', () => {
  it('counts outcomes and leaves the row date and note out', () => {
    const rows = checkBalanceRows([{ studentId: S1, amount: 10, note: 'old book' }], '2026-04-13', TODAY);
    expect(openingBalanceImportResult(rows, true, 0)).toEqual({
      dryRun: true, written: 0, counts: { new: 1, update: 0, fix: 0, skip: 0 },
      rows: [{ row: 1, outcome: 'new', reasons: [], studentId: S1, amount: 10 }],
    });
  });
});

describe('POST .../student-accounts/opening-balances/import', () => {
  it('needs billing:manage and finance staff, and caps at 100 rows', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, StudentAccountsController.prototype.importOpeningBalances) ?? [];
    expect(guards).toEqual(expect.arrayContaining([PermissionGuard, FinanceStaffGuard]));
    expect(openingBalanceImportSchema.safeParse({ rows: [{}], asOf: '2026-04-13' }).success).toBe(true);
    expect(openingBalanceImportSchema.safeParse({ rows: Array.from({ length: 101 }, () => ({})), asOf: '2026-04-13' }).success).toBe(false);
  });
});
