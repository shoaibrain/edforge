/**
 * Statement routes on `StudentAccountsController`.
 *
 * Two properties worth pinning beyond "it returns the thing":
 *
 *  1. **Ownership is enforced before the render.** A parent must not be able
 *     to pull another family's balance, and a 403-bound request must not spend
 *     render budget first. The PDF path is the expensive one, so the ordering
 *     is asserted, not just the presence of the check.
 *  2. **The PDF leaves no cacheable copy.** The bytes carry a family's
 *     balance and the embedded logo arrives on a short-TTL presigned URL.
 */

import { StudentAccountsController } from './student-accounts.controller';

const SCHOOL_ID = 'school-a';
const ACCOUNT_ID = 'acc-1';
const STUDENT_ID = 'stu-1';

const tenant: any = { tenantId: 'tenant-x', userId: 'user-1', role: 'TenantAdmin' };

function makeReq(): any {
  return { headers: {}, ip: '203.0.113.42', get: () => 'TestAgent/1.0' };
}

function makeRes() {
  return {
    set: jest.fn(),
    send: jest.fn(),
  } as any;
}

const statement = {
  accountId: ACCOUNT_ID,
  studentId: STUDENT_ID,
  schoolId: SCHOOL_ID,
  studentName: 'ABISHEK THAKUR',
  currency: 'NPR',
  periodFrom: '2026-11-01',
  periodTo: '2026-11-30',
  previousBalance: 22550,
  lines: [],
  periodCharges: 4100,
  periodPayments: 0,
  closingBalance: 26650,
  truncated: false,
  generatedAt: '2026-11-30T10:00:00Z',
};

describe('StudentAccountsController — statement routes', () => {
  let controller: StudentAccountsController;
  let accounts: any;
  let statements: any;
  let identityClient: any;
  let calls: string[];

  beforeEach(() => {
    calls = [];
    accounts = {
      getByAccountId: jest.fn().mockImplementation(async () => {
        calls.push('getAccount');
        return { id: ACCOUNT_ID, studentId: STUDENT_ID, schoolId: SCHOOL_ID };
      }),
    };
    statements = {
      getStatement: jest.fn().mockImplementation(async () => {
        calls.push('getStatement');
        return statement;
      }),
      getStatementPdf: jest.fn().mockImplementation(async () => {
        calls.push('render');
        return { buffer: Buffer.from('%PDF-1.7 fake'), statement };
      }),
    };
    identityClient = {
      enforceStudentOwnership: jest.fn().mockImplementation(async () => {
        calls.push('enforceOwnership');
      }),
    };
    controller = new StudentAccountsController(accounts, statements, identityClient);
  });

  describe('GET :accountId/statement', () => {
    it('enforces ownership before building the statement', async () => {
      await controller.getStatement(
        SCHOOL_ID,
        ACCOUNT_ID,
        '2026-11-01',
        '2026-11-30',
        tenant,
        makeReq(),
      );

      expect(identityClient.enforceStudentOwnership).toHaveBeenCalledWith(
        STUDENT_ID,
        SCHOOL_ID,
        expect.anything(),
      );
      expect(calls.indexOf('enforceOwnership')).toBeLessThan(calls.indexOf('getStatement'));
    });

    it('passes the requested period straight through', async () => {
      await controller.getStatement(
        SCHOOL_ID,
        ACCOUNT_ID,
        '2026-10-18',
        '2026-11-16',
        tenant,
        makeReq(),
      );

      expect(statements.getStatement).toHaveBeenCalledWith(
        SCHOOL_ID,
        ACCOUNT_ID,
        expect.anything(),
        { from: '2026-10-18', to: '2026-11-16' },
      );
    });

    it('does not reach the service when ownership is refused', async () => {
      identityClient.enforceStudentOwnership.mockRejectedValue(new Error('forbidden'));

      await expect(
        controller.getStatement(SCHOOL_ID, ACCOUNT_ID, undefined as any, undefined as any, tenant, makeReq()),
      ).rejects.toThrow('forbidden');

      expect(statements.getStatement).not.toHaveBeenCalled();
    });
  });

  describe('GET :accountId/statement/pdf', () => {
    it('enforces ownership before spending render budget', async () => {
      await controller.getStatementPdf(
        SCHOOL_ID,
        ACCOUNT_ID,
        '2026-11-01',
        '2026-11-30',
        tenant,
        makeReq(),
        makeRes(),
      );

      expect(calls).toEqual(['getAccount', 'enforceOwnership', 'render']);
    });

    it('never renders for a request that fails the ownership check', async () => {
      identityClient.enforceStudentOwnership.mockRejectedValue(new Error('forbidden'));

      await expect(
        controller.getStatementPdf(
          SCHOOL_ID,
          ACCOUNT_ID,
          undefined as any,
          undefined as any,
          tenant,
          makeReq(),
          makeRes(),
        ),
      ).rejects.toThrow('forbidden');

      expect(statements.getStatementPdf).not.toHaveBeenCalled();
    });

    it('sends the PDF inline and keeps it out of shared caches', async () => {
      const res = makeRes();

      await controller.getStatementPdf(
        SCHOOL_ID,
        ACCOUNT_ID,
        '2026-11-01',
        '2026-11-30',
        tenant,
        makeReq(),
        res,
      );

      const headers = res.set.mock.calls[0][0];
      expect(headers['Content-Type']).toBe('application/pdf');
      expect(headers['Cache-Control']).toBe('private, no-store');
      expect(headers['Content-Disposition']).toContain('inline');
      // The period end is in the filename so a family can tell two
      // statements apart in a downloads folder.
      expect(headers['Content-Disposition']).toContain('2026-11-30');
      expect(Number(headers['Content-Length'])).toBeGreaterThan(0);
      expect(res.send).toHaveBeenCalledWith(expect.any(Buffer));
    });
  });
});
