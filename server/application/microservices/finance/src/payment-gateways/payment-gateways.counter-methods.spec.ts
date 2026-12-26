/**
 * #2358 — a school switches counter ways of paying (cash, cheque, bank
 * transfer) on or off; the counter refuses a switched-off one, but only while
 * `finCounterMethods` is on for the tenant and the school has a saved setting.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { BadRequestException, ConflictException, ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { COUNTER_METHODS, paymentGatewayEnum, saveCounterMethodsSchema } from '@aibrains/shared-types';
import type { CounterMethodSwitches, PaymentGateway } from '@aibrains/shared-types';
import { PaymentGatewaysService } from './payment-gateways.service';
import { CounterMethodsEditorGuard } from './counter-methods-editor.guard';
import { PaymentsService } from '../payments/payments.service';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import type { CounterMethodsEntity } from '../common/entities/counter-methods.entity';

const T = 'tenant-a';
const S = 'school-a';
const context = { tenantId: T, jwtToken: 'jwt', userId: 'user-a', schoolId: S } as any;
const KEY = `COUNTER_METHODS#${S}`;

const savedFlags = process.env.CORE_FLAGS_JSON;
const flagOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { [`finCounterMethods@tenant:${T}`]: 'on' } }); };
const flagOff = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); };

function storedRow(methods: CounterMethodSwitches, version = 1): CounterMethodsEntity {
  return {
    tenantId: T, entityKey: KEY, entityType: 'COUNTER_METHODS', schoolId: S, methods,
    createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'user-a', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'user-a', version,
  };
}

function setup(row: CounterMethodsEntity | null = null, opts: { updateConflict?: boolean } = {}) {
  let current = row;
  const ddb = {
    getClient: jest.fn(async () => ({})),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === KEY ? current : null)),
    putItem: jest.fn(async (_c: unknown, item: CounterMethodsEntity, cond?: string) => {
      if (cond === 'attribute_not_exists(entityKey)' && current) throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
      current = item;
    }),
    updateItem: jest.fn(async (_c: unknown, _t: string, _k: string, _e: string, values: Record<string, any>) => {
      if (opts.updateConflict || !current || current.version !== values[':currentVersion']) {
        throw new ConflictException('Record was modified by another request. Please retry.');
      }
      current = { ...current, methods: values[':methods'], updatedAt: values[':now'], updatedBy: values[':userId'], version: current.version + 1 };
      return current;
    }),
  } as any;
  return { svc: new PaymentGatewaysService(ddb, {} as any), ddb, stored: () => current };
}

const errorOf = async (p: Promise<unknown>) => p.then(() => undefined, (e) => e);

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  if (savedFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFlags;
});

describe('reading the counter ways of paying', () => {
  it('nothing saved: all three on, saved false', async () => {
    flagOn();
    const { svc } = setup();
    await expect(svc.getCounterMethods(S, context)).resolves.toEqual({
      schoolId: S, switchOn: true, saved: false, methods: { cash: true, cheque: true, bank_transfer: true },
    });
  });

  it('flag on and a saved setting: the saved switches, with version', async () => {
    flagOn();
    const { svc } = setup(storedRow({ cash: true, cheque: false, bank_transfer: true }, 3));
    await expect(svc.getCounterMethods(S, context)).resolves.toMatchObject({
      switchOn: true, saved: true, version: 3, methods: { cash: true, cheque: false, bank_transfer: true },
    });
  });

  it('flag off: all three on even with a saved setting', async () => {
    flagOff();
    const { svc } = setup(storedRow({ cash: false, cheque: false, bank_transfer: false }));
    await expect(svc.getCounterMethods(S, context)).resolves.toMatchObject({
      switchOn: false, saved: true, methods: { cash: true, cheque: true, bank_transfer: true },
    });
  });
});

describe('saving the counter ways of paying', () => {
  it('first save creates the row; the next one updates it and bumps the version', async () => {
    flagOn();
    const { svc, ddb, stored } = setup();
    const first = await svc.saveCounterMethods(S, { methods: { cash: true, cheque: false, bank_transfer: true } }, context);
    expect(first).toMatchObject({ saved: true, version: 1, methods: { cheque: false } });
    expect(ddb.putItem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ entityKey: KEY, entityType: 'COUNTER_METHODS' }), 'attribute_not_exists(entityKey)');
    expect(stored()).not.toHaveProperty('gsi1pk');

    const second = await svc.saveCounterMethods(S, { methods: { cash: false, cheque: true, bank_transfer: true }, version: 1 }, context);
    expect(second).toMatchObject({ version: 2, methods: { cash: false, cheque: true, bank_transfer: true } });
    await expect(svc.getCounterMethods(S, context)).resolves.toMatchObject({ methods: { cash: false, cheque: true } });
  });

  it('a stale version, or a write that lost the race, is 409 CONCURRENT_UPDATE', async () => {
    flagOn();
    const stale = await errorOf(setup(storedRow(allOn(), 4)).svc.saveCounterMethods(S, { methods: allOn(), version: 3 }, context));
    expect(stale).toBeInstanceOf(ConflictException);
    expect((stale as ConflictException).getResponse()).toMatchObject({ code: 'CONCURRENT_UPDATE' });

    const lost = await errorOf(setup(storedRow(allOn(), 4), { updateConflict: true }).svc.saveCounterMethods(S, { methods: allOn() }, context));
    expect((lost as ConflictException).getResponse()).toMatchObject({ code: 'CONCURRENT_UPDATE' });
  });

  it('an update is conditional on the version it read; a failed condition is 409', async () => {
    flagOn();
    const { svc, ddb } = setup(storedRow(allOn(), 1));
    ddb.updateItem.mockImplementationOnce(async () => {
      throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
    });
    const err = await errorOf(svc.saveCounterMethods(S, { methods: allOn() }, context));
    expect((err as ConflictException).getResponse()).toMatchObject({ code: 'CONCURRENT_UPDATE' });
    const [, , , , values, condition, names] = ddb.updateItem.mock.calls[0];
    expect(condition).toBe('#v = :currentVersion');
    expect(names).toEqual({ '#v': 'version' });
    expect(values).toMatchObject({ ':currentVersion': 1 });
  });

  it('the body needs all three switches and nothing else', () => {
    expect(saveCounterMethodsSchema.safeParse({ methods: { cash: true, cheque: true } }).success).toBe(false);
    expect(saveCounterMethodsSchema.safeParse({ methods: { ...allOn(), esewa: true } }).success).toBe(false);
    expect(saveCounterMethodsSchema.safeParse({ methods: { ...allOn(), cash: 'yes' } }).success).toBe(false);
    expect(saveCounterMethodsSchema.safeParse({ methods: allOn(), version: 2 }).success).toBe(true);
  });

  it('the save route answers 404 FEATURE_DISABLED while the flag is off', async () => {
    flagOff();
    const Guard = FinanceFlagGuard('finCounterMethods');
    const http = { switchToHttp: () => ({ getRequest: () => ({ user: { tenantId: T } }) }) } as never;
    const err = await errorOf(Promise.resolve(new Guard().canActivate(http) as Promise<boolean>));
    expect(err).toBeInstanceOf(NotFoundException);
    flagOn();
    await expect(new Guard().canActivate(http) as Promise<boolean>).resolves.toBe(true);
  });
});

describe('who may change the ways of paying', () => {
  const run = async (globalRole: string, roles: string[]) => {
    const identity = { getSchoolRoles: jest.fn(async () => roles) } as any;
    const request = { user: { tenantId: T, userId: 'user-b', globalRole }, params: { schoolId: S }, headers: {} };
    const http = { switchToHttp: () => ({ getRequest: () => request }) } as never;
    return new CounterMethodsEditorGuard(identity).canActivate(http).then(() => 'allowed', (e) => e);
  };

  it('TenantAdmin, Principal and Accountant edit', async () => {
    await expect(run('TenantAdmin', [])).resolves.toBe('allowed');
    await expect(run('Staff', ['Principal'])).resolves.toBe('allowed');
    await expect(run('Staff', ['Accountant'])).resolves.toBe('allowed');
    await expect(run('Staff', ['VicePrincipal', 'Accountant'])).resolves.toBe('allowed');
  });

  it('Vice Principal, Teacher, Parent and no role are refused with FINANCE_SETTINGS_EDITOR_REQUIRED', async () => {
    for (const roles of [['VicePrincipal'], ['Teacher'], ['Parent'], []]) {
      const err = await run('Staff', roles);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({ code: 'FINANCE_SETTINGS_EDITOR_REQUIRED' });
    }
  });
});

describe('the counter refuses a switched-off way of paying', () => {
  it('flag on, cheque off: cheque is 400 COUNTER_METHOD_DISABLED; cash and wallets pass', async () => {
    flagOn();
    const { svc } = setup(storedRow({ cash: true, cheque: false, bank_transfer: true }));
    const err = await errorOf(svc.assertCounterMethodAllowed(S, 'cheque', context));
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({ code: 'COUNTER_METHOD_DISABLED', params: { method: 'cheque' } });
    await expect(svc.assertCounterMethodAllowed(S, 'cash', context)).resolves.toBeUndefined();
    await expect(svc.assertCounterMethodAllowed(S, 'esewa', context)).resolves.toBeUndefined();
  });

  it('every combination of flag, saved setting, switches and method (seeded loop)', async () => {
    let seed = 2358;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const gateways = paymentGatewayEnum.options as readonly PaymentGateway[];
    for (let i = 0; i < 3000; i++) {
      const on = next() < 0.5;
      const saved = next() < 0.7;
      const methods = { cash: next() < 0.5, cheque: next() < 0.5, bank_transfer: next() < 0.5 };
      const gateway = gateways[Math.floor(next() * gateways.length)];
      if (on) flagOn(); else flagOff();
      const { svc } = setup(saved ? storedRow(methods) : null);
      const isCounter = (COUNTER_METHODS as readonly string[]).includes(gateway);
      const refused = on && saved && isCounter && !methods[gateway as keyof CounterMethodSwitches];
      const err = await errorOf(svc.assertCounterMethodAllowed(S, gateway, context));
      expect(err === undefined ? 'passed' : (err as BadRequestException).getResponse()).toEqual(
        refused ? expect.objectContaining({ code: 'COUNTER_METHOD_DISABLED' }) : 'passed',
      );
    }
  });
});

describe('recordManualPayment and the switch', () => {
  const REACHED = new Error('reached invoice lookup');
  const build = (gateways: PaymentGatewaysService) => {
    const invoicesService = { getEntity: jest.fn(async () => { throw REACHED; }) } as any;
    const ddb = { getClient: jest.fn(async () => ({})), getItem: jest.fn(async () => null), transactWrite: jest.fn() } as any;
    const service = new PaymentsService(ddb, {} as any, {} as any, invoicesService, {} as any, {} as any, gateways, {} as any, {} as any);
    return { service, ddb, invoicesService };
  };
  const dto = (gateway: string) => ({ invoiceId: '00000000-0000-4000-8000-000000000001', gateway, amount: 1500 }) as any;

  it('flag on, cash off: refused before any read of the invoice or write', async () => {
    flagOn();
    const { service, ddb, invoicesService } = build(setup(storedRow({ cash: false, cheque: true, bank_transfer: true })).svc);
    const err = await errorOf(service.recordManualPayment(S, dto('cash'), context));
    expect((err as BadRequestException).getResponse()).toMatchObject({ code: 'COUNTER_METHOD_DISABLED' });
    expect(invoicesService.getEntity).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('flag off: the saved setting is not read and the payment goes on', async () => {
    flagOff();
    const gateways = setup(storedRow({ cash: false, cheque: false, bank_transfer: false }));
    const { service } = build(gateways.svc);
    await expect(service.recordManualPayment(S, dto('cash'), context)).rejects.toBe(REACHED);
    expect(gateways.ddb.getItem).not.toHaveBeenCalled();
  });

  it('a retry of an accepted payment still replays after its method was switched off', async () => {
    flagOn();
    const gateways = setup(storedRow({ cash: false, cheque: true, bank_transfer: true }));
    const { service, ddb } = build(gateways.svc);
    const prior = { paymentId: 'payment-a', status: 'completed', gateway: 'cash' };
    jest.spyOn(service as any, 'findByIdempotencyKey').mockResolvedValue(prior);
    jest.spyOn(service as any, 'withCurrentAmountDue').mockImplementation(async (_s: unknown, payment: unknown) => payment);

    await expect(service.recordManualPayment(S, { ...dto('cash'), idempotencyKey: 'key-a' }, context))
      .resolves.toMatchObject({ id: 'payment-a' });
    expect(gateways.ddb.getItem).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('flag on, nothing saved: the payment goes on', async () => {
    flagOn();
    const { service } = build(setup().svc);
    await expect(service.recordManualPayment(S, dto('bank_transfer'), context)).rejects.toBe(REACHED);
  });
});

function allOn(): CounterMethodSwitches {
  return { cash: true, cheque: true, bank_transfer: true };
}
