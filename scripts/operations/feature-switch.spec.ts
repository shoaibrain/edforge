import { readFileSync } from 'fs';
import { join } from 'path';
import { ACADEMIC_FLAGS, NEVER_ALL_ON } from '../../server/application/libs/common-utils/src/academic-flags';
import { FINANCE_TENANT_FLAGS } from '../tenant/test-switches';
import { featureSwitch, planChange, Refusal, SWITCHES } from './feature-switch';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function fakeSsm(values: Record<string, Record<string, string>>) {
  const store = new Map(Object.entries(values).map(([k, v]) => [`/edforge/core-flags/${k}`, { Value: JSON.stringify(v), Version: 1 }]));
  const writes: string[] = [];
  const send = jest.fn(async (command: { constructor: { name: string }; input: { Name: string; Value?: string } }) => {
    const { Name, Value } = command.input;
    if (command.constructor.name === 'PutParameterCommand') {
      writes.push(Name);
      store.set(Name, { Value: Value!, Version: store.get(Name)!.Version + 1 });
      return {};
    }
    return { Parameter: store.get(Name) };
  });
  const flags = (service: string) => JSON.parse(store.get(`/edforge/core-flags/${service}`)!.Value);
  return { ssm: { send } as never, writes, flags, store };
}

const run = (table: ReturnType<typeof fakeSsm>, input: Partial<Parameters<typeof featureSwitch>[1]>, lines: string[] = []) =>
  featureSwitch(table.ssm, { mode: 'preview', name: 'finPageReads', value: 'on', tenant: TENANT, ...input }, (l) => lines.push(l));

describe('feature-switch', () => {
  const others = { finPageReads: 'off', [`finPageReads@tenant:${OTHER}`]: 'on', finCheques: 'on' };

  it('preview writes nothing and prints the way back, with no tenant id or parameter value', async () => {
    const table = fakeSsm({ finance: others });
    const lines: string[] = [];
    await expect(run(table, {}, lines)).resolves.toEqual({ versions: 'finance:1' });
    expect(table.writes).toEqual([]);
    expect(lines.join('\n')).toContain('way back: run again with value unset');
    expect(lines.join('\n')).not.toMatch(new RegExp(`${TENANT}|${OTHER}`));
  });

  it('apply changes only the tenant key, and unset takes it away again', async () => {
    const table = fakeSsm({ finance: others });
    await run(table, { mode: 'apply', expect: 'finance:1' });
    expect(table.flags('finance')).toEqual({ ...others, [`finPageReads@tenant:${TENANT}`]: 'on' });
    await run(table, { mode: 'apply', value: 'unset', expect: 'finance:2' });
    expect(table.flags('finance')).toEqual(others);
  });

  it('refuses to apply over a change made since the preview', async () => {
    const table = fakeSsm({ finance: others });
    await expect(run(table, { mode: 'apply', expect: 'finance:7' })).rejects.toThrow('changed since the preview');
    expect(table.writes).toEqual([]);
  });

  it('writes the school search in all three services', async () => {
    const table = fakeSsm({ academics: {}, identity: {}, finance: {} });
    await run(table, { mode: 'apply', name: 'acadSchoolSearch', expect: 'academics:1,identity:1,finance:1' });
    expect(table.writes).toHaveLength(3);
  });

  it.each([
    'acadWhatsappQueue', 'acadAbsenceTexts', 'acadFeeReminders', 'acadSystemMessages', 'acadBillingMessages', 'acadNotices',
    'acadTransportPush', 'acadTestSinkEmail', 'finRemindSend', 'acadAttendanceDaySheets', 'constructor', 'nothing',
  ])('refuses %s', async (name) => {
    const table = fakeSsm({ academics: {}, identity: {}, finance: {} });
    await expect(run(table, { mode: 'apply', name })).rejects.toThrow(Refusal);
    expect(table.writes).toEqual([]);
  });

  it('refuses a missing tenant id and never creates a parameter', async () => {
    await expect(run(fakeSsm({ finance: {} }), { tenant: '' })).rejects.toThrow('tenant id secret');
    await expect(run(fakeSsm({}), {})).rejects.toThrow('never creates one');
  });

  it('refuses to grow a parameter past its tier', () => {
    const raw = JSON.stringify({ pad: 'x'.repeat(4070) });
    expect(() => planChange(raw, 'finPageReads', TENANT, 'on')).toThrow('size limit');
  });

  it('lists only real switches, under the service that reads them, none that the all-on list holds back', () => {
    for (const [name, services] of Object.entries(SWITCHES)) {
      expect(NEVER_ALL_ON.has(name)).toBe(false);
      if (name === 'acadSchoolSearch') continue;
      if (name.startsWith('fin')) {
        expect(FINANCE_TENANT_FLAGS).toContain(name);
        expect(services).toEqual(['finance']);
      } else {
        expect(services).toEqual([ACADEMIC_FLAGS[name as keyof typeof ACADEMIC_FLAGS]]);
      }
    }
  });

  it('the workflow offers exactly the listed switches', () => {
    const yml = readFileSync(join(__dirname, '../../.github/workflows/feature-switch.yml'), 'utf8');
    const options = yml.slice(yml.indexOf('options:'), yml.indexOf('value:'));
    expect([...options.matchAll(/- (\w+)/g)].map((m) => m[1]).sort()).toEqual(Object.keys(SWITCHES).sort());
  });
});
