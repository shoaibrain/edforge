import { FamiliesService } from './families.service';
import { StudentFamilyController } from './families.controller';
import { FAMILY_READER_ROLE_KEY, FamiliesStaffOnlyGuard } from './families-staff-only.guard';

const contact = { name: 'Payer Person', phone: '+1 555 0100', email: 'payer@example.com' };
const family = { familyId: 'f1', schoolId: 's1', name: 'Sample family', primaryContact: contact, notes: 'office note', createdBy: 'u', createdAt: 't', updatedAt: 't' };
const guardian = (userId: string, extra: Record<string, unknown> = {}) => ({ userId, firstName: 'Other', lastName: 'Adult', ...extra });
const payer = (extra: Record<string, unknown> = {}) => ({ userId: 'payer-u', firstName: 'Payer', lastName: 'Person', phone: '15550100', ...extra });

function service(guardians: unknown[], others: { studentId: string; guardians: unknown[] }[] = [], tenant?: unknown[]) {
  const db = {
    getClient: jest.fn().mockResolvedValue({}),
    getSystemClient: () => ({}),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: tenant && prefix === 'STUDENT#' ? tenant : others.map(({ studentId }) => ({ studentId, studentName: studentId })) })),
    batchGetItems: jest.fn().mockResolvedValue(others),
    getItem: jest.fn().mockResolvedValue({ studentId: 'kid', guardians }),
  };
  const s = new FamiliesService(db as never, {} as never, {} as never);
  (s as any).findLiveFamilyForStudent = jest.fn().mockResolvedValue(family);
  return s;
}
const read = async (opts: Record<string, unknown>, guardians: unknown[] = [], others: { studentId: string; guardians: unknown[] }[] = []) =>
  (await service(guardians, others).getStudentFamily('kid', 's1', { tenantId: 't', userId: 'me', jwtToken: 'j' } as never, opts)).family!;

describe("a student's family read, by reader", () => {
  it.each(['TenantAdmin', 'Principal', 'VicePrincipal', 'Staff', 'Accountant', 'Counselor', 'Nurse', 'Teacher', undefined])(
    'gives %s what the student record would', async (role) => {
      const getStudentFamily = jest.fn();
      const controller = new StudentFamilyController({ getStudentFamily } as never);
      const req = { headers: {}, [FAMILY_READER_ROLE_KEY]: role } as never;
      await controller.getStudentFamily('kid', 's1', { userId: 'me', tenantId: 't', globalRole: role === 'TenantAdmin' ? role : 'TenantUser' } as never, req);
      expect(getStudentFamily.mock.calls[0][3]).toEqual({ fullContact: !!role && role !== 'Teacher' });
    });

  it('keeps the number and drops the email without full contact', async () => {
    expect((await read({ fullContact: false })).primaryContact).toEqual({ name: contact.name, phone: contact.phone });
    expect((await read({ fullContact: true })).primaryContact).toEqual(contact);
  });

  it("shows a guardian the contact of their own child's unrestricted guardian, without staff notes", async () => {
    const out = await read({ siblingsLinkedTo: 'me' }, [guardian('me'), payer()]);
    expect(out.primaryContact).toEqual(contact);
    expect(out).not.toHaveProperty('notes');
  });

  it.each([
    ['is restricted', [guardian('me'), payer({ contactRestricted: true })]],
    ['is not a guardian of their child', [guardian('me')]],
    ['matches two guardians and one is restricted', [guardian('me'), payer(), payer({ userId: 'second-u', contactRestricted: true })]],
  ])('gives a guardian only the name when the contact %s', async (_n, guardians) => {
    expect((await read({ siblingsLinkedTo: 'me' }, guardians)).primaryContact).toEqual({ name: contact.name });
  });

  it("does not count a guardian of a sibling who is not the reader's child", async () => {
    const out = await read({ siblingsLinkedTo: 'me' }, [guardian('me')], [{ studentId: 'half-sibling', guardians: [payer()] }]);
    expect(out.primaryContact).toEqual({ name: contact.name });
  });

  it('gives a guardian only the name when the contact is marked on a child who is not theirs', async () => {
    const s = service([guardian('me'), payer()], [], [{ guardians: [payer({ contactRestricted: true })] }]);
    const { family: out } = await s.getStudentFamily('kid', 's1', { tenantId: 't', userId: 'me', jwtToken: 'j' } as never, { siblingsLinkedTo: 'me' });
    expect(out!.primaryContact).toEqual({ name: contact.name });
  });

  it('shows a restricted guardian their own contact', async () => {
    expect((await read({ siblingsLinkedTo: 'payer-u' }, [payer({ contactRestricted: true })])).primaryContact).toEqual(contact);
  });
});

describe('the family guard', () => {
  it.each(['Principal', 'Accountant', 'Teacher'])('passes on the %s role it allowed', async (role) => {
    const guard = new FamiliesStaffOnlyGuard(
      { getUserRole: jest.fn().mockResolvedValue({ role }) } as never,
      { resolveScope: jest.fn().mockResolvedValue({}), isStudentInScope: () => true } as never,
    );
    const req = { user: { userId: 'me', tenantId: 't', globalRole: 'TenantUser' }, params: { studentId: 'kid' }, query: { schoolId: 's1' }, headers: {} } as Record<string, unknown>;
    await expect(guard.canActivate({ switchToHttp: () => ({ getRequest: () => req }) } as never)).resolves.toBe(true);
    expect(req[FAMILY_READER_ROLE_KEY]).toBe(role);
  });
});
