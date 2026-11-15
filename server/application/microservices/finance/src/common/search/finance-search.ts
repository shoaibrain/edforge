import { BadRequestException } from '@nestjs/common';
import { decodeKey, encodeKey, matchesSearch, normalizeSearch } from '@app/common-utils';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBClientService } from '../services/dynamodb-client.service';
import type { StudentDirectoryEntry } from '../services/identity-client.service';
import { GSIKeyBuilder } from '../entities/base.entity';

/**
 * Students a finance search reads per request. A broad term ("sh") matches
 * hundreds; each student costs one to three key reads, so a page walks at most
 * this many and hands back a cursor (`partial` when it has fewer than `limit`).
 */
export const SEARCH_STUDENTS_PER_REQUEST = 20;

/** A searchable name: what the school roster or a billing account calls the student. */
export interface SearchableStudent {
  fullName?: string;
  firstLastName?: string;
  studentNumber?: string;
}

/** A matched student and its place in the walk: ordered by (`key`, `id`). */
export interface MatchedStudent {
  id: string;
  key: string;
}

/**
 * The students whose name (any part, full or first-plus-last) or student
 * number contains `term`, in (normalized name, id) order. A cursor names a
 * position in that order, not an index, so a roster that changes between
 * pages neither skips nor repeats a student.
 */
export function matchStudents(students: Map<string, SearchableStudent>, term: string): MatchedStudent[] {
  return [...students]
    .filter(([, s]) => matchesSearch(term, s.fullName, s.firstLastName, s.studentNumber))
    .map(([id, s]) => ({ id, key: normalizeSearch(s.fullName) }))
    .sort(compareWalkKeys);
}

export function compareWalkKeys(a: { key: string; id: string }, b: { key: string; id: string }): number {
  if (a.key !== b.key) return a.key < b.key ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** How long a school's billing-account names are reused across searches. */
const ACCOUNT_NAMES_TTL_MS = 60_000;
const ACCOUNT_NAMES_MAX_SCHOOLS = 200;
const accountNamesCache = new Map<string, { names: Map<string, SearchableStudent>; at: number }>();

/**
 * The searchable students of a school: the academics roster, plus the name on
 * every billing account of the school whose student the roster no longer
 * lists (transferred out, withdrawn), so their finance records stay findable.
 */
export async function searchableStudents(
  directory: () => Promise<Map<string, StudentDirectoryEntry>>,
  db: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  tenantId: string,
  schoolId: string,
): Promise<Map<string, SearchableStudent>> {
  const [roster, accounts] = await Promise.all([directory(), accountNames(db, client, tenantId, schoolId)]);
  const all = new Map<string, SearchableStudent>(roster);
  for (const [id, s] of accounts) if (!all.has(id)) all.set(id, s);
  return all;
}

async function accountNames(
  db: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  tenantId: string,
  schoolId: string,
): Promise<Map<string, SearchableStudent>> {
  const cacheKey = `${tenantId}:${schoolId}`;
  const cached = accountNamesCache.get(cacheKey);
  if (cached && Date.now() - cached.at < ACCOUNT_NAMES_TTL_MS) return cached.names;
  const names = new Map<string, SearchableStudent>();
  let startKey: Record<string, unknown> | undefined;
  for (let page = 0; page < 50; page++) {
    const r = await db.queryGSI<{ studentId?: string; studentName?: string }>(
      client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), 'BILLING_ACCOUNT', 'begins_with',
      undefined, undefined, undefined, 1000, true, startKey, undefined, 'studentId, studentName',
    );
    for (const a of r.items) if (a.studentId) names.set(a.studentId, { fullName: a.studentName });
    if (!r.lastEvaluatedKey) break;
    startKey = decodeKey(r.lastEvaluatedKey);
  }
  if (accountNamesCache.size >= ACCOUNT_NAMES_MAX_SCHOOLS) accountNamesCache.delete(accountNamesCache.keys().next().value!);
  accountNamesCache.set(cacheKey, { names, at: Date.now() });
  return names;
}

/** Test seam: forget the cached billing-account names. */
export function clearAccountNamesCache(): void {
  accountNamesCache.clear();
}

/** A document-number search: a receipt (`RCP-…`) or invoice (`INV-…`) number prefix. */
export function numberSearch(raw: string | undefined): { kind: 'receipt' | 'invoice'; prefix: string } | undefined {
  const prefix = (raw ?? '').trim().toUpperCase();
  if (prefix.length < 3) return undefined;
  if (prefix.startsWith('RCP')) return { kind: 'receipt', prefix };
  if (prefix.startsWith('INV')) return { kind: 'invoice', prefix };
  return undefined;
}

/**
 * Cursor of a walk over ordered subjects (matched students, or invoices):
 * the subject to resume at, by its (`k`, `id`) order key. `o` is how many of
 * its rows were already returned; `x` means it is done and the walk resumes
 * after it.
 */
export interface WalkCursor {
  k: string;
  id: string;
  o?: number;
  x?: boolean;
}

export function encodeWalk(cursor: WalkCursor): string {
  return encodeKey({
    w: 1, k: cursor.k, id: cursor.id, ...(cursor.o ? { o: cursor.o } : {}), ...(cursor.x ? { x: 1 } : {}),
  })!;
}

export function decodeWalk(cursor: string | undefined): WalkCursor | undefined {
  if (!cursor) return undefined;
  const key = decodeKey(cursor) ?? {};
  const allowed = new Set(['w', 'k', 'id', 'o', 'x']);
  const valid =
    key.w === 1 && typeof key.k === 'string' && typeof key.id === 'string' && key.id.length > 0 &&
    (key.o === undefined || (typeof key.o === 'number' && Number.isInteger(key.o) && key.o > 0)) &&
    (key.x === undefined || key.x === 1) &&
    !(key.o !== undefined && key.x !== undefined) &&
    Object.keys(key).every((k) => allowed.has(k));
  if (!valid) throw new BadRequestException('Invalid cursor');
  return { k: key.k as string, id: key.id as string, o: key.o as number | undefined, x: key.x === 1 };
}

/** The first subject the walk reads from `cursor` on, and how many of its rows to skip. */
export function resumeAt(subjects: readonly MatchedStudent[], cursor: WalkCursor | undefined): { index: number; offset: number } {
  if (!cursor) return { index: 0, offset: 0 };
  const at = { key: cursor.k, id: cursor.id };
  const index = subjects.findIndex((s) => {
    const c = compareWalkKeys(s, at);
    return cursor.x ? c > 0 : c >= 0;
  });
  if (index === -1) return { index: subjects.length, offset: 0 };
  return { index, offset: !cursor.x && subjects[index].id === cursor.id ? cursor.o ?? 0 : 0 };
}

export interface WalkSubject<R> extends MatchedStudent {
  /** The subject's rows, in a stable order. */
  rows: () => Promise<R[]>;
}

/**
 * Up to `limit` rows from `subjects` in order, the first skipping `offset`
 * rows. `moreAfter` says whether subjects past the given ones exist. The
 * cursor names the subject to resume at; hasMore always carries one.
 */
export async function walkSubjects<R>(
  subjects: readonly WalkSubject<R>[],
  offset: number,
  limit: number,
  moreAfter: boolean,
): Promise<{ items: R[]; lastEvaluatedKey?: string; hasMore: boolean; partial?: boolean }> {
  const items: R[] = [];
  let skip = offset;
  for (const subject of subjects) {
    const rows = await subject.rows();
    const take = rows.slice(skip, skip + (limit - items.length));
    items.push(...take);
    if (skip + take.length < rows.length) {
      return { items, lastEvaluatedKey: encodeWalk({ k: subject.key, id: subject.id, o: skip + take.length }), hasMore: true };
    }
    skip = 0;
    if (items.length >= limit && subject !== subjects[subjects.length - 1]) {
      return { items, lastEvaluatedKey: encodeWalk({ k: subject.key, id: subject.id, x: true }), hasMore: true };
    }
  }
  const last = subjects[subjects.length - 1];
  if (!moreAfter || !last) return { items, hasMore: false };
  return {
    items,
    lastEvaluatedKey: encodeWalk({ k: last.key, id: last.id, x: true }),
    hasMore: true,
    ...(items.length < limit ? { partial: true } : {}),
  };
}
