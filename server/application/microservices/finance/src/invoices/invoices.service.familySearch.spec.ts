import { InvoicesService } from './invoices.service';

describe('InvoicesService.studentsMatchingSearch (a family caller searching their own students)', () => {
  it('matches each linked student on their own record, never the school roster', async () => {
    const identity = {
      getStudentInfo: jest.fn(async (id: string) =>
        id === 'a' ? { studentId: 'a', firstName: 'Sītā', lastName: 'Rai', studentNumber: 'SN-1' }
          : id === 'b' ? { studentId: 'b', firstName: 'Ram', lastName: 'Thapa' } : null),
      getStudentDirectoryBySchool: jest.fn(),
    };
    const svc = new InvoicesService({} as any, {} as any, identity as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const ctx = { tenantId: 't', userId: 'parent', role: 'Parent', jwtToken: 'j' } as any;

    expect(await svc.studentsMatchingSearch('sita', ['a', 'b', 'gone'], ctx)).toEqual(['a']);
    expect(await svc.studentsMatchingSearch('sn-1', ['a', 'b'], ctx)).toEqual(['a']);
    expect(await svc.studentsMatchingSearch('thapa', ['a', 'b'], ctx)).toEqual(['b']);
    expect(identity.getStudentDirectoryBySchool).not.toHaveBeenCalled();
  });
});
