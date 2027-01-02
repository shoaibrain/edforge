/**
 * #2394 — turn every switch on for a test tenant, so every screen can be tested.
 *
 *   EDFORGE_API_BASE=<invoke url> EDFORGE_JWT=<TenantAdmin id token> \
 *   AWS_PROFILE=<operator profile> npx tsx scripts/tenant/test-switches.ts \
 *     --confirm-name "<tenant name>" [--execute] [--region ap-south-1] \
 *     [--identity-table edforge-identity-basic] [--flag-prefix /edforge/core-flags] \
 *     [--services academics,identity,finance] [--replace-tenant-keys]
 *
 * Three kinds of switch, all read from what the code declares, so a switch
 * added later is covered without editing this script:
 *   - every school's `features` (schoolFeaturesSchema), through
 *     PATCH /schools/:id/configuration;
 *   - the tenant's `features` (FEATURE_FLAG_KEYS), through PATCH /tenants/:id/settings;
 *   - the per-tenant runtime switches: the tenant id is added to the
 *     `acadAllOn@tenants` key of the academics and identity parameters (each
 *     service applies it only while the tenant's tag reads internal-*, and
 *     never to NEVER_ALL_ON). The switches in OWN_KEY_SWITCHES get the
 *     tenant's own `<flag>@tenant:<id>` key too. Finance cannot read tags, so
 *     its parameter gets only those tenant keys. Nothing else in a parameter
 *     changes, and a tenant key already set is kept.
 * Not covered, because they are environment-wide and would reach every
 * tenant: the global core flags and the finance `*_ENABLED` environment
 * variables. The summary names none of them.
 *
 * Refusals (exit 2, nothing written):
 *   - the JWT's tenant has no identity METADATA row, or no tenantTag;
 *   - the tenantTag is not `internal-*` (`production` and untagged tenants never qualify);
 *   - with --execute, --confirm-name is not the tenant's name exactly;
 *   - a service parameter is missing (this script never creates one), is not a
 *     JSON object, or would grow past the limit of the tier it has: 4 KB for
 *     Standard, 8 KB for Advanced (the message names it and gives its size, so
 *     a dry run is enough to see). A write keeps the tier; nothing raises it.
 *
 * --replace-tenant-keys helps an academics or identity parameter that would
 * pass the limit: it removes this tenant's own `on` keys that the all-on list
 * already answers, so the tenant's switches read the same. Only for a
 * parameter that needs it; no other tenant's key and no global key changes.
 * The guard is read again immediately before the first write.
 *
 * Dry run unless --execute. Output is counts only: no ids, names or tokens.
 * Needs dynamodb:GetItem on the identity table and ssm:GetParameter,
 * ssm:DescribeParameters and ssm:PutParameter for the service parameters: an
 * operator profile.
 */
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { DescribeParametersCommand, GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { FEATURE_FLAG_KEYS, schoolFeaturesSchema } from '@aibrains/shared-types';
import { ACADEMIC_FLAGS, NEVER_ALL_ON, TEST_TENANTS_ALL_ON_KEY, listedAllOn } from '../../server/application/libs/common-utils/src/academic-flags';

export class Refusal extends Error {}

/** finance-flags.ts FINANCE_FLAGS (that file needs the service's path aliases; the spec pins the two equal). */
export const FINANCE_TENANT_FLAGS = ['finApprovalsRead', 'finCheques', 'finHostelProration', 'acadSchoolSearch', 'finMoneyApprovals', 'finCreditNoteReasons', 'finCreditNoteHistory', 'finBilledTwiceDecisions', 'finDraftDuplicates', 'finRemindSend', 'finOwedBySection', 'finCounterMethods', 'finMultiBillPay', 'finDeliveryStatus', 'finPageReads', 'finCounterCard', 'finPaperCheck', 'finBilledMonths', 'finVaryingFees'] as const;

/**
 * Switches the all-on list does not answer: school search is read without it,
 * the test sinks get a key so a failed tag read on the list cannot let a real
 * message out, and the rest are in NEVER_ALL_ON. On a test tenant none of them reaches
 * anyone by itself: no SMS provider exists, pushes go to the test sink, and a
 * fee reminder leaves only when a person sends one.
 */
export const OWN_KEY_SWITCHES: Readonly<Record<string, readonly string[]>> = {
  academics: ['acadSchoolSearch', 'acadSmsWallet', 'acadResidenceRoomRules', 'acadTransportTripEvents', 'acadTransportPlanChanges', 'acadIncidents', 'acadHealthRoom', 'acadTestSinkPush'],
  identity: ['acadSchoolSearch', 'acadTestSinkEmail'],
};

const TEST_TAG = /^internal-[a-z0-9-]+$/;
const SSM_STANDARD_LIMIT = 4096;
const SSM_ADVANCED_LIMIT = 8192;

type Tier = 'Standard' | 'Advanced';
const limitOf = (tier: Tier | undefined): number => (tier === 'Advanced' ? SSM_ADVANCED_LIMIT : SSM_STANDARD_LIMIT);
export const SCHOOL_SWITCHES = Object.keys(schoolFeaturesSchema.shape);
export const TENANT_SWITCHES: readonly string[] = FEATURE_FLAG_KEYS;

export interface Args {
  confirmName?: string;
  execute: boolean;
  region: string;
  identityTable: string;
  flagPrefix: string;
  services: string[];
  replaceTenantKeys: boolean;
}

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i < 0) return undefined;
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return value;
  };
  const execute = argv.includes('--execute');
  const confirmName = get('--confirm-name');
  if (execute && !confirmName) throw new Error('--execute needs --confirm-name "<tenant name>"');
  return {
    confirmName,
    execute,
    region: get('--region') ?? 'ap-south-1',
    identityTable: get('--identity-table') ?? 'edforge-identity-basic',
    flagPrefix: (get('--flag-prefix') ?? '/edforge/core-flags').replace(/\/$/, ''),
    services: (get('--services') ?? 'academics,identity,finance').split(',').map((s) => s.trim()).filter(Boolean),
    replaceTenantKeys: argv.includes('--replace-tenant-keys'),
  };
}

export function assertTestTenant(meta: { name?: string; tenantTag?: string } | undefined, args: Pick<Args, 'execute' | 'confirmName'>): void {
  if (!meta) throw new Refusal('Refusing: the tenant has no identity METADATA row');
  if (!meta.tenantTag) throw new Refusal('Refusing: the tenant has no tenantTag, so it cannot be shown to be a test tenant');
  if (!TEST_TAG.test(meta.tenantTag)) throw new Refusal(`Refusing: tenantTag '${meta.tenantTag}' is not a test tag (internal-*)`);
  if (args.execute && args.confirmName !== meta.name) throw new Refusal('Refusing --execute: --confirm-name is not the tenant name exactly');
}

/** The switches still off in a features map. */
export function switchesOff(features: Record<string, unknown> | undefined, keys: readonly string[]): string[] {
  return keys.filter((k) => features?.[k] !== true);
}

function parseFlags(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Refusal('Refusing: a runtime-flag parameter is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Refusal('Refusing: a runtime-flag parameter is not a JSON object');
  return parsed as Record<string, unknown>;
}

const bytes = (value: string): number => Buffer.byteLength(value, 'utf8');

/** The parameter value with the tenant added to the all-on list, or undefined when it is already listed. */
function listTenant(raw: string, tenantId: string): string | undefined {
  const flags = parseFlags(raw);
  const current = flags[TEST_TENANTS_ALL_ON_KEY];
  if (current !== undefined && typeof current !== 'string') throw new Refusal(`Refusing: ${TEST_TENANTS_ALL_ON_KEY} is not a string`);
  const ids = (current ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (ids.includes(tenantId)) return undefined;
  return JSON.stringify({ ...flags, [TEST_TENANTS_ALL_ON_KEY]: [...ids, tenantId].join(',') });
}

/**
 * Finance cannot read tenant tags, so it ignores the all-on list: the finance
 * parameter instead gets the tenant's own `<flag>@tenant:<id>` keys set `on`,
 * written only after this script has proved the tag. A key already set is
 * kept, so a switch the operator turned off stays off. Undefined when nothing
 * changes.
 */
function setFinanceKeys(raw: string, tenantId: string): string | undefined {
  const flags = { ...parseFlags(raw) };
  let changed = false;
  for (const key of FINANCE_TENANT_FLAGS) {
    const k = `${key}@tenant:${tenantId}`;
    if (flags[k] === undefined) { flags[k] = 'on'; changed = true; }
  }
  return changed ? JSON.stringify(flags) : undefined;
}

const withinLimit = (next: string | undefined): string | undefined => {
  if (next && bytes(next) > SSM_STANDARD_LIMIT) throw new Refusal('Refusing: the parameter would pass the 4 KB standard-parameter limit');
  return next;
};

/** Every other key is kept as it was. */
export const withTenantAllOn = (raw: string, tenantId: string): string | undefined => withinLimit(listTenant(raw, tenantId));
export const withFinanceTenantKeysOn = (raw: string, tenantId: string): string | undefined => withinLimit(setFinanceKeys(raw, tenantId));

/** Switches some reader looks up without the all-on list, so a tenant key for them is never redundant. */
export const READ_WITHOUT_LIST: ReadonlySet<string> = new Set(['acadSchoolSearch', 'acadGuardianDocuments', 'acadSharedContacts']);

/** This tenant's `on` keys in a service's parameter that listing the tenant answers the same way. */
export function coveredTenantKeys(raw: string, service: string, tenantId: string): string[] {
  const flags = parseFlags(raw);
  return Object.entries(ACADEMIC_FLAGS)
    .filter(([key, owner]) => owner === service && !NEVER_ALL_ON.has(key) && !READ_WITHOUT_LIST.has(key) && !OWN_KEY_SWITCHES[service]?.includes(key))
    .map(([key]) => `${key}@tenant:${tenantId}`)
    .filter((k) => flags[k] === 'on' || flags[k] === 'enforce');
}

interface Planned {
  value?: string;
  removed: number;
}

function planValue(name: string, service: string, raw: string, tenantId: string, replace: boolean, limit: number): Planned {
  const next = service === 'finance' ? setFinanceKeys(raw, tenantId) : withOwnKeys(raw, listTenant(raw, tenantId), service, tenantId);
  if (!next || bytes(next) <= limit) return { value: next, removed: 0 };

  const covered = service === 'finance' ? [] : coveredTenantKeys(next, service, tenantId);
  const flags = parseFlags(next);
  for (const k of covered) delete flags[k];
  const smaller = JSON.stringify(flags);
  if (replace && covered.length && bytes(smaller) <= limit) return { value: smaller, removed: covered.length };

  const way = covered.length && bytes(smaller) <= limit
    ? `--replace-tenant-keys removes ${covered.length} of this tenant's keys that the all-on list already answers (it would then be ${bytes(smaller)} bytes)`
    : `replacing this tenant's keys would not make it fit; --services can leave ${service} out`;
  throw new Refusal(`Refusing: ${name} is ${bytes(raw)} bytes and would become ${bytes(next)}, past the ${limit} byte limit; ${way}`);
}

/** The list's value (or `raw` when already listed) with the service's own-key switches on. A key already set is kept. */
function withOwnKeys(raw: string, listed: string | undefined, service: string, tenantId: string): string | undefined {
  const flags = parseFlags(listed ?? raw);
  const unset = (OWN_KEY_SWITCHES[service] ?? []).map((k) => `${k}@tenant:${tenantId}`).filter((k) => flags[k] === undefined);
  return unset.length ? JSON.stringify({ ...flags, ...Object.fromEntries(unset.map((k) => [k, 'on'])) }) : listed;
}

/**
 * The service's switches that read off for this tenant today: no `on` in its own
 * key or the global one, and not answered by the all-on list. Kill switches that
 * are on when unset are left out. Names only.
 */
export function offForTenant(raw: string, service: string, tenantId: string): string[] {
  const flags = parseFlags(raw);
  const listed = listedAllOn(flags, tenantId);
  return Object.entries(ACADEMIC_FLAGS)
    .filter(([key, owner]) => owner === service && key !== 'acadGuardianDocuments' && key !== 'acadSharedContacts')
    .filter(([key]) => {
      const own = flags[`${key}@tenant:${tenantId}`];
      if (typeof own !== 'string' || !own) {
        if (listed && !NEVER_ALL_ON.has(key) && !READ_WITHOUT_LIST.has(key)) return false;
      }
      const value = typeof own === 'string' && own ? own : flags[key];
      return value !== 'on' && value !== 'enforce';
    })
    .map(([key]) => key);
}

export function decodeTenantId(jwt: string): string {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new Error('EDFORGE_JWT is not a JWT');
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
  const tenantId = claims['custom:tenantId'];
  if (typeof tenantId !== 'string' || !tenantId) throw new Error('The JWT carries no custom:tenantId claim');
  return tenantId;
}

type Http = <T>(method: string, path: string, body?: unknown) => Promise<T>;

function httpClient(base: string, jwt: string, fetchFn: typeof fetch): Http {
  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetchFn(`${base.replace(/\/$/, '')}${path}`, {
      method,
      headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    // Status and route shape only: bodies can echo ids.
    if (!res.ok) throw new Error(`${method} ${path.split('?')[0].replace(/\/[0-9a-f-]{36}/gi, '/<id>')} → ${res.status}`);
    return (text ? JSON.parse(text) : undefined) as T;
  };
}

async function readMeta(ddb: Pick<DynamoDBClient, 'send'>, table: string, tenantId: string): Promise<{ name?: string; tenantTag?: string } | undefined> {
  const res = await ddb.send(new GetItemCommand({
    TableName: table,
    Key: { tenantId: { S: tenantId }, entityKey: { S: 'METADATA' } },
    ProjectionExpression: '#n, tenantTag',
    ExpressionAttributeNames: { '#n': 'name' },
  }));
  if (!res.Item) return undefined;
  return { name: res.Item.name?.S, tenantTag: res.Item.tenantTag?.S };
}

async function tierOf(ssm: Pick<SSMClient, 'send'>, name: string): Promise<Tier | undefined> {
  const res = await ssm.send(new DescribeParametersCommand({ ParameterFilters: [{ Key: 'Name', Option: 'Equals', Values: [name] }] }));
  const tier = res.Parameters?.[0]?.Tier;
  return tier === 'Advanced' || tier === 'Standard' ? tier : undefined;
}

async function schoolIds(http: Http): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await http<{ items: Array<{ schoolId: string }>; lastEvaluatedKey?: string; hasMore: boolean }>(
      'GET',
      `/schools?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    ids.push(...page.items.map((s) => s.schoolId));
    cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
  } while (cursor);
  return ids;
}

export interface Deps {
  ddb?: Pick<DynamoDBClient, 'send'>;
  ssm?: Pick<SSMClient, 'send'>;
  fetchFn?: typeof fetch;
}

export async function main(argv: string[], env: NodeJS.ProcessEnv, deps: Deps = {}): Promise<number> {
  const args = parseArgs(argv);
  const base = env.EDFORGE_API_BASE;
  const jwt = env.EDFORGE_JWT;
  if (!base || !jwt) throw new Error('Set EDFORGE_API_BASE and EDFORGE_JWT (a TenantAdmin id token) in the environment');
  const tenantId = decodeTenantId(jwt);
  const ddb = deps.ddb ?? new DynamoDBClient({ region: args.region });
  const ssm = deps.ssm ?? new SSMClient({ region: args.region });
  const http = httpClient(base, jwt, deps.fetchFn ?? fetch);

  assertTestTenant(await readMeta(ddb, args.identityTable, tenantId), args);

  const schools = await schoolIds(http);
  const schoolPlan: Array<{ schoolId: string; off: string[] }> = [];
  for (const schoolId of schools) {
    const config = await http<{ features?: Record<string, unknown> }>('GET', `/schools/${schoolId}/configuration`);
    const off = switchesOff(config.features, SCHOOL_SWITCHES);
    if (off.length) schoolPlan.push({ schoolId, off });
  }
  const settings = await http<{ features?: Record<string, unknown> }>('GET', `/tenants/${tenantId}/settings`);
  const tenantOff = switchesOff(settings.features, TENANT_SWITCHES);

  const paramPlan: Array<{ name: string; service: string; value: string; removed: number }> = [];
  const tooLarge: string[] = [];
  const offToday: string[] = [];
  for (const service of args.services) {
    const name = `${args.flagPrefix}/${service}`;
    const got = await ssm.send(new GetParameterCommand({ Name: name })).catch((err: { name?: string }) => {
      if (err?.name === 'ParameterNotFound') throw new Refusal(`Refusing: the ${service} runtime-flag parameter does not exist (this script never creates one)`);
      throw err;
    });
    const raw = got.Parameter?.Value ?? '{}';
    const tier = await tierOf(ssm, name);
    if (service !== 'finance') {
      const off = offForTenant(raw, service, tenantId);
      if (off.length) offToday.push(`${service} switches off for this tenant today (${off.length}): ${off.join(', ')}`);
    }
    try {
      const { value, removed } = planValue(name, service, raw, tenantId, args.replaceTenantKeys, limitOf(tier));
      if (value) paramPlan.push({ name, service, value, removed });
    } catch (err: unknown) {
      if (!(err instanceof Refusal)) throw err;
      tooLarge.push(err.message);
    }
  }
  // Every parameter is planned first, so one run reports all that do not fit.
  for (const line of offToday) console.log(line);
  if (tooLarge.length) throw new Refusal(tooLarge.join('\n'));

  console.log(`schools: ${schools.length}, with a switch off: ${schoolPlan.length}, switches to turn on: ${schoolPlan.reduce((n, s) => n + s.off.length, 0)}`);
  console.log(`tenant switches to turn on: ${tenantOff.length}`);
  console.log(`runtime-flag parameters to list the tenant in: ${paramPlan.length} of ${args.services.length}`);
  for (const p of paramPlan.filter((x) => x.removed)) console.log(`${p.name}: ${p.removed} of this tenant's keys replaced by the all-on list`);
  if (!args.execute) {
    console.log('Dry run: nothing written. Add --execute --confirm-name "<tenant name>" to apply.');
    return 0;
  }

  assertTestTenant(await readMeta(ddb, args.identityTable, tenantId), args);
  const allOn = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, true]));
  for (const s of schoolPlan) await http('PATCH', `/schools/${s.schoolId}/configuration`, { features: allOn(s.off) });
  if (tenantOff.length) await http('PATCH', `/tenants/${tenantId}/settings`, { features: allOn(tenantOff) });
  for (const p of paramPlan) {
    // Read again just before the write so a flip made since the plan is kept.
    const fresh = await ssm.send(new GetParameterCommand({ Name: p.name }));
    const tier = await tierOf(ssm, p.name);
    const { value } = planValue(p.name, p.service, fresh.Parameter?.Value ?? '{}', tenantId, args.replaceTenantKeys, limitOf(tier));
    // The tier it already has, so an account default can never move it.
    if (value) await ssm.send(new PutParameterCommand({ Name: p.name, Value: value, Overwrite: true, ...(tier ? { Tier: tier } : {}) }));
  }
  console.log('Applied. Runtime switches take effect within the services\' flag cache window (about a minute).');
  return 0;
}

/** The exit code: 0 done, 2 refused (nothing written), 1 any other failure. */
export async function run(argv: string[], env: NodeJS.ProcessEnv, deps: Deps = {}): Promise<number> {
  try {
    return await main(argv, env, deps);
  } catch (err: unknown) {
    console.error(err instanceof Error ? err.message : 'failed');
    return err instanceof Refusal ? 2 : 1;
  }
}

if (require.main === module) {
  run(process.argv.slice(2), process.env).then((code) => process.exit(code));
}
