import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { ExecutionContext } from '@nestjs/common';
import { PermissionGuard } from '../common/guards/permission.guard';
import { ReadOnlyAccessGuard } from '../common/guards/read-only-access.guard';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { RolesService } from '../roles/roles.service';
import { CalendarEventDetailController, CalendarEventRangeController } from './calendar-event-detail.controller';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';

const ROUTES = [
  { name: 'add', method: 'POST', controller: CalendarEventRangeController, handler: CalendarEventRangeController.prototype.add, path: `/schools/${SCHOOL}/calendar-events` },
  { name: 'remove', method: 'DELETE', controller: CalendarEventDetailController, handler: CalendarEventDetailController.prototype.remove, path: `/schools/${SCHOOL}/calendar-dates/2027-02-10/events/k` },
];

function context(route: (typeof ROUTES)[number], userId: string, globalRole: string): ExecutionContext {
  const payload = Buffer.from(JSON.stringify({ sub: userId, 'custom:tenantId': TENANT })).toString('base64');
  const request = {
    method: route.method,
    path: route.path,
    params: { schoolId: SCHOOL },
    query: {},
    body: {},
    headers: { authorization: `Bearer h.${payload}.s` },
    user: { userId, tenantId: TENANT, globalRole },
  };
  return {
    getHandler: () => route.handler,
    getClass: () => route.controller,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

function guards(rows: Record<string, unknown>) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getSystemClient: jest.fn().mockReturnValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
  };
  const roles = new RolesService(ddb as never, {} as never);
  return {
    permission: new PermissionGuard(new Reflector(), roles, ddb as never),
    readOnly: new ReadOnlyAccessGuard(ddb as never),
  };
}

const roleRow = (userId: string, ...roles: string[]) => ({
  [EntityKeyBuilder.roleAssignment(userId, SCHOOL)]: { entityType: 'ROLE_ASSIGNMENT', role: roles[0], roles, isActive: true },
});

describe.each(ROUTES)('adding calendar events through the real guards: $name (#2425)', (route) => {
  it.each(['Principal', 'VicePrincipal', 'Accountant', 'Teacher', 'Nurse'])('lets %s through', async (role) => {
    const g = guards(roleRow('u', role));
    await expect(g.readOnly.canActivate(context(route, 'u', 'TenantUser'))).resolves.toBe(true);
    await expect(g.permission.canActivate(context(route, 'u', 'TenantUser'))).resolves.toBe(true);
  });

  it.each(['Staff', 'Counselor', 'TransportCrew', 'Student', 'Parent'])('refuses %s', async (role) => {
    const g = guards(roleRow('u', role));
    await expect(g.permission.canActivate(context(route, 'u', 'TenantUser'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses a person with no role at the school', async () => {
    const g = guards({});
    await expect(g.permission.canActivate(context(route, 'u', 'TenantUser'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses the view-only review account although it reads as principal and accountant', async () => {
    const g = guards({
      ...roleRow('rev', 'Principal', 'Accountant'),
      'USER#rev#ACCESS_LOCK': { entityType: 'ACCESS_LOCK', mode: 'read-only' },
    });
    await expect(g.readOnly.canActivate(context(route, 'rev', 'TenantUser'))).rejects.toMatchObject({ response: { code: 'READ_ONLY_ACCESS' } });
  });
});
