import { readFileSync } from 'fs';
import { join } from 'path';
import { ACADEMIC_FLAGS, NEVER_ALL_ON } from '../../server/application/libs/common-utils/src/academic-flags';
import { FINANCE_TENANT_FLAGS } from '../tenant/test-switches';
import { featureSwitch, planChange, Refusal, SWITCHES, LEAVE_SWITCHES, CLASS_SWITCHES, TEST_ONLY_SWITCHES } from './feature-switch';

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
  featureSwitch(table.ssm, { mode: 'preview', name: 'finPageReads', value: 'on', which: 'test', tenant: TENANT, ...input }, (l) => lines.push(l));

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

  describe('the test-only switches', () => {
    const names = Object.keys(TEST_ONLY_SWITCHES);

    it.each(names)('refuses %s for the pilot: every value, preview and apply', async (name) => {
      for (const mode of ['preview', 'apply'] as const) {
        for (const value of ['on', 'off', 'unset'] as const) {
          const table = fakeSsm({ academics: {}, identity: {} });
          await expect(run(table, { mode, value, name, which: 'pilot', tenant: OTHER, pilot: OTHER })).rejects.toThrow('never the pilot');
          // The pilot's id saved under the test secret is refused too.
          await expect(run(table, { mode, value, name, which: 'test', tenant: OTHER, pilot: OTHER })).rejects.toThrow('never the pilot');
          expect(table.writes).toEqual([]);
        }
      }
    });

    it.each(names)('changes only the test tenant key for %s, and says who it can message', async (name) => {
      const table = fakeSsm({ academics: {}, identity: {} });
      const service = TEST_ONLY_SWITCHES[name].services[0];
      const lines: string[] = [];
      await run(table, { mode: 'apply', name, pilot: OTHER, expect: `${service}:1` }, lines);
      expect(table.flags(service)).toEqual({ [`${name}@tenant:${TENANT}`]: 'on' });
      expect(lines[0]).toBe(`${name} can message: ${TEST_ONLY_SWITCHES[name].messages ?? 'no one'}`);
    });
  });

  it.each(Object.keys(TEST_ONLY_SWITCHES))('refuses %s under the pilot label even when the two ids differ', async (name) => {
    const table = fakeSsm({ [TEST_ONLY_SWITCHES[name].services[0]]: {} });
    await expect(run(table, { name, which: 'pilot', tenant: TENANT, pilot: OTHER })).rejects.toThrow('never the pilot');
    expect(table.writes).toEqual([]);
  });

  it.each(Object.keys(TEST_ONLY_SWITCHES))('refuses %s when the pilot id is not set', async (name) => {
    const table = fakeSsm({ [TEST_ONLY_SWITCHES[name].services[0]]: {} });
    await expect(run(table, { mode: 'apply', name, pilot: undefined, expect: `${TEST_ONLY_SWITCHES[name].services[0]}:1` })).rejects.toThrow("the pilot's id");
    expect(table.writes).toEqual([]);
  });

  it('refuses a run that does not say which tenant it is', async () => {
    await expect(run(fakeSsm({ finance: {} }), { which: undefined })).rejects.toThrow('test or pilot');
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

  it('lists real test-only switches under the service that reads them, none also open to the pilot', () => {
    for (const [name, { services }] of Object.entries(TEST_ONLY_SWITCHES)) {
      expect(services).toEqual([ACADEMIC_FLAGS[name as keyof typeof ACADEMIC_FLAGS]]);
      expect(SWITCHES[name]).toBeUndefined();
    }
  });

  it('offers only the leave switches of the writing ones to the pilot', () => {
    expect(Object.keys(LEAVE_SWITCHES)).toEqual(['acadStudentLeave', 'acadApprovalsInbox', 'acadStaffSelfLeave']);
    for (const [name, { services }] of Object.entries(LEAVE_SWITCHES)) {
      expect(services).toEqual([ACADEMIC_FLAGS[name as keyof typeof ACADEMIC_FLAGS]]);
      expect(SWITCHES[name]).toBeUndefined();
      expect(TEST_ONLY_SWITCHES[name]).toBeUndefined();
    }
  });

  it.each(Object.keys(LEAVE_SWITCHES))('changes only the pilot tenant key for %s, and says who it can message', async (name) => {
    const table = fakeSsm({ academics: {}, identity: {} });
    const service = LEAVE_SWITCHES[name].services[0];
    const lines: string[] = [];
    await run(table, { mode: 'apply', name, which: 'pilot', tenant: OTHER, pilot: OTHER, expect: `${service}:1` }, lines);
    expect(table.flags(service)).toEqual({ [`${name}@tenant:${OTHER}`]: 'on' });
    expect(lines[0]).toBe(`${name} can message: ${LEAVE_SWITCHES[name].messages ?? 'no one'}`);
  });

  it('offers the two classroom switches to either tenant', () => {
    expect(Object.keys(CLASS_SWITCHES)).toEqual(['acadSectionStaffWrite', 'acadClassroomStream']);
    for (const [name, { services }] of Object.entries(CLASS_SWITCHES)) {
      expect(services).toEqual([ACADEMIC_FLAGS[name as keyof typeof ACADEMIC_FLAGS]]);
      expect(SWITCHES[name]).toBeUndefined();
      expect(TEST_ONLY_SWITCHES[name]).toBeUndefined();
    }
  });

  it.each(Object.keys(CLASS_SWITCHES))('changes only the pilot tenant key for %s, and says who it can message', async (name) => {
    const table = fakeSsm({ academics: {} });
    const lines: string[] = [];
    await run(table, { mode: 'apply', name, which: 'pilot', tenant: OTHER, pilot: OTHER, expect: 'academics:1' }, lines);
    expect(table.flags('academics')).toEqual({ [`${name}@tenant:${OTHER}`]: 'on' });
    expect(lines[0]).toBe(`${name} can message: no one`);
  });

  it('the workflow tells the script which tenant and the pilot id in both jobs', () => {
    const yml = readFileSync(join(__dirname, '../../.github/workflows/feature-switch.yml'), 'utf8');
    expect(yml.match(/WHICH: \$\{\{ inputs\.tenant \}\}/g)).toHaveLength(2);
    expect(yml.match(/PILOT_TENANT_ID: \$\{\{ secrets\.TENANT_ID_PILOT \}\}/g)).toHaveLength(2);
    expect(yml.match(/--which "\$WHICH"/g)).toHaveLength(2);
  });

  it('the workflow offers exactly the listed switches', () => {
    const yml = readFileSync(join(__dirname, '../../.github/workflows/feature-switch.yml'), 'utf8');
    const options = yml.slice(yml.indexOf('options:'), yml.indexOf('value:'));
    expect([...options.matchAll(/- (\w+)/g)].map((m) => m[1]).sort()).toEqual([...Object.keys(SWITCHES), ...Object.keys(LEAVE_SWITCHES), ...Object.keys(CLASS_SWITCHES), ...Object.keys(TEST_ONLY_SWITCHES)].sort());
  });
});
