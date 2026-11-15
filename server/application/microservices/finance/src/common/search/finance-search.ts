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

/** A searchable name: what the school roster (or, without it, a billing account) calls the student. */
export interface SearchableStudent {
  fullName?: string;
  firstLastName?: string;
  studentNumber?: string;
}

/**
 * The ids of the students whose name (any part, full or first-plus-last) or
 * student number contains `term`, in name order, so the walk is the same
 * from page to page.
 */
export function matchStudents(students: Map<string, SearchableStudent>, term: string): string[] {
  return [...students]
    .filter(([, s]) => matchesSearch(term, s.fullName, s.firstLastName, s.studentNumber))
    .map(([id, s]) => ({ id, key: normalizeSearch(s.fullName) }))
    .sort((a, b) => a.key.localeCompare(b.key) || a.id.localeCompare(b.id))
    .map((s) => s.id);
}

/**
 * The searchable students of a school: the academics roster, or, when it is
 * unavailable (fail-soft empty), the names on the school's billing accounts.
 */
export async function searchableStudents(
  directory: () => Promise<Map<string, StudentDirectoryEntry>>,
  db: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  tenantId: string,
  schoolId: string,
): Promise<Map<string, SearchableStudent>> {
  const roster = await directory();
  if (roster.size > 0) return roster;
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
  return names;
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
 * Cursor of a walk over matched students: `i` is the next student's index in
 * the matched list, `o` how many of that student's rows were already returned,
 * `c` an inner cursor for that position (a per-student cursor map).
 */
export interface WalkCursor {
  i: number;
  o?: number;
  c?: string;
}

export function encodeWalk(cursor: WalkCursor): string {
  return encodeKey({ w: 1, i: cursor.i, ...(cursor.o ? { o: cursor.o } : {}), ...(cursor.c ? { c: cursor.c } : {}) })!;
}

/** True for a cursor this module wrote; a key cursor (an index position) is not one. */
export function isWalkCursor(cursor: string | undefined): boolean {
  if (!cursor) return false;
  return decodeKey(cursor)?.w === 1;
}

export function decodeWalk(cursor: string | undefined): WalkCursor {
  if (!cursor) return { i: 0 };
  const key = decodeKey(cursor) ?? {};
  const allowed = new Set(['w', 'i', 'o', 'c']);
  const nonNegInt = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
  const valid =
    key.w === 1 && nonNegInt(key.i) &&
    (key.o === undefined || nonNegInt(key.o)) &&
    (key.c === undefined || typeof key.c === 'string') &&
    Object.keys(key).every((k) => allowed.has(k));
  if (!valid) throw new BadRequestException('Invalid cursor');
  return { i: key.i as number, o: key.o as number | undefined, c: key.c as string | undefined };
}
