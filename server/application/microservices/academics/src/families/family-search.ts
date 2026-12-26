import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, encodeKey, normalizeSearch, queryEveryPage } from '@app/common-utils';
import type {
  FamilyChildDto, FamilyListItemDto, FamilyResponseDto, FamilySearchItemDto, FamilySearchMatch, FamilySearchPageDto, FamilySearchQueryDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { FamilyEntity, FamilyMemberEntity } from '../common/entities/family.entity';
import type { Student } from '../common/entities/student.entity';
import { familyEntityToDto } from '../common/mappers/family.mapper';
import { GuardianDirectoryService, gatherGuardians, keepsNoContactDetails, phoneMatches, seesFullContact, toDirectoryItem } from '../students/guardian-directory';
import { normalisePhone } from '../students/contacts/contact-match';
import { listFingerprint } from '../students/student-list-order';
import { loadContactBlock } from '../messaging/contact-block';

const DEFAULT_LIMIT = 20;

/** Every word of the search appears in the text. */
function hasWords(text: string, words: string[]): boolean {
  const haystack = normalizeSearch(text);
  return words.every((w) => haystack.includes(w));
}

/**
 * ACAD-6.B03 (#1261.3) — what a student, through themselves or their
 * guardians, matches. A search of at least seven digits is a phone, compared
 * with the stored phones by the 5.B02 rule (ADR-09); it is not read as a name.
 */
export function studentMatches(s: Student, q: string): FamilySearchMatch[] {
  const out: FamilySearchMatch[] = [];
  const guardians = s.guardians ?? [];
  if (s.studentNumber && normalizeSearch(s.studentNumber).startsWith(normalizeSearch(q))) out.push('student_number');
  if (normalisePhone(q) && !/\p{L}/u.test(q)) {
    if (guardians.some((g) => phoneMatches(g.phone, q) || phoneMatches(g.alternatePhone, q))) out.push('guardian_phone');
    return out;
  }
  const words = normalizeSearch(q).split(' ').filter(Boolean);
  if (hasWords(`${s.firstName} ${s.lastName}`, words)) out.push('child_name');
  if (guardians.some((g) => hasWords(`${g.firstName} ${g.lastName}`, words))) out.push('guardian_name');
  return out;
}

/**
 * ACAD-6.B03 (#1261.3) — `GET /academics/schools/:schoolId/families/search`:
 * households found by guardian phone, guardian name, child name, student
 * number or family name. A matched child brings their whole family group
 * (every child, with grade and status, and the guardians gathered across
 * them, as the CORE-11.B05 directory gathers and masks them); a matched child
 * in no family is a household of one. Reads every page of the school's
 * roster, families and the tenant's family member rows.
 */
@Injectable()
export class FamilySearchService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly directory: GuardianDirectoryService,
  ) {}

  async search(schoolId: string, query: FamilySearchQueryDto, context: RequestContext): Promise<FamilySearchPageDto> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type === 'student') {
      throw new ForbiddenException({ code: 'FAMILY_SEARCH_STAFF_ONLY', message: 'Family search is for school staff', meta: { schoolId } });
    }
    const q = query.q.trim();
    const fingerprint = listFingerprint(schoolId, { read: 'family-search', q: normalizeSearch(q) });
    const offset = query.cursor ? Number(decodeKey(query.cursor, { expected: { q: fingerprint }, keys: ['o', 'q'] })!.o) : 0;
    if (!Number.isInteger(offset) || offset < 0) throw new BadRequestException('Invalid cursor');

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [roster, families, members] = await Promise.all([
      this.directory.roster(client, context.tenantId, schoolId),
      this.families(client, context.tenantId, schoolId),
      this.members(client, context.tenantId),
    ]);
    const students = inScope(roster, scope);
    const byStudent = new Map(students.map((s) => [s.studentId, s]));
    const familyById = new Map(families.map((f) => [f.familyId, f]));
    const childrenOf = new Map<string, Student[]>();
    const familyOf = new Map<string, string>();
    for (const m of members) {
      const s = byStudent.get(m.studentId);
      if (!s || !familyById.has(m.familyId) || familyOf.has(m.studentId)) continue;
      familyOf.set(m.studentId, m.familyId);
      childrenOf.set(m.familyId, [...(childrenOf.get(m.familyId) ?? []), s]);
    }

    const households = new Map<string, { family: FamilyEntity | null; children: Student[]; matchedOn: Set<FamilySearchMatch> }>();
    const hit = (key: string, family: FamilyEntity | null, children: Student[], why: FamilySearchMatch[]) => {
      const h = households.get(key) ?? { family, children, matchedOn: new Set<FamilySearchMatch>() };
      why.forEach((w) => h.matchedOn.add(w));
      households.set(key, h);
    };
    for (const s of students) {
      const why = studentMatches(s, q);
      if (!why.length) continue;
      const familyId = familyOf.get(s.studentId);
      if (familyId) hit(familyId, familyById.get(familyId)!, childrenOf.get(familyId)!, why);
      else hit(`student:${s.studentId}`, null, [s], why);
    }
    const words = normalizeSearch(q).split(' ').filter(Boolean);
    for (const f of families) {
      if (childrenOf.has(f.familyId) && hasWords(f.name, words)) hit(f.familyId, f, childrenOf.get(f.familyId)!, ['family_name']);
    }

    const fullContact = seesFullContact(scope.role, context.role);
    const keeps = keepsNoContactDetails(scope.role, context.role);
    const sorted = [...households.values()].sort((a, b) => label(a).localeCompare(label(b)));
    const limit = query.limit ?? DEFAULT_LIMIT;
    const block = await loadContactBlock(this.dynamoDBClient, context.tenantId);
    const page = sorted.slice(offset, offset + limit).map((h): FamilySearchItemDto => ({
      family: h.family ? familyEntityToDto(h.family) : null,
      children: toChildren(h.children),
      guardians: gatherGuardians(context.tenantId, h.children, block.person).map((g) => toDirectoryItem(g, fullContact, keeps)),
      matchedOn: [...h.matchedOn].sort(),
    }));
    const next = offset + page.length;
    const hasMore = next < sorted.length;
    return { items: page, hasMore, total: sorted.length, ...(hasMore && { lastEvaluatedKey: encodeKey({ o: next, q: fingerprint }) }) };
  }

  /**
   * W1C-2.7 (#1556) — the families list with `?include=members`: each family
   * on the page with its children and guardians, built as a search household
   * is, so the list needs no members read per family.
   */
  async withMembers(schoolId: string, families: FamilyResponseDto[], context: RequestContext): Promise<FamilyListItemDto[]> {
    if (families.length === 0) return [];
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [roster, members] = await Promise.all([
      this.directory.roster(client, context.tenantId, schoolId),
      this.members(client, context.tenantId),
    ]);
    const byStudent = new Map(inScope(roster, scope).map((s) => [s.studentId, s]));
    const childrenOf = new Map<string, Map<string, Student>>(families.map((f) => [f.id, new Map()]));
    for (const m of members) {
      const s = byStudent.get(m.studentId);
      if (s) childrenOf.get(m.familyId)?.set(s.studentId, s);
    }
    const fullContact = seesFullContact(scope.role, context.role);
    const keeps = keepsNoContactDetails(scope.role, context.role);
    const block = await loadContactBlock(this.dynamoDBClient, context.tenantId);
    return families.map((f) => {
      const children = [...childrenOf.get(f.id)!.values()];
      return {
        ...f,
        children: toChildren(children),
        guardians: gatherGuardians(context.tenantId, children, block.person).map((g) => toDirectoryItem(g, fullContact, keeps)),
      };
    });
  }

  /**
   * NET-2 (#752) — `includeMembers=true`: each family's member student ids from
   * the family-member rows alone, without the roster read `include=members` makes.
   */
  async withMemberIds(schoolId: string, families: FamilyListItemDto[], context: RequestContext): Promise<FamilyListItemDto[]> {
    if (families.length === 0) return [];
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [scope, members] = await Promise.all([
      this.dataScope.resolveScope(context.userId, schoolId, context),
      this.members(client, context.tenantId),
    ]);
    const idsOf = new Map<string, Set<string>>(families.map((f) => [f.id, new Set()]));
    for (const m of members) {
      if (scope.type !== 'school' && !scope.studentIds?.includes(m.studentId)) continue;
      idsOf.get(m.familyId)?.add(m.studentId);
    }
    return families.map((f) => ({ ...f, memberStudentIds: [...idsOf.get(f.id)!].sort() }));
  }

  private families(client: DynamoDBDocumentClient, tenantId: string, schoolId: string): Promise<FamilyEntity[]> {
    return queryEveryPage<FamilyEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<FamilyEntity>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), 'FAMILY#', 'begins_with', 'isActive = :isActive', { ':isActive': true },
        undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
  }

  private members(client: DynamoDBDocumentClient, tenantId: string): Promise<FamilyMemberEntity[]> {
    return queryEveryPage<FamilyMemberEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.query<FamilyMemberEntity>(client, tenantId, 'FAMILY_MEMBER#', undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, 1000);
  }
}

function inScope(roster: Student[], scope: { type: string; studentIds?: string[] }): Student[] {
  return roster.filter((s) => !s.mergedIntoStudentId && (scope.type === 'school' || scope.studentIds?.includes(s.studentId)));
}

function toChildren(students: Student[]): FamilyChildDto[] {
  return [...students].sort((a, b) => a.firstName.localeCompare(b.firstName)).map((s) => ({
    studentId: s.studentId,
    firstName: s.firstName,
    lastName: s.lastName,
    ...(s.studentNumber && { studentNumber: s.studentNumber }),
    ...(s.currentGradeLevel && { gradeLevel: s.currentGradeLevel }),
    status: s.status,
  }));
}

function label(h: { family: FamilyEntity | null; children: Student[] }): string {
  return (h.family?.name ?? `${h.children[0].lastName} ${h.children[0].firstName}`).toLowerCase();
}
