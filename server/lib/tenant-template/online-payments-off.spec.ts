/**
 * FIN-9.8 (F-02, latent) — the payment sweep's schedule ships DISABLED.
 * The tenant stack builds FinanceSchedules without paymentSweepEnabled, the
 * construct then disables the sweep, and the task definition keeps
 * DISABLE_PAYMENT_SWEEP=true. Enabling online payments means changing this
 * spec on purpose (with the adapter spec in the finance service).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { FinanceSchedules } from './finance-schedules';

describe('online payments stay off: the sweep schedule (FIN-9.8)', () => {
  const stackSource = fs.readFileSync(path.join(__dirname, 'tenant-template-stack.ts'), 'utf8');

  it('the stack builds the finance schedules exactly once, without paymentSweepEnabled', () => {
    const calls = stackSource.match(/new FinanceSchedules\([^)]*\)/g) ?? [];
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toMatch(/paymentSweepEnabled/);
  });

  it('built that way, the sweep schedule is DISABLED while the other timers run', () => {
    const stack = new cdk.Stack(new cdk.App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
    const fn = new lambda.Function(stack, 'Fn', { runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.scheduledHandler', code: lambda.Code.fromInline('x') });
    new FinanceSchedules(stack, 'S', { fn, enabled: true });
    const states = Object.fromEntries(
      Object.values(Template.fromStack(stack).findResources('AWS::Scheduler::Schedule')).map((r) => [JSON.parse(r.Properties.Target.Input).job, r.Properties.State]),
    );
    expect(states['payment-sweep']).toBe('DISABLED');
    expect(Object.entries(states).filter(([job]) => job !== 'payment-sweep').every(([, s]) => s === 'ENABLED')).toBe(true);
  });

  it('the finance task definition keeps DISABLE_PAYMENT_SWEEP=true', () => {
    const info = fs.readFileSync(path.join(__dirname, '../../service-info.txt'), 'utf8');
    expect(info).toMatch(/"DISABLE_PAYMENT_SWEEP":\s*"true"/);
  });
});
