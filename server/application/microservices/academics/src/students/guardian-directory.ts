import { createHash } from 'crypto';
import { ForbiddenException, Injectable, Optional } from '@nestjs/common';
import { decodeOffset, encodeKey } from '@app/common-utils';
import { maskEmail } from '@app/logger';
import type {
  GuardianDirectoryItemDto,
  GuardianDirectoryPageDto,
  GuardianDirectoryQueryDto,
  GuardianLinkStatus,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Guardian, Student } from '../common/entities/student.entity';
import { loadContactBlock, type ContactBlock } from '../messaging/contact-block';
import { guardianLinkFields } from '../common/mappers/student.mapper';
import { normaliseEmail, normalisePhone } from './contacts/contact-match';
import { guardianToCall } from '../attendance/guardian-contact';
import { PeopleTagsService } from '../people-tags/people-tags.service';
import { PeopleGroupsService } from '../people-tags/people-groups.service';

const DEFAULT_LIMIT = 50;
/** Students no longer at the school; their guardians are not listed. */
const GONE = new Set(['withdrawn', 'graduated', 'transferred', 'inactive']);
/** Roles that see guardians' email and phone in full; everyone else gets them masked. */
const FULL_CONTACT_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Staff', 'Accountant', 'Counselor', 'Nurse']);
/** The roles that keep the student record, and so get a "no contact" person's contact details. */
export const NO_CONTACT_KEEPERS = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);
const LINK_RANK: Record<GuardianLinkStatus, number> = { linked: 0, invited: 1, failed: 2, missing: 3 };


/**
 * ACAD-5.B02 (ADR-09) — whether a typed phone matches a stored one, both
 * reduced to digits the same way. The typed number may carry a country code
 * the stored one lacks ("+977 980-1234567" finds "9801234567"); fewer than 7
 * typed digits never match, so a name search is not read as a phone.
 */
export function phoneMatches(stored: string | undefined, typed: string): boolean {
  const s = normalisePhone(stored);
  const t = normalisePhone(typed);
  return !!s && !!t && (s.includes(t) || t.endsWith(s));
}

/** Whether the reader sees guardians' contact details in full (office and leadership roles). */
export function seesFullContact(scopeRole: string | undefined, contextRole: string | undefined): boolean {
  return FULL_CONTACT_ROLES.has(scopeRole ?? '') || contextRole === 'TenantAdmin';
}

export function keepsNoContactDetails(scopeRole: string | undefined, contextRole: string | undefined): boolean {
  return NO_CONTACT_KEEPERS.has(scopeRole ?? '') || contextRole === 'TenantAdmin';
}

export function maskPhone(phone: string | undefined): string | undefined {
  const digits = phone?.replace(/\D/g, '');
  return digits ? `${'*'.repeat(Math.max(0, digits.length - 3))}${digits.slice(-3)}` : undefined;
}

/**
 * The same person across a school's students: by the Contact the row
 * projects (#1625), else by the shared contact the school linked (ACAD-6.B02), else by normalised email, else by normalised
 * phone, else the guardian row alone. Hashed, so the key carries
 * no contact detail.
 */
export function guardianKey(tenantId: string, g: Pick<Guardian, 'email' | 'phone' | 'guardianId' | 'contactUniqueId' | 'contactId'>, studentId: string): string {
  const basis = g.contactId ? `c:${g.contactId}` : g.contactUniqueId ? `c:${g.contactUniqueId}` : normaliseEmail(g.email) ? `e:${normaliseEmail(g.email)}` : normalisePhone(g.phone) ? `p:${normalisePhone(g.phone)}` : `g:${studentId}:${g.guardianId}`;
  return createHash('sha256').update(`${tenantId}|${basis}`).digest('hex').slice(0, 24);
}

function linkStatusOf(g: Guardian): GuardianLinkStatus {
  return guardianLinkFields(g).linkStatus ?? 'missing';
}

/** A guardian gathered across students, with contact details not yet masked. */
export interface GatheredGuardian extends Omit<GuardianDirectoryItemDto, 'email' | 'phone' | 'contactMasked'> {
  email?: string;
  phone?: string;
}

/** CORE-11.B05 (GP-08) — one entry per guardian, gathered across the given students, sorted by name. */
export function gatherGuardians(tenantId: string, students: Student[], marked?: (g: Guardian) => boolean): GatheredGuardian[] {
  const byKey = new Map<string, GatheredGuardian>();
  for (const s of students) {
    for (const g of s.guardians ?? []) {
      const key = guardianKey(tenantId, g, s.studentId);
      const status = linkStatusOf(g);
      const entry = byKey.get(key) ?? { key, firstName: g.firstName, lastName: g.lastName, linkStatus: status, students: [] };
      entry.email ??= g.email;
      entry.phone ??= g.phone;
      if (g.contactRestricted || marked?.(g)) entry.contactRestricted = true;
      if (LINK_RANK[status] < LINK_RANK[entry.linkStatus]) entry.linkStatus = status;
      entry.students.push({
        studentId: s.studentId, guardianId: g.guardianId, firstName: s.firstName, lastName: s.lastName,
        currentGradeLevel: s.currentGradeLevel, relationship: g.relationship, linkStatus: status,
      });
      byKey.set(key, entry);
    }
  }
  return [...byKey.values()].sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName) || a.key.localeCompare(b.key));
}

/**
 * Every search word appears in the guardian's name, email or phone, or a
 * linked student's name. A reader who sees contacts masked searches names
 * only, so a search cannot confirm a masked phone or email.
 */
export function matchesSearch(g: GatheredGuardian, search: string | undefined, fullContact = true): boolean {
  if (!search) return true;
  if (fullContact && phoneMatches(g.phone, search)) return true;
  const contact = fullContact ? [g.email, g.phone?.replace(/\D/g, '')] : [];
  const haystack = [g.firstName, g.lastName, ...contact, ...g.students.flatMap((s) => [s.firstName, s.lastName])]
    .filter(Boolean).join(' ').toLowerCase();
  return search.toLowerCase().split(/\s+/).filter(Boolean).every((word) => haystack.includes(word));
}

/** The entry as the reader receives it: contact in full or masked, and none for a marked person unless the reader keeps the record. */
export function toDirectoryItem(g: GatheredGuardian, fullContact: boolean, keeps = false): GuardianDirectoryItemDto {
  const hidden = !!g.contactRestricted && !keeps;
  const email = hidden ? undefined : fullContact ? g.email : g.email && maskEmail(g.email);
  const phone = hidden ? undefined : fullContact ? g.phone : maskPhone(g.phone);
  return {
    key: g.key,
    firstName: g.firstName,
    lastName: g.lastName,
    linkStatus: g.linkStatus,
    students: g.students,
    contactMasked: !fullContact,
    ...(g.contactRestricted && { contactRestricted: true }),
    ...(email && { email }),
    ...(phone && { phone }),
  };
}

/**
 * The student list's `guardianPhone` (flag `acadStudentListPhone`), with whose
 * it is: the phone, name and relationship of the guardian to call (`guardianToCall`: the primary, else the first, not
 * marked "no contact" on any child), in full or masked as `toDirectoryItem` sends it,
 * so the full number never reaches a masked reader and a no-contact number
 * never appears.
 */
export function primaryGuardianPhone(
  student: Pick<Student, 'guardians'>,
  fullContact: boolean,
  block?: Pick<ContactBlock, 'person'>,
): { guardianName?: string; guardianRelationship?: Guardian['relationship']; guardianPhone?: string; guardianPhoneMasked?: true } {
  const guardian = guardianToCall(student, block);
  const masked = maskPhone(guardian?.phone);
  if (!guardian || !masked) return {};
  const name = [guardian.firstName, guardian.lastName].map((part) => part?.trim()).filter(Boolean).join(' ');
  const who = { ...(name && { guardianName: name }), ...(guardian.relationship && { guardianRelationship: guardian.relationship }) };
  return fullContact ? { ...who, guardianPhone: guardian.phone } : { ...who, guardianPhone: masked, guardianPhoneMasked: true };
}

@Injectable()
export class GuardianDirectoryService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    @Optional() private readonly peopleTags?: PeopleTagsService,
    @Optional() private readonly peopleGroups?: PeopleGroupsService,
  ) {}

  /**
   * CORE-11.B05 (GP-08) — `GET /academics/schools/:schoolId/guardians`. Staff
   * with a school-wide scope see every current student's guardians; a
   * Teacher sees those of the students in their sections (POL-04). Guardians
   * and students are refused. Contact details are full for office and
   * leadership roles and masked for the rest.
   */
  async list(schoolId: string, query: GuardianDirectoryQueryDto, context: RequestContext): Promise<GuardianDirectoryPageDto> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type === 'student') {
      throw new ForbiddenException({ code: 'GUARDIAN_DIRECTORY_STAFF_ONLY', message: 'The guardian directory is visible to school staff' });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const roster = await this.roster(client, context.tenantId, schoolId);
    const inScope = scope.type === 'school' ? roster : roster.filter((s) => scope.studentIds?.includes(s.studentId));
    const narrowTo = await this.studentsInTagsAndGroup(schoolId, query, context);
    const current = inScope.filter((s) => !GONE.has(s.status) && (!narrowTo || narrowTo.has(s.studentId)));

    const fullContact = seesFullContact(scope.role, context.role);
    const keeps = keepsNoContactDetails(scope.role, context.role);
    const block = await loadContactBlock(this.dynamoDBClient, context.tenantId);
    const all = gatherGuardians(context.tenantId, current, block.person)
      .filter((g) => !query.linkStatus || g.linkStatus === query.linkStatus)
      .filter((g) => matchesSearch(g, query.search, fullContact && (keeps || !g.contactRestricted)));

    const limit = query.limit ?? DEFAULT_LIMIT;
    const offset = decodeOffset(query.cursor, 'o');
    const items = all.slice(offset, offset + limit).map((g) => toDirectoryItem(g, fullContact, keeps));
    const next = offset + limit < all.length ? offset + limit : undefined;
    return { items, hasMore: next !== undefined, total: all.length, ...(next !== undefined && { lastEvaluatedKey: encodeKey({ o: next }) }) };
  }

  /** #1948 — the students the tag and group filters keep (both resolved under the caller, today), or undefined with no filter. */
  private async studentsInTagsAndGroup(schoolId: string, query: GuardianDirectoryQueryDto, context: RequestContext): Promise<Set<string> | undefined> {
    const tagIds = [...new Set((query.tagId ?? '').split(',').map((t) => t.trim()).filter(Boolean))];
    if (tagIds.length === 0 && !query.groupId) return undefined;
    if (!this.peopleTags || !this.peopleGroups) throw new Error('tag and group filters need PeopleTagsModule');
    let kept: Set<string> | undefined;
    if (tagIds.length) kept = await this.peopleTags.tagStudentIds(schoolId, tagIds, context);
    if (query.groupId) {
      const group = new Set(await this.peopleGroups.resolveGroupStudentIds(schoolId, query.groupId, context));
      kept = kept ? new Set([...kept].filter((id) => group.has(id))) : group;
    }
    return kept;
  }

  /** Every student row on the school's roster, every status, every page. */
  async roster(client: Parameters<DynamoDBClientService['queryGSI']>[0], tenantId: string, schoolId: string): Promise<Student[]> {
    const students: Student[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.queryGSI<Student>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), 'STUDENT#', 'begins_with',
        'entityType = :entityType', { ':entityType': 'STUDENT' }, undefined, 1000, true, startKey,
      );
      students.push(...page.items);
      startKey = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (startKey);
    return students;
  }
}
