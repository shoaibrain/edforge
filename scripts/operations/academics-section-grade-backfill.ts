/// <reference types="node" />
/**
 * Academics section grade backfill (#1758): give each classroom its grade.
 *
 * Classrooms created before #1758 have no `gradeLevel`. For each live section
 * without one, this picks the most common `currentGradeLevel` among its
 * current students that is one of the course's grades; with no such student,
 * the course's grade when the course has exactly one. A tie, or a course whose
 * grades the students don't match, is reported and left unset for the school
 * to choose in the class form.
 *
 * Usage (DRY RUN by default — makes no writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/academics-section-grade-backfill.ts \
 *     --table edforge-academics-basic --region <region> --tenant <tenantId> [--apply] [--list]
 *
 * `--apply` sets `gradeLevel` on each planned section, conditional on it still
 * being unset, so a grade the school chose meanwhile is never overwritten.
 * `--list` prints each planned section as CSV (sectionKey,gradeLevel,source):
 * keep it as the undo record. Running it against any environment needs the
 * owner's approval; keep the CSV in a private path such as
 * ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}.
 * Exit codes: 0 nothing to do or all done; 2 dry run with planned changes, or
 * apply with skips; 1 error.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

export interface SectionRow {
  entityKey: string;
  schoolId: string;
  sectionId: string;
  courseId?: string;
  gradeLevel?: string;
  isActive?: boolean;
  status?: string;
}

export interface CourseRow {
  schoolId: string;
  courseId: string;
  gradeLevels?: string[];
}

export interface EnrollmentRow {
  schoolId: string;
  sectionId: string;
  currentGradeLevel?: string;
  isActive?: boolean;
  endDate?: string;
}

export type Source = 'students' | 'single-grade-course';
export type SkipReason = 'already-set' | 'no-course' | 'tie' | 'no-match';

export interface Plan {
  set: Array<{ entityKey: string; gradeLevel: string; source: Source }>;
  skipped: Array<{ entityKey: string; reason: SkipReason }>;
}

/** Which grade each section gets. Pure. */
export function planGrades(sections: SectionRow[], courses: CourseRow[], enrollments: EnrollmentRow[], today: string): Plan {
  const courseOf = new Map(courses.map((c) => [`${c.schoolId}#${c.courseId}`, c]));
  const studentsOf = new Map<string, EnrollmentRow[]>();
  for (const e of enrollments) {
    if (e.isActive === false || (e.endDate && e.endDate < today)) continue;
    const key = `${e.schoolId}#${e.sectionId}`;
    studentsOf.set(key, [...(studentsOf.get(key) ?? []), e]);
  }
  const plan: Plan = { set: [], skipped: [] };
  for (const s of sections) {
    if (s.isActive === false) continue;
    if (s.gradeLevel) { plan.skipped.push({ entityKey: s.entityKey, reason: 'already-set' }); continue; }
    const grades = s.courseId ? courseOf.get(`${s.schoolId}#${s.courseId}`)?.gradeLevels ?? [] : [];
    if (grades.length === 0) { plan.skipped.push({ entityKey: s.entityKey, reason: 'no-course' }); continue; }
    const counts = new Map<string, number>();
    for (const e of studentsOf.get(`${s.schoolId}#${s.sectionId}`) ?? []) {
      const g = grades.find((x) => x.toLowerCase() === e.currentGradeLevel?.trim().toLowerCase());
      if (g) counts.set(g, (counts.get(g) ?? 0) + 1);
    }
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    if (ranked.length && (ranked.length === 1 || ranked[0][1] > ranked[1][1])) {
      plan.set.push({ entityKey: s.entityKey, gradeLevel: ranked[0][0], source: 'students' });
    } else if (ranked.length) {
      plan.skipped.push({ entityKey: s.entityKey, reason: 'tie' });
    } else if (grades.length === 1) {
      plan.set.push({ entityKey: s.entityKey, gradeLevel: grades[0], source: 'single-grade-course' });
    } else {
      plan.skipped.push({ entityKey: s.entityKey, reason: 'no-match' });
    }
  }
  return plan;
}

export function summarize(plan: Plan): Record<string, number> {
  const counts: Record<string, number> = { toSet: plan.set.length, fromStudents: 0, fromSingleGradeCourse: 0, 'already-set': 0, 'no-course': 0, tie: 0, 'no-match': 0 };
  for (const s of plan.set) counts[s.source === 'students' ? 'fromStudents' : 'fromSingleGradeCourse']++;
  for (const s of plan.skipped) counts[s.reason]++;
  return counts;
}

export function updateFor(table: string, tenant: string, fix: Plan['set'][number]): UpdateCommand {
  return new UpdateCommand({
    TableName: table,
    Key: { tenantId: tenant, entityKey: fix.entityKey },
    UpdateExpression: 'SET gradeLevel = :g',
    ConditionExpression: 'attribute_exists(entityKey) AND attribute_not_exists(gradeLevel)',
    ExpressionAttributeValues: { ':g': fix.gradeLevel },
  });
}

export interface Args { table: string; region: string; tenant: string; apply: boolean; list: boolean }

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const table = get('--table');
  const region = get('--region');
  const tenant = get('--tenant');
  if (!table) throw new Error('Missing required arg: --table');
  if (!region) throw new Error('Missing required arg: --region');
  if (!tenant) throw new Error('Missing required arg: --tenant (one tenant per run)');
  return { table, region, tenant, apply: argv.includes('--apply'), list: argv.includes('--list') };
}

async function loadAll<T>(doc: DynamoDBDocumentClient, args: Args, prefix: string, entityType: string): Promise<T[]> {
  const out: T[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: args.table,
      KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :p)',
      FilterExpression: 'entityType = :t',
      ExpressionAttributeValues: { ':tenant': args.tenant, ':p': prefix, ':t': entityType },
      ExclusiveStartKey: startKey,
    }));
    out.push(...((page.Items ?? []) as T[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const [sections, courses, enrollments] = await Promise.all([
    loadAll<SectionRow>(doc, args, 'SECTION#', 'SECTION'),
    loadAll<CourseRow>(doc, args, 'COURSE#', 'COURSE'),
    loadAll<EnrollmentRow>(doc, args, 'SEC_ENROLL#', 'SEC_ENROLL'),
  ]);
  const plan = planGrades(sections, courses, enrollments, new Date().toISOString().slice(0, 10));
  console.log(JSON.stringify({ mode: args.apply ? 'apply' : 'dry-run', ...summarize(plan) }));
  if (args.list) {
    console.log('sectionKey,gradeLevel,source');
    for (const f of plan.set) console.log(`${f.entityKey},${f.gradeLevel},${f.source}`);
  }
  if (!args.apply) process.exit(plan.set.length === 0 ? 0 : 2);
  let skipped = 0;
  for (const fix of plan.set) {
    try {
      await doc.send(updateFor(args.table, args.tenant, fix));
    } catch (e: unknown) {
      if ((e as { name?: string }).name === 'ConditionalCheckFailedException') skipped++;
      else throw e;
    }
  }
  console.log(JSON.stringify({ applied: plan.set.length - skipped, skippedChanged: skipped }));
  process.exit(skipped === 0 ? 0 : 2);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
