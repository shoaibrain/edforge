/** #2398 — GET /users/test-sink: TenantAdmin only, and 404 with no rows read on a tenant that does not sink. */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { testSinkActive } from '@app/common-utils';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { GlobalRoleGuard } from '../common/guards/global-role.guard';

jest.mock('@app/common-utils', () => ({ ...jest.requireActual('@app/common-utils'), testSinkActive: jest.fn() }));

const handler = UsersController.prototype.getTestSink;
const ctxFor = (globalRole: string) => ({
  getHandler: () => handler,
  getClass: () => UsersController,
  switchToHttp: () => ({ getRequest: () => ({ user: { globalRole, tenantId: 't', userId: 'u' } }) }),
}) as never;

describe('GET /users/test-sink (#2398)', () => {
  beforeEach(() => (testSinkActive as jest.Mock).mockReset());

  it('runs GlobalRoleGuard and refuses anyone who is not the tenant admin', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toContain(GlobalRoleGuard);
    const guard = new GlobalRoleGuard(new Reflector());
    expect(() => guard.canActivate(ctxFor('TenantUser'))).toThrow(ForbiddenException);
    expect(guard.canActivate(ctxFor('TenantAdmin'))).toBe(true);
  });

  it('answers 404 and reads no rows when the tenant does not sink', async () => {
    (testSinkActive as jest.Mock).mockResolvedValue(false);
    const ddb = { getClient: jest.fn(async () => ({})), getItem: jest.fn(async () => ({ tenantTag: 'production' })), query: jest.fn() };
    const service = new UsersService(ddb as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    await expect(service.testSink({ tenantId: 't', userId: 'u', jwtToken: 'x' } as never, {})).rejects.toBeInstanceOf(NotFoundException);
    expect(testSinkActive).toHaveBeenCalledWith('acadTestSinkEmail', 't', expect.any(Function));
    expect(ddb.query).not.toHaveBeenCalled();
  });
});
