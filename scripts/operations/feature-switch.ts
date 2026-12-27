/// <reference types="node" />
/**
 * One feature switch, on or off for one tenant. Run by the `feature-switch`
 * workflow, which keeps the tenant id in an environment secret.
 *
 *   TENANT_ID=<id> npx ts-node ... scripts/operations/feature-switch.ts preview|apply \
 *     --switch <name> --value on|off|unset [--expect <versions from preview>]
 *
 * Only listed switches can be changed, and adding one is a reviewed change.
 * SWITCHES, for either tenant: each only lets people read something.
 * LEAVE_SWITCHES, for either tenant: student leave, which families ask for and
 * staff decide, and staff asking for their own leave.
 * CLASS_SWITCHES, for either tenant: what a teacher may do in their own class.
 * TEST_ONLY_SWITCHES, for the test workspace only, whose people are made up:
 * some let a flow write and message inside the app. Only the tenant's own
 * `<switch>@tenant:<id>` key is written; every other entry is kept.
 *
 * The workflow logs are public: nothing here prints a tenant id, a parameter
 * value or an AWS error message.
 */
import { appendFileSync } from 'fs';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

type Service = 'academics' | 'identity' | 'finance';

export const SWITCHES: Readonly<Record<string, readonly Service[]>> = {
  acadSchoolSearch: ['academics', 'identity', 'finance'],
  acadAttendanceMarkerName: ['academics'],
  acadCalendarEventDetail: ['identity'],
  acadClassDay: ['academics'],
  acadClassTeacherRead: ['academics'],
  acadClassroomMarksLeft: ['academics'],
  acadFamilyCount: ['academics'],
  acadFamilyDueWork: ['academics'],
  acadFamilyHomeroomName: ['academics'],
  acadLeaveSheetReads: ['academics'],
  acadResultsRead: ['academics'],
  acadStaffCoverRead: ['identity'],
  acadStaffNamesRead: ['identity'],
  acadStudentClassSection: ['academics'],
  acadStudentEntrySource: ['academics'],
  acadStudentListPhone: ['academics'],
  finApprovalsRead: ['finance'],
  finCreditNoteHistory: ['finance'],
  finOwedBySection: ['finance'],
  finPageReads: ['finance'],
};

/** Either tenant. They let a classroom's own staff write. */
export const CLASS_SWITCHES: Readonly<Record<string, { services: readonly Service[]; messages: string | null }>> = {
  acadSectionStaffWrite: { services: ['academics'], messages: null },
  acadClassroomStream: { services: ['academics'], messages: null },
};

/** Either tenant. They let people write, so each says who it can message. */
export const LEAVE_SWITCHES: Readonly<Record<string, { services: readonly Service[]; messages: string | null }>> = {
  acadStudentLeave: { services: ['academics'], messages: null },
  acadApprovalsInbox: { services: ['academics'], messages: 'teachers, in the app, when a leader presses Remind' },
  acadStaffSelfLeave: { services: ['identity'], messages: null },
};

/** Never the pilot, and no switch that messages a family. `messages` says who it can message once on; null means no one. */
export const TEST_ONLY_SWITCHES: Readonly<Record<string, { services: readonly Service[]; messages: string | null }>> = {
  acadTransportTripEvents: { services: ['academics'], messages: null },
};

export type Which = 'test' | 'pilot';

export type Value = 'on' | 'off' | 'unset';

const STANDARD_LIMIT = 4096;
const ADVANCED_LIMIT = 8192;
const PREFIX = '/edforge/core-flags';

export class Refusal extends Error {}

export interface Change {
  before: string;
  every: string;
  onTestList: boolean;
  others: number;
  next: string;
}

/** The parameter value with only the tenant's own key changed. */
export function planChange(raw: string, name: string, tenant: string, value: Value): Change {
  let flags: unknown;
  try {
    flags = JSON.parse(raw);
  } catch {
    throw new Refusal('A switch parameter is not valid JSON; nothing is changed');
  }
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) throw new Refusal('A switch parameter is not a JSON object; nothing is changed');
  const map = flags as Record<string, unknown>;
  const key = `${name}@tenant:${tenant}`;
  const shown = (v: unknown) => (v === undefined || v === '' ? 'unset' : v === 'on' || v === 'enforce' ? 'on' : v === 'off' ? 'off' : v === 'warn' ? 'warn' : 'other');
  const list = map['acadAllOn@tenants'];
  const after = { ...map };
  if (value === 'unset') delete after[key];
  else after[key] = value;
  const next = JSON.stringify(after);
  const limit = raw.length > STANDARD_LIMIT ? ADVANCED_LIMIT : STANDARD_LIMIT;
  if (next.length > limit) throw new Refusal('The switch parameter would pass its size limit; nothing is changed');
  return {
    before: shown(map[key]),
    every: shown(map[name]),
    onTestList: typeof list === 'string' && list.split(',').some((id) => id.trim() === tenant),
    others: Object.keys(map).filter((k) => k !== key).length,
    next,
  };
}

export async function featureSwitch(
  ssm: Pick<SSMClient, 'send'>,
  input: { mode: 'preview' | 'apply'; name: string; value: Value; which: Which; tenant: string; pilot?: string; expect?: string },
  log: (line: string) => void,
): Promise<{ versions: string }> {
  const has = (list: object) => Object.prototype.hasOwnProperty.call(list, input.name);
  const testOnly = has(TEST_ONLY_SWITCHES) ? TEST_ONLY_SWITCHES[input.name] : undefined;
  const leave = has(LEAVE_SWITCHES) ? LEAVE_SWITCHES[input.name] : undefined;
  const classroom = has(CLASS_SWITCHES) ? CLASS_SWITCHES[input.name] : undefined;
  const services = testOnly?.services ?? leave?.services ?? classroom?.services ?? (has(SWITCHES) ? SWITCHES[input.name] : undefined);
  if (!services) throw new Refusal(`${input.name} cannot be changed here: only the listed switches can`);
  if (input.which !== 'test' && input.which !== 'pilot') throw new Refusal('tenant must be test or pilot');
  if (testOnly && !input.pilot) {
    throw new Refusal(`${input.name} needs the pilot's id to be set first, so the pilot can be refused`);
  }
  // The second check catches the pilot's id saved under the test secret.
  if (testOnly && (input.which !== 'test' || input.tenant === input.pilot)) {
    throw new Refusal(`${input.name} can be changed for the test workspace only, never the pilot`);
  }
  if (!['on', 'off', 'unset'].includes(input.value)) throw new Refusal('value must be on, off or unset');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.tenant)) throw new Refusal('The tenant id secret is missing or is not an id');

  const read = async (service: Service) => {
    const r = await ssm.send(new GetParameterCommand({ Name: `${PREFIX}/${service}` }));
    if (!r.Parameter?.Value) throw new Refusal(`The ${service} switch parameter is missing; this never creates one`);
    return { raw: r.Parameter.Value, version: r.Parameter.Version };
  };

  const plans: Array<{ service: Service; version?: number; change: Change }> = [];
  for (const service of services) {
    const { raw, version } = await read(service);
    plans.push({ service, version, change: planChange(raw, input.name, input.tenant, input.value) });
  }
  const versions = plans.map((p) => `${p.service}:${p.version}`).join(',');

  const writes = testOnly ?? leave ?? classroom;
  if (writes) log(`${input.name} can message: ${writes.messages ?? 'no one'}`);
  for (const { service, change } of plans) {
    log(`${input.name} (${service}): this tenant ${change.before} -> ${input.value}; every tenant ${change.every}; `
      + `on the test list ${change.onTestList ? 'yes' : 'no'}; ${change.others} other entries kept`);
    log(`  way back: run again with value ${change.before === 'on' || change.before === 'off' || change.before === 'unset' ? change.before : `(was ${change.before}: ask before changing)`}`);
    if (input.value === 'unset' && change.onTestList) log('  note: a tenant on the test list reads most switches as on when unset');
  }
  if (input.mode === 'preview') return { versions };

  if (input.expect !== versions) throw new Refusal('A switch parameter changed since the preview; run the workflow again');
  if (plans.some((p) => p.change.before === 'warn' || p.change.before === 'other')) {
    throw new Refusal('This tenant has a value that "way back" cannot restore; nothing is changed');
  }
  for (const { service, change } of plans) {
    await ssm.send(new PutParameterCommand({ Name: `${PREFIX}/${service}`, Value: change.next, Type: 'String', Overwrite: true }));
    const after = await read(service);
    if (after.raw !== change.next) throw new Refusal(`The ${service} switch parameter does not read back as written; check it`);
    log(`written: ${service}. It takes up to 60 seconds.`);
  }
  return { versions };
}

async function main(): Promise<void> {
  const [mode, ...rest] = process.argv.slice(2);
  const get = (flag: string) => (rest.indexOf(flag) < 0 ? undefined : rest[rest.indexOf(flag) + 1]);
  if (mode !== 'preview' && mode !== 'apply') throw new Refusal('First argument must be preview or apply');
  const { versions } = await featureSwitch(
    new SSMClient({ region: process.env.AWS_REGION }),
    {
      mode, name: get('--switch') ?? '', value: get('--value') as Value, which: get('--which') as Which,
      tenant: process.env.TENANT_ID ?? '', pilot: process.env.PILOT_TENANT_ID || undefined, expect: get('--expect'),
    },
    (line) => {
      console.log(line);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
    },
  );
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `versions=${versions}\n`);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    console.error(e instanceof Refusal ? e.message : `FAILED: ${(e as Error)?.name ?? 'error'}`);
    process.exit(1);
  });
}
