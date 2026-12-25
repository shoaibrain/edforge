/**
 * CORE-4.B09 (GP-06): `X-Role-Context` picks which role a staff+family caller
 * acts in. A Teacher+Parent gets the Teacher (section) scope by default and
 * the Parent scope with `X-Role-Context: Parent`; a role not held is 403.
 */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DataScopeService, type DataScope } from './data-scope.service';
import { IdentityClientService } from './identity-client.service';
import { roleContextMiddleware, requestedRoleContext, runWithRoleContext } from '../role-context';

const SCHOOL = 'bbbbbbbb-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'u1', email: '', role: 'TenantUser', jwtToken: 'j' };
const TEACHER: DataScope = { type: 'section', schoolId: SCHOOL, sectionIds: ['sec-1'], studentIds: ['class-kid'], role: 'Teacher' };
const PARENT: DataScope = { type: 'student', schoolId: SCHOOL, studentIds: ['own-kid'], role: 'Parent' };

function service(held: { role: string; roles?: string[]; staffId?: string }) {
  const identity = { getUserRole: jest.fn().mockResolvedValue(held) };
  const svc = new DataScopeService(identity as never, {} as never);
  jest.spyOn(svc as never, 'resolveTeacherScope' as never).mockResolvedValue(TEACHER as never);
  jest.spyOn(svc as never, 'resolveParentScope' as never).mockResolvedValue(PARENT as never);
  jest.spyOn(svc as never, 'resolveStudentScope' as never).mockResolvedValue({ type: 'student', schoolId: SCHOOL, studentIds: ['me'], role: 'Student' } as never);
  return { svc, identity };
}
const scope = (svc: DataScopeService, header?: string) => runWithRoleContext(header, () => svc.resolveScope('u1', SCHOOL, ctx));

describe('DataScopeService and X-Role-Context (CORE-4.B09)', () => {
  const teacherParent = { role: 'Teacher', roles: ['Teacher', 'Parent'], staffId: 'staff-1' };

  it('a Teacher+Parent gets the Teacher scope by default, and with Staff', async () => {
    const { svc } = service(teacherParent);
    await expect(scope(svc)).resolves.toEqual(TEACHER);
    await expect(scope(svc, 'Staff')).resolves.toEqual(TEACHER);
  });

  it('with X-Role-Context: Parent the same person gets the Parent scope; the cache keeps the two apart', async () => {
    const { svc } = service(teacherParent);
    await expect(scope(svc)).resolves.toEqual(TEACHER);
    await expect(scope(svc, 'Parent')).resolves.toEqual(PARENT);
    await expect(scope(svc)).resolves.toEqual(TEACHER);
  });

  it('a role the caller does not hold at the school is 403 ROLE_CONTEXT_NOT_HELD', async () => {
    const { svc } = service(teacherParent);
    const err = await scope(svc, 'Student').catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({ code: 'ROLE_CONTEXT_NOT_HELD' });
    await expect(scope(service({ role: 'Parent', roles: ['Parent'] }).svc, 'Staff')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a value that is not a role context is 400 INVALID_ROLE_CONTEXT', async () => {
    const err = await scope(service(teacherParent).svc, 'Principal').catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'INVALID_ROLE_CONTEXT' });
  });

  it('Staff on a Principal+Parent is the school scope; an older response with only `role` holds just that role', async () => {
    await expect(scope(service({ role: 'Principal', roles: ['Principal', 'Parent'] }).svc, 'Staff')).resolves.toEqual({ type: 'school', schoolId: SCHOOL, role: 'Principal' });
    await expect(scope(service({ role: 'Teacher', staffId: 's' }).svc, 'Parent')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it.each(['Librarian', 'Support'])('a %s has no students in scope', async (role) => {
    await expect(scope(service({ role }).svc)).resolves.toEqual({ type: 'section', schoolId: SCHOOL, sectionIds: [], studentIds: [], role });
  });

  it('TenantAdmin is not affected by the header', async () => {
    const { svc } = service(teacherParent);
    await expect(runWithRoleContext('Parent', () => svc.resolveScope('u1', SCHOOL, { ...ctx, role: 'TenantAdmin' })))
      .resolves.toEqual({ type: 'school', schoolId: SCHOOL, role: 'TenantAdmin' });
  });
});

describe('roleContextMiddleware (CORE-4.B09)', () => {
  it('keeps the header for the rest of the request, and nothing when absent', () => {
    const seen: Array<string | undefined> = [];
    roleContextMiddleware({ headers: { 'x-role-context': ' Parent ' } } as never, {} as never, () => { seen.push(requestedRoleContext()); });
    roleContextMiddleware({ headers: {} } as never, {} as never, () => { seen.push(requestedRoleContext()); });
    expect(seen).toEqual(['Parent', undefined]);
    expect(requestedRoleContext()).toBeUndefined();
  });
});

describe('IdentityClientService.getUserRole carries every role held (CORE-4.B09)', () => {
  function client(data: Record<string, unknown>) {
    const http = { get: jest.fn().mockResolvedValue({ data }) };
    return new IdentityClientService(http as never);
  }
  const c = { tenantId: 't', userId: 'u1', jwtToken: 'j' } as never;

  it('returns roles[] from the identity response', async () => {
    await expect(client({ role: 'Parent', roles: ['Parent', 'Student'] }).getUserRole('u1', SCHOOL, c)).resolves.toMatchObject({ role: 'Parent', roles: ['Parent', 'Student'] });
  });

  it('a response without roles, or with a roles[] that lacks role, holds just `role`', async () => {
    await expect(client({ role: 'Parent' }).getUserRole('u1', SCHOOL, c)).resolves.toMatchObject({ roles: ['Parent'] });
    await expect(client({ role: 'Parent', roles: ['Principal'] }).getUserRole('u1', SCHOOL, c)).resolves.toMatchObject({ roles: ['Parent'] });
  });
});
