/**
 * #1798 — the caller's own system messages: the party comes from the verified
 * identity and the role the request acts in, the routes 404 with the flag off,
 * and nobody reads or marks another person's message.
 */
import { BadRequestException, NotFoundException, ServiceUnavailableException, type ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { SystemInboxController } from './system-inbox.controller';
import { SystemInboxService } from './system-inbox.service';
import { SystemMessageError } from './system-messages.service';
import { SystemMessagesFlagGuard } from './system-messages-flag.guard';

const TENANT = 'tenant-a';
const SCHOOL = '33333333-0000-4000-8000-000000000001';
const SEND = 'a'.repeat(32);
const AT = '2026-12-17T10:00:00.000Z';
const context = { tenantId: TENANT, userId: 'user-1', jwtToken: 'j', role: 'User' } as never;

function build(opts: { role?: string; studentIds?: string[]; staff?: { staffId?: string; failed: boolean } } = {}) {
  const messages = {
    inbox: jest.fn().mockResolvedValue({ items: [{ sendId: SEND }] }),
    markRead: jest.fn().mockResolvedValue(true),
  };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: opts.role ?? 'Staff', studentIds: opts.studentIds }) };
  const identity = { getOwnStaffId: jest.fn().mockResolvedValue(opts.staff ?? { staffId: 'staff-1', failed: false }) };
  return { svc: new SystemInboxService(messages as never, dataScope as never, identity as never), messages, dataScope, identity };
}

describe('SystemInboxService party', () => {
  it('a parent reads their own guardian inbox, from the token, never the request', async () => {
    const { svc, messages, identity } = build({ role: 'Parent' });
    await svc.inbox({ schoolId: SCHOOL }, context);
    expect(messages.inbox).toHaveBeenCalledWith(TENANT, 'guardian:user-1', SCHOOL, undefined);
    expect(identity.getOwnStaffId).not.toHaveBeenCalled();
  });

  it('a student reads the inbox of their own student record', async () => {
    const { svc, messages } = build({ role: 'Student', studentIds: ['stu-9'] });
    await svc.inbox({ schoolId: SCHOOL, cursor: 'c' }, context);
    expect(messages.inbox).toHaveBeenCalledWith(TENANT, 'student:stu-9', SCHOOL, 'c');
  });

  it('a student with no linked record, and staff with no staff link, read an empty inbox', async () => {
    const student = build({ role: 'Student', studentIds: [] });
    expect(await student.svc.inbox({ schoolId: SCHOOL }, context)).toEqual({ items: [] });
    const staff = build({ staff: { failed: false } });
    expect(await staff.svc.inbox({ schoolId: SCHOOL }, context)).toEqual({ items: [] });
    expect(student.messages.inbox).not.toHaveBeenCalled();
    expect(staff.messages.inbox).not.toHaveBeenCalled();
  });

  it('an admin with no staff record reads the inbox of their account; with one, the staff inbox', async () => {
    const admin = { ...(context as object), role: 'TenantAdmin' } as never;
    const without = build({ role: 'TenantAdmin', staff: { failed: false } });
    await without.svc.inbox({ schoolId: SCHOOL }, admin);
    expect(without.messages.inbox).toHaveBeenCalledWith(TENANT, 'user:user-1', SCHOOL, undefined);
    const linked = build({ role: 'TenantAdmin' });
    await linked.svc.inbox({ schoolId: SCHOOL }, admin);
    expect(linked.messages.inbox).toHaveBeenCalledWith(TENANT, 'staff:staff-1', SCHOOL, undefined);
  });

  it('staff read their staff inbox; a failed staff link read is a 503, not an empty inbox', async () => {
    const ok = build({ role: 'Teacher' });
    await ok.svc.inbox({ schoolId: SCHOOL }, context);
    expect(ok.messages.inbox).toHaveBeenCalledWith(TENANT, 'staff:staff-1', SCHOOL, undefined);
    const down = build({ staff: { failed: true } });
    await expect(down.svc.inbox({ schoolId: SCHOOL }, context)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('a caller with no role at the school gets the data scope refusal', async () => {
    const { svc, dataScope } = build();
    dataScope.resolveScope.mockRejectedValue(new Error('No role found at this school'));
    await expect(svc.inbox({ schoolId: SCHOOL }, context)).rejects.toThrow('No role found');
  });

  it('a cursor from another inbox is a 400', async () => {
    const { svc, messages } = build({ role: 'Parent' });
    messages.inbox.mockRejectedValue(new SystemMessageError('SYSTEM_INBOX_CURSOR_INVALID', 'cursor does not belong to this inbox'));
    await expect(svc.inbox({ schoolId: SCHOOL, cursor: 'x' }, context)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('SystemInboxService student on inbox items (acadInboxStudent)', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = saved;
  });
  const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadInboxStudent: 'on' } }); };

  it('off: the inbox is read without any linked students, so no student comes back', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: {} });
    const { svc, messages } = build({ role: 'Parent', studentIds: ['kid-1'] });
    await svc.inbox({ schoolId: SCHOOL }, context);
    expect(messages.inbox).toHaveBeenCalledWith(TENANT, 'guardian:user-1', SCHOOL, undefined);
  });

  it('on: a parent passes their own linked children; a student only themself', async () => {
    on();
    const parent = build({ role: 'Parent', studentIds: ['kid-1', 'kid-2'] });
    await parent.svc.inbox({ schoolId: SCHOOL }, context);
    expect(parent.messages.inbox).toHaveBeenCalledWith(TENANT, 'guardian:user-1', SCHOOL, undefined, new Set(['kid-1', 'kid-2']));
    const student = build({ role: 'Student', studentIds: ['stu-9'] });
    await student.svc.inbox({ schoolId: SCHOOL }, context);
    expect(student.messages.inbox).toHaveBeenCalledWith(TENANT, 'student:stu-9', SCHOOL, undefined, new Set(['stu-9']));
  });

  it('on: staff are linked to no student', async () => {
    on();
    const { svc, messages } = build({ role: 'Teacher' });
    await svc.inbox({ schoolId: SCHOOL }, context);
    expect(messages.inbox).toHaveBeenCalledWith(TENANT, 'staff:staff-1', SCHOOL, undefined, new Set());
  });
});

describe('SystemInboxService.markRead', () => {
  it('marks the caller\'s own message read', async () => {
    const { svc, messages } = build({ role: 'Parent' });
    expect(await svc.markRead({ schoolId: SCHOOL, sendId: SEND, deliveredAt: AT }, context)).toEqual({ read: true });
    expect(messages.markRead).toHaveBeenCalledWith(TENANT, 'guardian:user-1', SCHOOL, SEND, AT);
  });

  it('404s when the caller has no such message, or no party to read', async () => {
    const { svc, messages } = build({ role: 'Parent' });
    messages.markRead.mockResolvedValue(false);
    await expect(svc.markRead({ schoolId: SCHOOL, sendId: SEND, deliveredAt: AT }, context)).rejects.toBeInstanceOf(NotFoundException);
    const none = build({ staff: { failed: false } });
    await expect(none.svc.markRead({ schoolId: SCHOOL, sendId: SEND, deliveredAt: AT }, context)).rejects.toBeInstanceOf(NotFoundException);
    expect(none.messages.markRead).not.toHaveBeenCalled();
  });
});

describe('SystemMessagesFlagGuard (the routes stay hidden until acadSystemMessages is on)', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = saved;
  });
  const ctx = (user?: { tenantId?: string }) => ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as unknown as ExecutionContext;
  const flags = (value: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: value }); };

  it('404s when off, unset or warn, and without a verified tenant', async () => {
    const guard = new SystemMessagesFlagGuard();
    for (const f of [{}, { acadSystemMessages: 'off' }, { acadSystemMessages: 'warn' }]) {
      flags(f);
      await expect(guard.canActivate(ctx({ tenantId: TENANT }))).rejects.toBeInstanceOf(NotFoundException);
    }
    flags({ acadSystemMessages: 'on' });
    await expect(guard.canActivate(ctx())).rejects.toBeInstanceOf(NotFoundException);
  });

  it('passes when on for the tenant, and only that tenant', async () => {
    flags({ [`acadSystemMessages@tenant:${TENANT}`]: 'on' });
    await expect(new SystemMessagesFlagGuard().canActivate(ctx({ tenantId: TENANT }))).resolves.toBe(true);
    await expect(new SystemMessagesFlagGuard().canActivate(ctx({ tenantId: 'tenant-b' }))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('the controller applies the sign-in guard, then the flag guard, to every route', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, SystemInboxController)).toEqual([JwtAuthGuard, SystemMessagesFlagGuard]);
  });
});
