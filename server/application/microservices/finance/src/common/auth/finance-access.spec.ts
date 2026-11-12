import { classifyFinanceAccess, FINANCE_STAFF_ROLES } from './finance-access';

describe('classifyFinanceAccess', () => {
  it('the finance-staff roles are Principal, VicePrincipal and Accountant', () => {
    expect([...FINANCE_STAFF_ROLES].sort()).toEqual(['Accountant', 'Principal', 'VicePrincipal']);
  });

  it.each([
    [['Principal'], 'staff'],
    [['VicePrincipal'], 'staff'],
    [['Accountant'], 'staff'],
    [['Parent', 'Accountant'], 'staff'],
    [['Teacher', 'Principal'], 'staff'],
    [['Parent'], 'family'],
    [['Student'], 'family'],
    [['Teacher', 'Parent'], 'family'],
    [['Staff', 'Parent'], 'family'],
    [['Teacher'], 'none'],
    [['Staff'], 'none'],
    [['Counselor', 'Nurse'], 'none'],
    [[], 'none'],
  ])('%j → %s', (roles, expected) => {
    expect(classifyFinanceAccess(roles)).toBe(expected);
  });
});
