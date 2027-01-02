/**
 * #1601 — "Needs you": GET /academics/approvals/inbox?schoolId=.
 */
import { Logger } from '@nestjs/common';
import { ApprovalsInboxService } from './approvals-inbox.service';
import { ApprovalsController } from './approvals.controller';
import { IdentityLeaveReader } from './identity-leave-reader';
import { FinanceApprovalsReader } from './finance-approvals-reader';

const T = 'tenant-1';
const S = 'school-1';
const OTHER = 'school-2';

const ctx = (over: Record<string, unknown> = {}) => ({ tenantId: T, userId: 'u-1', jwtToken: 'jwt', role: 'TenantUser', ...over }) as never;
const leave = (id: string, over: Record<string, unknown> = {}) => ({
  leaveId: id, staffId: `staff-${id}`, staffName: `Teacher ${id}`, tenantId: T, schoolId: S, leaveType: 'sick',
  startDate: '2026-12-20', endDate: '2026-12-21', totalDays: 2, status: 'pending', reason: 'private detail',
  emergencyContact: { name: 'x', phone: '9800000000' }, createdAt: `2026-12-1${id}T00:00:00Z`, ...over,
});
const exam = (id: string, over: Record<string, unknown> = {}) => ({
  examId: id, schoolId: S, examName: `Exam ${id}`, academicYearId: 'ay-1', endDate: '2026-12-10', status: 'closed', isActive: true, updatedAt: `2026-12-1${id}T00:00:00Z`, ...over,
});

function make(opts: { leave?: unknown[] | string | Error; exams?: unknown[] | Error; canTransition?: boolean; role?: string; studentLeave?: unknown[] | Error; students?: unknown[]; forms?: unknown[] | Error; finance?: unknown[] | string | Error } = {}) {
  const queryGSI = jest.fn(async (_c: unknown, _i: string, pk: string) => {
    if (opts.exams instanceof Error) throw opts.exams;
    return { items: pk === `tenant#${T}#school#${S}` ? opts.exams ?? [] : [], hasMore: false };
  });
  const ddb = { getClient: jest.fn().mockResolvedValue({}), queryGSI, batchGetItems: jest.fn().mockResolvedValue(opts.students ?? []) };
  const identity = {
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    checkPermission: jest.fn().mockResolvedValue({ allowed: opts.canTransition ?? true }),
    displayNameOf: jest.fn(async (id: string) => (id === 'guardian-1' ? 'Mina Rai' : undefined)),
  };
  const reader = {
    pending: jest.fn(async () => {
      if (opts.leave instanceof Error) throw opts.leave;
      return opts.leave === undefined ? [] : opts.leave;
    }),
  };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', role: opts.role ?? 'Principal' }) };
  const studentLeaves = {
    queue: jest.fn(async () => {
      if (opts.studentLeave instanceof Error) throw opts.studentLeave;
      return { items: opts.studentLeave ?? [] };
    }),
  };
  const forms = {
    list: jest.fn(async () => {
      if (opts.forms instanceof Error) throw opts.forms;
      return { items: opts.forms ?? [] };
    }),
  };
  const financeReader = {
    waiting: jest.fn(async () => {
      if (opts.finance instanceof Error) throw opts.finance;
      return opts.finance === undefined ? [] : opts.finance;
    }),
  };
  const svc = new ApprovalsInboxService(ddb as never, identity as never, reader as never, dataScope as never, studentLeaves as never, forms as never, financeReader as never);
  return { svc, ddb, identity, reader, queryGSI, dataScope, studentLeaves, forms, financeReader };
}

describe('ApprovalsInboxService', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadApprovalsInbox: 'on' } }); jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

  it('flag off: 404 APPROVALS_INBOX_DISABLED before any read', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const { svc, reader, queryGSI, identity } = make();
    await expect(svc.inbox(S, ctx())).rejects.toMatchObject({ status: 404, response: { code: 'APPROVALS_INBOX_DISABLED' } });
    expect(reader.pending).not.toHaveBeenCalled();
    expect(queryGSI).not.toHaveBeenCalled();
    expect(identity.checkPermission).not.toHaveBeenCalled();
  });

  it('per-tenant override turns it on for that tenant only', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { [`acadApprovalsInbox@tenant:${T}`]: 'on' } });
    const { svc } = make();
    await expect(svc.inbox(S, ctx())).resolves.toMatchObject({ total: 0 });
    await expect(svc.inbox(S, ctx({ tenantId: 'tenant-2' }))).rejects.toMatchObject({ status: 404 });
  });

  it('lists pending leave and closed exams, oldest first, each with the existing route that decides it', async () => {
    const { svc } = make({ leave: [leave('3'), leave('1')], exams: [exam('2'), exam('9', { status: 'published' }), exam('8', { status: 'in_progress' }), exam('7', { isActive: false })] });
    const out = await svc.inbox(S, ctx());
    expect(out.items.map((i) => [i.kind, i.id])).toEqual([['staff_leave', '1'], ['results_publish', '2'], ['staff_leave', '3']]);
    expect(out.counts).toEqual({ staff_leave: 2, results_publish: 1, student_leave: 0, guardian_form: 0, finance: 0 });
    expect(out.total).toBe(3);
    expect(out.unavailable).toEqual([]);
    expect(out.items[0]).toMatchObject({
      approve: { method: 'PATCH', path: '/staff/staff-1/leave/1/approve' },
      reject: { method: 'PATCH', path: '/staff/staff-1/leave/1/reject' },
      staffLeave: { staffId: 'staff-1', staffName: 'Teacher 1', leaveType: 'sick', startDate: '2026-12-20', endDate: '2026-12-21', totalDays: 2 },
    });
    expect(out.items[1]).toMatchObject({ approve: { method: 'PATCH', path: `/academics/exams/2/status?schoolId=${S}`, body: { targetStatus: 'published' } } });
  });

  it('never carries the leave reason or emergency contact', async () => {
    const { svc } = make({ leave: [leave('1')] });
    const text = JSON.stringify(await svc.inbox(S, ctx()));
    expect(text).not.toContain('private detail');
    expect(text).not.toContain('9800000000');
  });

  it('reads leave for the requested school with the caller\'s own context, and drops rows of another school or not pending', async () => {
    const { svc, reader } = make({ leave: [leave('1', { schoolId: OTHER }), leave('2', { status: 'approved' }), leave('3')] });
    const out = await svc.inbox(S, ctx());
    expect(out.items.map((i) => i.id)).toEqual(['3']);
    const [school, from, to, passed] = reader.pending.mock.calls[0] as unknown as [string, string, string, { tenantId: string; jwtToken: string }];
    expect(school).toBe(S);
    expect(from < to).toBe(true);
    expect(passed).toMatchObject({ tenantId: T, jwtToken: 'jwt' });
  });

  it('identity refusing the caller marks staff leave not for this caller, not unavailable and not a read 0', async () => {
    const { svc } = make({ leave: 'not_for_caller', exams: [exam('2')] });
    const out = await svc.inbox(S, ctx());
    expect(out.items.some((i) => i.kind === 'staff_leave')).toBe(false);
    expect(out.notForCaller).toEqual(['staff_leave']);
    expect(out.unavailable).toEqual([]);
    expect(out.switchedOff).not.toContain('staff_leave');
  });

  it('every kind that was read is in none of the three lists, so its count is true', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadApprovalsInbox: 'on', acadStudentLeave: 'on', acadGuardianForms: 'on' } });
    const { svc } = make();
    const out = await svc.inbox(S, ctx());
    expect(out.counts).toEqual({ staff_leave: 0, results_publish: 0, student_leave: 0, guardian_form: 0, finance: 0 });
    expect([out.unavailable, out.notForCaller, out.switchedOff]).toEqual([[], [], []]);
  });

  it('a kind is in one list only, and the lists name every kind not read', async () => {
    const { svc } = make({ leave: new Error('identity down'), canTransition: false, finance: 'switched_off', role: 'Accountant' });
    const out = await svc.inbox(S, ctx());
    expect(out.unavailable).toEqual(['staff_leave']);
    expect(out.notForCaller).toEqual(['results_publish']);
    expect(out.switchedOff).toEqual(['student_leave', 'guardian_form', 'finance']);
    expect(out.total).toBe(0);
  });

  it('without exams:transition at the school there are no results items and no exam read', async () => {
    const { svc, identity, queryGSI } = make({ exams: [exam('2')], canTransition: false });
    const out = await svc.inbox(S, ctx());
    expect(out.counts.results_publish).toBe(0);
    expect(out.notForCaller).toEqual(['results_publish']);
    expect(identity.checkPermission).toHaveBeenCalledWith('u-1', 'exams', 'transition', S, expect.objectContaining({ tenantId: T }));
    expect(queryGSI).not.toHaveBeenCalled();
  });

  it('TenantAdmin skips the permission call, as PermissionGuard does', async () => {
    const { svc, identity } = make({ exams: [exam('2')] });
    const out = await svc.inbox(S, ctx({ role: 'TenantAdmin' }));
    expect(out.counts.results_publish).toBe(1);
    expect(identity.checkPermission).not.toHaveBeenCalled();
  });

  it('exams are read only from the caller tenant and requested school partition', async () => {
    const { svc, queryGSI } = make({ exams: [exam('2'), exam('3', { schoolId: OTHER })] });
    const out = await svc.inbox(S, ctx());
    expect(queryGSI.mock.calls.every((c) => c[2] === `tenant#${T}#school#${S}`)).toBe(true);
    expect(out.items.map((i) => i.id)).toEqual(['2']);
  });

  it('a failed source is named in unavailable; the other still answers', async () => {
    const { svc } = make({ leave: new Error('identity down'), exams: [exam('2')] });
    const out = await svc.inbox(S, ctx());
    expect(out.unavailable).toEqual(['staff_leave']);
    expect(out.counts).toEqual({ staff_leave: 0, results_publish: 1, student_leave: 0, guardian_form: 0, finance: 0 });
  });
});

describe('IdentityLeaveReader', () => {
  it('asks identity for pending leave in the range, with the caller\'s token', async () => {
    const http = { get: jest.fn().mockResolvedValue({ data: { items: [leave('1')] } }) };
    const out = await new IdentityLeaveReader(http as never).pending(S, '2026-10-01', '2026-12-31', { tenantId: T, userId: 'u', jwtToken: 'jwt', role: 'Principal' } as never);
    expect(out).toHaveLength(1);
    expect(http.get).toHaveBeenCalledWith(expect.stringMatching(/\/schools\/school-1\/leave$/), { params: { status: 'pending', from: '2026-10-01', to: '2026-12-31' } }, expect.objectContaining({ tenantId: T, jwtToken: 'jwt', userRole: 'Principal' }));
  });

  it('identity 403 means the caller\'s role does not read school leave: not_for_caller', async () => {
    const http = { get: jest.fn().mockRejectedValue({ response: { status: 403 } }) };
    await expect(new IdentityLeaveReader(http as never).pending(S, 'a', 'b', ctx())).resolves.toBe('not_for_caller');
  });

  it.each([404, 500, 503, undefined])('identity %s throws, so the inbox marks leave unavailable', async (status) => {
    const http = { get: jest.fn().mockRejectedValue(status ? { response: { status } } : new Error('socket hang up')) };
    await expect(new IdentityLeaveReader(http as never).pending(S, 'a', 'b', ctx())).rejects.toBeDefined();
  });
});

describe('FinanceApprovalsReader', () => {
  const read = (http: unknown) => new FinanceApprovalsReader(http as never).waiting(S, ctx());

  it('reads the school approvals with the caller\'s token', async () => {
    const http = { get: jest.fn().mockResolvedValue({ data: { items: [{ kind: 'refund', id: 'r-1' }] } }) };
    await expect(read(http)).resolves.toEqual([{ kind: 'refund', id: 'r-1' }]);
    expect(http.get).toHaveBeenCalledWith(expect.stringMatching(/\/finance\/schools\/school-1\/approvals$/), {}, expect.objectContaining({ tenantId: T, jwtToken: 'jwt' }));
  });

  it('finance 403 (not finance staff here) is not_for_caller', async () => {
    const http = { get: jest.fn().mockRejectedValue({ response: { status: 403, data: { code: 'FINANCE_STAFF_REQUIRED' } } }) };
    await expect(read(http)).resolves.toBe('not_for_caller');
  });

  it('finance 404 FEATURE_DISABLED (finApprovalsRead off) is switched_off', async () => {
    const http = { get: jest.fn().mockRejectedValue({ response: { status: 404, data: { code: 'FEATURE_DISABLED', message: 'Cannot find resource' } } }) };
    await expect(read(http)).resolves.toBe('switched_off');
  });

  it.each([
    ['a 404 with another code', { response: { status: 404, data: { code: 'SCHOOL_NOT_FOUND' } } }],
    ['a 404 with no body', { response: { status: 404 } }],
    ['a 503', { response: { status: 503 } }],
    ['no response', new Error('timeout')],
  ])('%s throws, so the inbox marks finance unavailable', async (_l, err) => {
    const http = { get: jest.fn().mockRejectedValue(err) };
    await expect(read(http)).rejects.toBeDefined();
  });
});

describe('ApprovalsController', () => {
  it('needs a schoolId, and passes the caller\'s verified tenant and token', async () => {
    const service = { inbox: jest.fn().mockResolvedValue({ total: 0 }) };
    const c = new ApprovalsController(service as never, {} as never);
    const tenant = { tenantId: T, userId: 'u-1', globalRole: 'TenantUser' } as never;
    await expect(c.inbox('', tenant, { headers: {} } as never)).rejects.toMatchObject({ status: 400 });
    await c.inbox(S, tenant, { headers: { authorization: 'Bearer tok' } } as never);
    expect(service.inbox).toHaveBeenCalledWith(S, expect.objectContaining({ tenantId: T, userId: 'u-1', jwtToken: 'tok', role: 'TenantUser' }));
  });

  it('carries the staff-only guard', () => {
    const guards = Reflect.getMetadata('__guards__', ApprovalsController.prototype.inbox) ?? [];
    expect(guards.map((g: { name: string }) => g.name)).toContain('AcademicAggregatesStaffOnlyGuard');
  });

  describe('student leave (#1778)', () => {
    const SL = (id: string, over: Record<string, unknown> = {}) => ({
      leaveId: `l-${id}`, schoolId: S, studentId: `st-${id}`, fromDate: '2026-12-20', toDate: '2026-12-21', days: 2, category: 'sick',
      reason: 'fever, private', status: 'pending', requestedVia: 'guardian', requestedBy: 'guardian-1', requestedAt: `2026-12-1${id}T00:00:00Z`, version: 3, ...over,
    });
    const flagsOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadApprovalsInbox: 'on', acadStudentLeave: 'on' } }); };

    it('student leave off: nothing read, marked switched off, not unavailable', async () => {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadApprovalsInbox: 'on' } });
      const { svc, studentLeaves } = make({ studentLeave: [SL('1')] });
      const out = await svc.inbox(S, ctx());
      expect(studentLeaves.queue).not.toHaveBeenCalled();
      expect(out.counts.student_leave).toBe(0);
      expect(out.switchedOff).toContain('student_leave');
      expect(out.unavailable).toEqual([]);
    });

    it('lists pending requests with the student name and the PATCH that decides them; the reason stays out', async () => {
      flagsOn();
      const { svc, studentLeaves, ddb } = make({ studentLeave: [SL('1'), SL('2', { status: 'approved' }), SL('3', { schoolId: 'school-2' })], students: [{ studentId: 'st-1', firstName: 'Asha', lastName: 'Rai', preferredName: 'Ashu', currentGradeLevel: '6' }] });
      const out = await svc.inbox(S, ctx());
      expect(studentLeaves.queue).toHaveBeenCalledWith({ schoolId: S, status: 'pending' }, expect.anything());
      expect(ddb.batchGetItems.mock.calls[0][1]).toEqual([{ tenantId: T, entityKey: 'STUDENT#st-1' }]);
      const item = out.items.find((i) => i.kind === 'student_leave');
      expect(out.counts.student_leave).toBe(1);
      expect(item).toEqual({
        kind: 'student_leave', id: 'l-1', title: 'Ashu Rai: sick leave', since: '2026-12-11T00:00:00Z',
        approve: { method: 'PATCH', path: `/academics/students/st-1/leave-requests/l-1?schoolId=${S}`, body: { action: 'approve', version: 3 } },
        reject: { method: 'PATCH', path: `/academics/students/st-1/leave-requests/l-1?schoolId=${S}`, body: { action: 'reject', version: 3 } },
        studentLeave: { studentId: 'st-1', studentName: 'Ashu Rai', gradeLevel: '6', requestedByName: 'Mina Rai', category: 'sick', fromDate: '2026-12-20', toDate: '2026-12-21', days: 2, requestedVia: 'guardian' },
      });
      expect(JSON.stringify(out)).not.toContain('fever');
    });

    it.each(['Staff', 'Accountant', 'Parent'])('a caller who cannot decide (%s) gets no student leave', async (role) => {
      flagsOn();
      const { svc, studentLeaves } = make({ role, studentLeave: [SL('1')] });
      const out = await svc.inbox(S, ctx({ role }));
      expect(studentLeaves.queue).not.toHaveBeenCalled();
      expect(out.counts.student_leave).toBe(0);
      expect(out.notForCaller).toContain('student_leave');
    });

    it('a teacher gets the queue scoped by the leave service (their own students)', async () => {
      flagsOn();
      const { svc, studentLeaves, dataScope } = make({ role: 'Teacher', studentLeave: [SL('1')] });
      const out = await svc.inbox(S, ctx());
      expect(dataScope.resolveScope).toHaveBeenCalledWith('u-1', S, expect.anything());
      expect(studentLeaves.queue).toHaveBeenCalledTimes(1);
      expect(out.items.find((i) => i.kind === 'student_leave')?.title).toBe('Student: sick leave');
    });

    it('a failed queue read marks student leave unavailable', async () => {
      flagsOn();
      const { svc } = make({ studentLeave: new Error('boom') });
      const out = await svc.inbox(S, ctx());
      expect(out.unavailable).toEqual(['student_leave']);
    });
  });

  describe('guardian forms (#1778)', () => {
    const form = (id: string, over: Record<string, unknown> = {}) => ({
      formId: `f-${id}`, schoolId: S, title: `Trip ${id}`, dueDate: '2000-01-0' + id, questions: [], requiresSignature: true,
      status: 'published', createdBy: 'u-9', createdAt: '1999-12-01T00:00:00Z', updatedAt: '1999-12-01T00:00:00Z', version: 2, ...over,
    });
    const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadApprovalsInbox: 'on', acadGuardianForms: 'on' } }); };

    it('forms off: nothing read, count 0', async () => {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadApprovalsInbox: 'on' } });
      const { svc, forms } = make({ forms: [form('1')] });
      const out = await svc.inbox(S, ctx());
      expect(forms.list).not.toHaveBeenCalled();
      expect(out.counts.guardian_form).toBe(0);
      expect(out.switchedOff).toContain('guardian_form');
    });

    it('lists published forms past their due date with the close PATCH and the answers route', async () => {
      on();
      const { svc, forms } = make({ forms: [form('1'), form('2', { status: 'closed' }), form('3', { status: 'draft' }), form('4', { dueDate: '2999-01-01' }), form('5', { schoolId: 'school-2' })] });
      const out = await svc.inbox(S, ctx());
      const call = (forms.list.mock.calls[0] as unknown as [{ schoolId: string; from: string }])[0];
      expect(call.schoolId).toBe(S);
      expect(call.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(out.items.filter((i) => i.kind === 'guardian_form')).toEqual([{
        kind: 'guardian_form', id: 'f-1', title: 'Review and close: Trip 1', since: '2000-01-01',
        approve: { method: 'PATCH', path: `/academics/forms/f-1?schoolId=${S}`, body: { action: 'close', version: 2 } },
        guardianForm: { title: 'Trip 1', dueDate: '2000-01-01', responsesPath: `/academics/forms/f-1/responses?schoolId=${S}` },
      }]);
    });

    it.each(['Teacher', 'Accountant', 'Parent'])('a caller who cannot close forms (%s) gets none', async (role) => {
      on();
      const { svc, forms } = make({ role, forms: [form('1')] });
      const out = await svc.inbox(S, ctx({ role }));
      expect(forms.list).not.toHaveBeenCalled();
      expect(out.counts.guardian_form).toBe(0);
      expect(out.notForCaller).toContain('guardian_form');
    });

    it('office Staff may close forms, so they see them', async () => {
      on();
      const { svc } = make({ role: 'Staff', forms: [form('1')] });
      expect((await svc.inbox(S, ctx({ role: 'Staff' }))).counts.guardian_form).toBe(1);
    });

    it('a failed forms read marks guardian_form unavailable', async () => {
      on();
      const { svc } = make({ forms: new Error('boom') });
      expect((await svc.inbox(S, ctx())).unavailable).toEqual(['guardian_form']);
    });
  });

  describe('finance (#2229)', () => {
    const f = (id: string, over: Record<string, unknown> = {}) => ({
      kind: 'refund', id, summary: 'Paid twice', studentIds: ['st-1'], amount: 1500, currency: 'NPR', requestedBy: 'u-9', requestedAt: `2026-12-1${id}T00:00:00Z`,
      canApprove: true, canDecline: true,
      approve: { method: 'POST', path: `/finance/schools/${S}/refunds/${id}/approve` },
      decline: { method: 'POST', path: `/finance/schools/${S}/refunds/${id}/reject` }, ...over,
    });

    it('lists what finance says the caller can approve, with its routes; who requested it stays out', async () => {
      const { svc, financeReader } = make({ finance: [f('1'), f('2', { canApprove: false }), f('3', { canDecline: false })] });
      const out = await svc.inbox(S, ctx());
      expect(financeReader.waiting).toHaveBeenCalledWith(S, expect.anything());
      const items = out.items.filter((i) => i.kind === 'finance');
      expect(items.map((i) => i.id)).toEqual(['1', '3']);
      expect(items[0]).toEqual({
        kind: 'finance', id: '1', title: 'Approve refund: Paid twice', since: '2026-12-11T00:00:00Z',
        approve: { method: 'POST', path: `/finance/schools/${S}/refunds/1/approve` },
        reject: { method: 'POST', path: `/finance/schools/${S}/refunds/1/reject` },
        finance: { type: 'refund', summary: 'Paid twice', studentIds: ['st-1'], amount: 1500, currency: 'NPR', requestedAt: '2026-12-11T00:00:00Z' },
      });
      expect(items[1].reject).toBeUndefined();
      expect(JSON.stringify(out)).not.toContain('u-9');
    });

    it('drops an action that points outside this school finance routes', async () => {
      const { svc } = make({ finance: [f('1', { approve: { method: 'POST', path: '/finance/schools/other/refunds/1/approve' } }), f('2', { approve: { method: 'DELETE', path: `/finance/schools/${S}/x` } }), f('3', { decline: { method: 'POST', path: 'https://evil.example/x' } })] });
      const out = await svc.inbox(S, ctx());
      expect(out.items.filter((i) => i.kind === 'finance').map((i) => [i.id, i.reject])).toEqual([['3', undefined]]);
    });

    it('finance refusing the caller (a teacher and money) marks finance not for this caller', async () => {
      const { svc } = make({ finance: 'not_for_caller', role: 'Teacher' });
      const out = await svc.inbox(S, ctx());
      expect(out.items.some((i) => i.kind === 'finance')).toBe(false);
      expect(out.notForCaller).toContain('finance');
      expect(out.unavailable).toEqual([]);
      expect(out.switchedOff).not.toContain('finance');
    });

    it('finance read switched off marks finance switched off, not a read 0', async () => {
      const { svc } = make({ finance: 'switched_off' });
      const out = await svc.inbox(S, ctx());
      expect(out.switchedOff).toContain('finance');
      expect(out.notForCaller).not.toContain('finance');
      expect(out.unavailable).toEqual([]);
    });

    it('finance answering an empty list is a true 0: in no list', async () => {
      const { svc } = make({ finance: [] });
      const out = await svc.inbox(S, ctx());
      expect(out.counts.finance).toBe(0);
      expect([...out.unavailable, ...(out.notForCaller ?? []), ...(out.switchedOff ?? [])]).not.toContain('finance');
    });

    it('a failed finance read marks finance unavailable', async () => {
      const { svc } = make({ finance: new Error('boom') });
      expect((await svc.inbox(S, ctx())).unavailable).toEqual(['finance']);
    });
  });
});
