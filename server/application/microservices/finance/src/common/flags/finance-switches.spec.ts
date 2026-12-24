/** The three env-switched finance features: the env decides the default for everyone; a tenant key can only turn one off. */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { ServiceUnavailableException } from '@nestjs/common';
import { runtimeFlags } from '@app/common-utils';
import { FINANCE_SWITCHES, financeSwitchOn, type FinanceSwitch } from './finance-flags';

const ENV: Record<FinanceSwitch, string> = {
  finAgreements: 'BILLING_AGREEMENTS_ENABLED',
  finChargeAdjustments: 'FINANCE_CHARGE_ADJUSTMENTS_ENABLED',
  finCounterDiscounts: 'FINANCE_COUNTER_DISCOUNTS_ENABLED',
};
const KEYS = ['CORE_FLAGS_JSON', ...Object.values(ENV)];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const withFlags = (finance: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance }); };

describe('financeSwitchOn', () => {
  afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it('covers exactly the three switches', () => {
    expect(Object.keys(FINANCE_SWITCHES).sort()).toEqual(['finAgreements', 'finChargeAdjustments', 'finCounterDiscounts']);
  });

  it('with no keys, matches the environment exactly as before', async () => {
    withFlags({});
    delete process.env.BILLING_AGREEMENTS_ENABLED;
    delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
    delete process.env.FINANCE_COUNTER_DISCOUNTS_ENABLED;
    expect(await financeSwitchOn('finAgreements', 't-1')).toBe(true);
    expect(await financeSwitchOn('finChargeAdjustments', 't-1')).toBe(false);
    expect(await financeSwitchOn('finCounterDiscounts', 't-1')).toBe(false);
    process.env.BILLING_AGREEMENTS_ENABLED = 'false';
    expect(await financeSwitchOn('finAgreements', 't-1')).toBe(false);
  });

  it.each(Object.keys(ENV) as FinanceSwitch[])('%s: a tenant key off turns it off for that tenant only', async (key) => {
    process.env[ENV[key]] = 'true';
    for (const off of ['off', 'false']) {
      withFlags({ [`${key}@tenant:t-1`]: off });
      expect(await financeSwitchOn(key, 't-1')).toBe(false);
      expect(await financeSwitchOn(key, 't-2')).toBe(true);
    }
  });

  it.each(Object.keys(ENV) as FinanceSwitch[])('%s: a global key off turns it off for everyone; a tenant key on wins back only that tenant', async (key) => {
    process.env[ENV[key]] = 'true';
    withFlags({ [key]: 'off', [`${key}@tenant:t-1`]: 'on' });
    expect(await financeSwitchOn(key, 't-1')).toBe(true);
    expect(await financeSwitchOn(key, 't-2')).toBe(false);
  });

  it.each(Object.keys(ENV) as FinanceSwitch[])('%s: no key turns it on when the environment has it off', async (key) => {
    process.env[ENV[key]] = 'false';
    withFlags({ [key]: 'on', [`${key}@tenant:t-1`]: 'on' });
    expect(await financeSwitchOn(key, 't-1')).toBe(false);
  });

  it.each(Object.keys(ENV) as FinanceSwitch[])('%s: with no good read of the switches yet, refuses with try again instead of guessing on', async (key) => {
    process.env[ENV[key]] = 'true';
    delete process.env.CORE_FLAGS_JSON;
    const spy = jest.spyOn(runtimeFlags(), 'forServiceKnown').mockResolvedValue(undefined);
    try {
      const err = await financeSwitchOn(key, 't-1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect((err as ServiceUnavailableException).getResponse()).toMatchObject({ code: 'FINANCE_SWITCHES_UNREAD' });
      expect(spy).toHaveBeenCalledWith('finance');
    } finally {
      spy.mockRestore();
    }
  });

  it('with the environment off, answers off without reading the switches at all', async () => {
    process.env.BILLING_AGREEMENTS_ENABLED = 'false';
    const spy = jest.spyOn(runtimeFlags(), 'forServiceKnown').mockResolvedValue(undefined);
    try {
      expect(await financeSwitchOn('finAgreements', 't-1')).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
