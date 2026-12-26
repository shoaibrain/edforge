/// <reference types="node" />
/**
 * Stored attendance days for every school of one tenant: preview, then fill,
 * compare and switch `acadAttendanceDaySheets` on, or switch it off. Run by
 * the `attendance-day-sheets` workflow; see
 * docs/academics-core/attendance-day-sheets.md.
 *
 *   TENANT_ID=<id> npx ts-node ... scripts/operations/attendance-day-sheets-switch.ts preview|on|off
 *
 * `on` switches nothing unless the fill and the compare are both clean, and
 * switches back off if the compare after switching is not. The workflow logs
 * are public: only totals are printed, no ids, names, dates or AWS messages.
 */
import { appendFileSync } from 'fs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { CLASSES, exitCode, parseArgs, run, type DayClass } from './attendance-day-sheets';
import { planChange, Refusal, type Value } from './feature-switch';

const SWITCH = 'acadAttendanceDaySheets';
const PARAM = '/edforge/core-flags/academics';
const DAYS_BACK = 398;
/** The service caches switches for 60 s. */
const SETTLE_MS = 90_000;

export interface Deps {
  doc: DynamoDBDocumentClient;
  ssm: Pick<SSMClient, 'send'>;
  tenant: string;
  region: string;
  log: (line: string) => void;
  wait: (ms: number) => Promise<void>;
  now?: () => number;
}

async function schoolIds({ doc, tenant }: Deps): Promise<string[]> {
  const ids: string[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: 'edforge-identity-basic',
      KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :s)',
      ExpressionAttributeValues: { ':t': tenant, ':s': 'SCHOOL#' },
      ProjectionExpression: 'entityKey',
      ExclusiveStartKey: startKey,
    }));
    for (const item of page.Items ?? []) {
      const parts = String(item.entityKey).split('#');
      if (parts.length === 2) ids.push(parts[1]);
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  if (!ids.length) throw new Refusal('No school found: check the tenant id secret');
  return ids;
}

/** One pass over every school; prints totals and answers whether every day matched or was stored. */
async function pass(deps: Deps, schools: string[], mode: 'compare' | 'fill', apply: boolean): Promise<boolean> {
  const now = deps.now?.() ?? Date.now();
  const day = (offset: number) => new Date(now + offset * 86_400_000).toISOString().slice(0, 10);
  const totals = new Map<DayClass, number>();
  let days = 0;
  let stored = 0;
  let clean = true;
  for (const school of schools) {
    const args = parseArgs([
      mode, '--table', 'edforge-academics-basic', '--region', deps.region, '--tenant', deps.tenant,
      '--school', school, '--from', day(-DAYS_BACK), '--to', day(1), ...(apply ? ['--apply'] : []),
    ]);
    const report = await run(deps.doc, args);
    days += report.dates.length;
    stored += report.stored;
    for (const d of report.dates) totals.set(d.cls, (totals.get(d.cls) ?? 0) + 1);
    if (exitCode(args, report) !== 0) clean = false;
  }
  deps.log(`${mode}${mode === 'fill' && !apply ? ' (dry run)' : ''}: days with attendance ${days}; `
    + `${CLASSES.map((c) => `${c} ${totals.get(c) ?? 0}`).join(', ')}${mode === 'fill' ? `; stored ${stored}` : ''}`);
  return clean;
}

async function readFlags({ ssm }: Deps): Promise<string> {
  const r = await ssm.send(new GetParameterCommand({ Name: PARAM }));
  if (!r.Parameter?.Value) throw new Refusal('The academics switch parameter is missing; this never creates one');
  return r.Parameter.Value;
}

async function setSwitch(deps: Deps, value: Value): Promise<void> {
  const change = planChange(await readFlags(deps), SWITCH, deps.tenant, value);
  await deps.ssm.send(new PutParameterCommand({ Name: PARAM, Value: change.next, Type: 'String', Overwrite: true }));
  deps.log(`${SWITCH}: this tenant ${change.before} -> ${value}; ${change.others} other entries kept`);
}

export async function daySheets(deps: Deps, step: 'preview' | 'on' | 'off'): Promise<void> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(deps.tenant)) {
    throw new Refusal('The tenant id secret is missing or is not an id');
  }
  if (step === 'off') return setSwitch(deps, 'off');

  const current = planChange(await readFlags(deps), SWITCH, deps.tenant, 'on');
  if (current.every === 'on') throw new Refusal('The switch is on for every tenant; nothing to do here');
  deps.log(`switch now: this tenant ${current.before}; every tenant ${current.every}; on the test list ${current.onTestList ? 'yes' : 'no'}`);
  const schools = await schoolIds(deps);
  deps.log(`schools: ${schools.length}`);

  if (step === 'preview') {
    await pass(deps, schools, 'fill', false);
    await pass(deps, schools, 'compare', false);
    return;
  }

  if (!(await pass(deps, schools, 'fill', true)) || !(await pass(deps, schools, 'compare', false))) {
    throw new Refusal('STOPPED: not every day is stored and matching. The switch was not changed. Run again in 15 minutes; if it repeats, ask.');
  }
  await setSwitch(deps, 'on');
  let clean = false;
  try {
    await deps.wait(SETTLE_MS);
    clean = await pass(deps, schools, 'compare', false);
  } finally {
    if (!clean) await setSwitch(deps, 'off');
  }
  if (!clean) throw new Refusal('STOPPED: the compare after switching on was not clean, so the switch is off again.');
  deps.log('DONE: clean, and the switch is on. Way back: run again with action "off".');
}

async function main(): Promise<void> {
  const step = process.argv[2];
  if (step !== 'preview' && step !== 'on' && step !== 'off') throw new Refusal('First argument must be preview, on or off');
  const region = process.env.AWS_REGION ?? '';
  await daySheets({
    doc: DynamoDBDocumentClient.from(new DynamoDBClient({ region }), { marshallOptions: { removeUndefinedValues: true } }),
    ssm: new SSMClient({ region }),
    tenant: process.env.TENANT_ID ?? '',
    region,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (line) => {
      console.log(line);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
    },
  }, step);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    console.error(e instanceof Refusal ? e.message : `FAILED: ${(e as Error)?.name ?? 'error'}`);
    process.exit(1);
  });
}
