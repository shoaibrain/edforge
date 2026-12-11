/// <reference types="node" />
/**
 * #1638 B1 one-off repair: give every class block of a school's existing bell
 * sets the `classPeriodId` of the class period it times, resolved the way the
 * identity service now resolves it on save (explicit id, then name, then start
 * and end; never `periodNumber`). Until a set is repaired or re-saved, readers
 * fall back to that same rule at read time, so the repair pins the mapping
 * rather than changing it.
 *
 * Dry run by default: prints, per bell set, how many class blocks gain an id,
 * change id, or find no class period. `--apply` PATCHes the sets that change.
 * Goes through the API only, as a TenantAdmin, on a tenant named by
 * CONFIRM_TENANT (never the pilot). `--apply` also requires the tenant to
 * carry an internal-dev tag: an untagged tenant may be dry-run, never written.
 *
 *   API_BASE_URL=… TENANT_ADMIN_TOKEN=… CONFIRM_TENANT="<tenant name>" \
 *   npx ts-node --compiler-options '{"module":"commonjs"}' scripts/operations/bell-class-period-repair.ts \
 *     --school <schoolId> [--school <schoolId> …] [--apply]
 */
import { withResolvedClassPeriods } from '../../server/application/microservices/identity/src/schools/bell-resolution';
import { Api, TEST_TAGS, assertTestTenant, itemsOf, ok, statusText, tenantOfToken, type FetchLike } from '../smoke-tests/lib/qa-harness';

/** `--apply` writes: the tenant must be tagged as a test tenant, not merely untagged. */
export function assertTaggedForApply(tenant: { tenantTag?: string } | undefined): void {
  if (!tenant?.tenantTag || !TEST_TAGS.has(tenant.tenantTag)) {
    throw new Error('Refusing --apply: the tenant must be tagged internal-dev (an untagged tenant may only be dry-run)');
  }
}

export interface Block {
  classPeriodName: string;
  classPeriodId?: string;
  periodType?: string;
  startTime: string;
  endTime: string;
  [k: string]: unknown;
}
export interface BellSet {
  bellScheduleId: string;
  bellScheduleName: string;
  classPeriods: Block[];
}
export interface ClassPeriod {
  periodId: string;
  classPeriodName: string;
  startTime: string;
  endTime: string;
  sortOrder: number;
}

export interface SetPlan {
  bellScheduleId: string;
  gained: number;
  changed: number;
  dropped: number;
  unmatched: number;
  blocks: Block[];
}

const BREAKS = new Set(['lunch', 'recess', 'passing']);

/** What the repair would store for each set; a set with no change has all counts 0. */
export function planRepair(sets: BellSet[], classPeriods: ClassPeriod[]): SetPlan[] {
  return sets.map((s) => {
    const blocks = withResolvedClassPeriods(s.classPeriods as never, classPeriods as never) as unknown as Block[];
    let gained = 0;
    let changed = 0;
    let dropped = 0;
    let unmatched = 0;
    s.classPeriods.forEach((was, i) => {
      const now = blocks[i].classPeriodId;
      if (!was.classPeriodId && now) gained++;
      else if (was.classPeriodId && now && was.classPeriodId !== now) changed++;
      else if (was.classPeriodId && !now) dropped++;
      if (!now && !BREAKS.has(was.periodType ?? 'instructional')) unmatched++;
    });
    return { bellScheduleId: s.bellScheduleId, gained, changed, dropped, unmatched, blocks };
  });
}

export const needsWrite = (p: SetPlan): boolean => p.gained + p.changed + p.dropped > 0;

function schoolsOf(argv: string[]): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => {
    if (a === '--school' && argv[i + 1]) out.push(argv[i + 1]);
  });
  return out;
}

async function main(): Promise<void> {
  const env = process.env;
  const argv = process.argv.slice(2);
  const schools = schoolsOf(argv);
  const apply = argv.includes('--apply');
  if (!env.API_BASE_URL || !env.TENANT_ADMIN_TOKEN || !env.CONFIRM_TENANT || schools.length === 0) {
    console.error('usage: API_BASE_URL=… TENANT_ADMIN_TOKEN=… CONFIRM_TENANT=<tenant name> bell-class-period-repair.ts --school <id> [--school <id> …] [--apply]');
    process.exit(2);
  }
  const api = new Api(globalThis.fetch as unknown as FetchLike, env.API_BASE_URL, env.TENANT_ADMIN_TOKEN);
  const tenant = await api.get<{ name?: string; tenantTag?: string }>(`/tenants/${tenantOfToken(env.TENANT_ADMIN_TOKEN)}`);
  assertTestTenant(ok(tenant) ? tenant.body : undefined, env.CONFIRM_TENANT);
  if (apply) assertTaggedForApply(ok(tenant) ? tenant.body : undefined);
  console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${schools.length} school(s)`);

  let failed = false;
  for (const [n, school] of schools.entries()) {
    const sets = await api.get(`/schools/${school}/bell-schedules`);
    const periods = await api.get(`/schools/${school}/class-periods`);
    if (!ok(sets) || !ok(periods)) {
      console.log(`school ${n + 1}: read failed (bell sets ${statusText(sets)}, class periods ${statusText(periods)})`);
      failed = true;
      continue;
    }
    const plans = planRepair(itemsOf<BellSet>(sets.body), itemsOf<ClassPeriod>(periods.body));
    console.log(`school ${n + 1}: ${plans.length} bell set(s), ${plans.filter(needsWrite).length} to write`);
    for (const [i, p] of plans.entries()) {
      const line = `  set ${i + 1}: +${p.gained} ids, ${p.changed} changed, ${p.dropped} dropped, ${p.unmatched} class block(s) with no class period`;
      if (!apply || !needsWrite(p)) {
        console.log(line);
        continue;
      }
      const res = await api.patch(`/schools/${school}/bell-schedules/${p.bellScheduleId}`, { classPeriods: p.blocks });
      console.log(`${line} → PATCH ${statusText(res)}`);
      if (!ok(res)) failed = true;
    }
  }
  process.exit(failed ? 1 : 0);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`fatal: ${(err as Error).message}`);
    process.exit(1);
  });
}
