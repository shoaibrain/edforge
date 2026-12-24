import { BadRequestException, NotFoundException } from '@nestjs/common';
import { SchoolSearchController, staffRow } from './school-search.controller';

const SCHOOL = '11111111-1111-4111-8111-111111111111';
const tenant = { userId: 'u-1', tenantId: 't-1', email: 'x@example.test', globalRole: 'Principal' };
const req = { headers: { authorization: 'Bearer jwt' } };
const ann = {
  staffId: 'st-1', firstName: 'Ann', lastSurname: 'Lee', email: 'ann@example.test', phone: '9801234567',
  role: 'Teacher', title: 'Mathematics teacher', departmentName: 'Science', primarySchoolId: SCHOOL,
};

function build() {
  const staffService = { listStaffBySchool: jest.fn().mockResolvedValue({ items: [ann], hasMore: true }) };
  const staffReadScope = { view: jest.fn(async (items: unknown[]) => items) };
  return { controller: new SchoolSearchController(staffService as never, staffReadScope as never), staffService, staffReadScope };
}

describe('SchoolSearchController (#2401)', () => {
  it('searches the school staff directory through its matcher and projection, as rows without phone or email', async () => {
    const { controller, staffService, staffReadScope } = build();
    const res = await controller.search(SCHOOL, { q: ' lee ', limit: '3' }, tenant as never, req as never);
    expect(staffService.listStaffBySchool).toHaveBeenCalledWith(SCHOOL, expect.objectContaining({ globalRole: 'Principal', jwtToken: 'jwt' }), { search: 'lee', limit: 3 });
    expect(staffReadScope.view).toHaveBeenCalledWith([ann], expect.objectContaining({ userId: 'u-1' }));
    expect(res).toEqual({
      schoolId: SCHOOL,
      q: 'lee',
      groups: { staff: { items: [{ id: 'st-1', kind: 'staff', schoolId: SCHOOL, title: 'Ann Lee', subtitle: 'Mathematics teacher · Science', open: { staffId: 'st-1' } }], hasMore: true } },
    });
    expect(JSON.stringify(res)).not.toMatch(/9801234567|@example\.test/);
  });

  it('defaults limit to 5', async () => {
    const { controller, staffService } = build();
    await controller.search(SCHOOL, { q: 'lee' }, tenant as never, req as never);
    expect(staffService.listStaffBySchool).toHaveBeenCalledWith(SCHOOL, expect.anything(), { search: 'lee', limit: 5 });
  });

  it.each([[{}], [{ q: 'l' }], [{ q: 'lee', limit: '50' }]])('refuses %j with 400 SEARCH_QUERY_INVALID', async (query) => {
    const { controller, staffService } = build();
    const err = await controller.search(SCHOOL, query, tenant as never, req as never).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'SEARCH_QUERY_INVALID' });
    expect(staffService.listStaffBySchool).not.toHaveBeenCalled();
  });

  it('falls back to the role when a staff member has no title', () => {
    expect(staffRow({ ...ann, title: undefined, departmentName: undefined } as never, SCHOOL).subtitle).toBe('Teacher');
  });

  it('sits behind StaffReadGuard, the staff directory guard', () => {
    const guards = Reflect.getMetadata('__guards__', SchoolSearchController.prototype.search) ?? [];
    expect(guards.map((g: { name: string }) => g.name)).toContain('StaffReadGuard');
  });
});

describe('SchoolSearchController switch (#2401)', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  afterEach(() => { if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved; });
  const http = { switchToHttp: () => ({ getRequest: () => ({ user: { tenantId: 't-1' } }) }) } as never;
  const switchGuard = () => {
    const guards = Reflect.getMetadata('__guards__', SchoolSearchController.prototype.search) ?? [];
    return guards[0] as new () => { canActivate(c: never): Promise<boolean> };
  };

  it('runs the acadSchoolSearch switch before StaffReadGuard', () => {
    const guards = Reflect.getMetadata('__guards__', SchoolSearchController.prototype.search) ?? [];
    expect(guards.map((g: { name: string }) => g.name).slice(1)).toEqual(['StaffReadGuard']);
  });

  it('answers 404 FEATURE_DISABLED while acadSchoolSearch is off (the default)', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({});
    const Guard = switchGuard();
    const err = await new Guard().canActivate(http).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect((err as NotFoundException).getResponse()).toMatchObject({ code: 'FEATURE_DISABLED', meta: { flag: 'acadSchoolSearch' } });
  });

  it('lets the search through once acadSchoolSearch is on for the tenant in the identity parameter', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { 'acadSchoolSearch@tenant:t-1': 'on' } });
    await expect(new (switchGuard())().canActivate(http)).resolves.toBe(true);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { acadSchoolSearch: 'on' } });
    await expect(new (switchGuard())().canActivate(http).catch((e: unknown) => e)).resolves.toBeInstanceOf(NotFoundException);
  });
});
