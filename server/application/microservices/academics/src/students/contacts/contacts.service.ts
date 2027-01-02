import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException , Optional } from '@nestjs/common';
import { IdentityClientService } from '../../common/services/identity-client.service';
import { refuseStudentLoginEmails } from '../student-login-email';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { v4 as uuid } from 'uuid';
import { decodeOffset, encodeKey, sharedContactsEnabled } from '@app/common-utils';
import { maskEmail } from '@app/logger';
import type {
  ContactCandidateMatchDto,
  ContactListPageDto,
  ContactListQueryDto,
  ContactResponseDto,
  FamilyGuardianSummaryDto,
  GuardianLinkStatus,
  UpdateSharedContactDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { DataScopeService } from '../../common/services/data-scope.service';
import { AcademicAuditService } from '../../common/services/academic-audit.service';
import { EntityKeyBuilder, type RequestContext } from '../../common/entities/base.entity';
import type { Guardian, Student } from '../../common/entities/student.entity';
import type { FamilyEntity, FamilyMemberEntity } from '../../common/entities/family.entity';
import {
  CONTACT_PERSON_FIELDS,
  createContactEntity,
  createStudentContactEntity,
  personOf,
  studentContactGsi2pk,
  type ContactEntity,
  type ContactPerson,
  type StudentContactEntity,
} from '../../common/entities/contact.entity';
import { guardianLinkFields } from '../../common/mappers/student.mapper';
import { loadContactBlock, type ContactBlock } from '../../messaging/contact-block';
import { GuardianDirectoryService, guardianKey, maskPhone, keepsNoContactDetails, seesFullContact } from '../guardian-directory';
import { normaliseEmail, normalisePhone } from './contact-match';
import {
  MAX_CONTACT_TRANSACT_ITEMS,
  associationChanged,
  associationEnd,
  associationPut,
  changedFields,
  contactPut,
  contactToPrimaryContact,
  contactUpdate,
  familyUpdate,
  isEmptyChange,
  lookupItems,
  personChange,
  projectionUpdateMany,
  type PersonChange,
  type ProjectionEntry,
  type TransactItem,
} from './contact-rows';

const DEFAULT_LIMIT = 50;
/** Up to this many students, their family is read per student on GSI2 rather than across the tenant. */
const MEMBER_LOOKUP_PER_STUDENT_MAX = 25;
const GONE = new Set(['withdrawn', 'graduated', 'transferred', 'inactive']);

/** What a student's guardian write adds: the rows stamped with `contactId` and the contact rows to write with them. */
export interface GuardianPlan {
  guardians: Guardian[];
  items: TransactItem[];
  /** Person fields changed on contacts already shared with other children (names only, for the audit row). */
  fields: string[];
  contactIds: string[];
}

interface Row { student: Student; guardian: Guardian; index: number }

/** Sibling rows and payer families a plan touches, one transaction item each when flushed. */
interface Touched {
  projections: Map<string, { student: Student; entries: ProjectionEntry[] }>;
  families: Map<string, TransactItem>;
}

const touched = (): Touched => ({ projections: new Map(), families: new Map() });

/**
 * #1625 (ADR guardian-contact) — Ed-Fi Contact and StudentContactAssociation
 * rows, written alongside `Student.guardians[]` (which stays the read
 * projection, each row carrying `contactId`). One edit of a person reaches the
 * contact, every child's guardian row and every family the person pays for,
 * in one audited transaction.
 */
@Injectable()
export class ContactsService {
  private readonly logger = new Logger(ContactsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly directory: GuardianDirectoryService,
    @Optional() private readonly identity?: IdentityClientService,
  ) {}

  enabled(tenantId: string): Promise<boolean> {
    return sharedContactsEnabled(tenantId);
  }

  // ==========================================================================
  // Dual write
  // ==========================================================================

  /**
   * The contact rows a student's guardian write needs: a contact and an
   * association for each new guardian (or the association alone when the
   * row names an existing `contactId`), the association re-written when the
   * child's facts change, ended when the guardian leaves, and — when the
   * person's own details change on a contact other children share — the
   * contact, its lookups, the other children's rows and the families it pays
   * for. The student row itself is the caller's to write with `guardians`.
   */
  async planGuardianWrites(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    student: Pick<Student, 'studentId' | 'primarySchoolId'>,
    before: Guardian[],
    after: Guardian[],
  ): Promise<GuardianPlan> {
    const table = this.dynamoDBClient.getTableName();
    const now = new Date().toISOString();
    const items: TransactItem[] = [];
    const fields = new Set<string>();
    const contactIds = new Set<string>();
    const stored = new Map(before.map((g) => [g.guardianId, g]));
    const guardians: Guardian[] = [];
    const seen = new Set<string>();
    for (const g of after) {
      const id = g.contactId ?? stored.get(g.guardianId)?.contactId ?? g.contactUniqueId;
      if (!id) continue;
      if (seen.has(id)) {
        throw new BadRequestException({ code: 'CONTACT_REPEATED_ON_STUDENT', message: 'One contact can appear only once among a student\'s guardians', meta: { contactId: id } });
      }
      seen.add(id);
    }
    const acc = touched();

    for (const next of after) {
      const prev = stored.get(next.guardianId);
      let contactId = next.contactId ?? prev?.contactId;
      let guardian: Guardian = { ...next };

      if (contactId && prev?.contactId === contactId) {
        // A field the payload left out is kept, not cleared: on a shared Contact a removal would reach every
        // sibling. Clearing a linked person's field is an explicit null on the contacts PATCH.
        for (const f of CONTACT_PERSON_FIELDS) {
          if (guardian[f] === undefined && prev[f] !== undefined) (guardian as unknown as Record<string, unknown>)[f] = prev[f];
        }
        const change = personChange(prev, guardian);
        if (!isEmptyChange(change)) {
          const contact = await this.loadContact(client, context.tenantId, contactId);
          if (contact) {
            items.push(...(await this.personChangeItems(client, context, contact, change, now, [student.studentId], acc)));
            changedFields(change).forEach((f) => fields.add(f));
          }
        }
        if (associationChanged(prev, next)) {
          items.push(associationPut(table, createStudentContactEntity(context.tenantId, student.studentId, student.primarySchoolId, contactId, guardian, { createdBy: context.userId, now })));
        }
      } else {
        const linked = contactId ?? next.contactUniqueId;
        const existing = linked ? await this.loadContact(client, context.tenantId, linked) : undefined;
        if (existing) {
          contactId = existing.contactId;
          guardian = { ...guardian, ...personOf(existing) };
        } else if (contactId) {
          throw new NotFoundException({ code: 'CONTACT_NOT_FOUND', message: 'No contact with this id', meta: { contactId } });
        } else {
          contactId = next.contactUniqueId ?? uuid();
          const contact = createContactEntity(context.tenantId, contactId, personOf(next), { loginUserId: next.userId, createdBy: context.userId, now });
          items.push(contactPut(table, contact), ...lookupItems(table, context, contactId, {}, contact, now));
        }
        if (prev?.contactId && prev.contactId !== contactId) items.push(associationEnd(table, context, student.studentId, prev.contactId, now));
        guardian.contactId = contactId;
        items.push(associationPut(table, createStudentContactEntity(context.tenantId, student.studentId, student.primarySchoolId, contactId, guardian, { createdBy: context.userId, now })));
      }
      contactIds.add(contactId);
      guardians.push(guardian);
    }

    const kept = new Set(after.map((g) => g.guardianId));
    for (const g of before) {
      if (!kept.has(g.guardianId) && g.contactId) items.push(associationEnd(table, context, student.studentId, g.contactId, now));
    }
    items.push(...this.flush(table, context, acc, now));
    this.assertFits(items, student.studentId);
    return { guardians, items, fields: [...fields].sort(), contactIds: [...contactIds] };
  }

  /**
   * The rows a change of the person's own details writes: the contact, its
   * lookups, the guardian row of every other child linked to it (skipping
   * `skipStudentIds`, whose rows the caller writes) and the `primaryContact`
   * of every family that has this contact as payer.
   */
  async personChangeItems(
    client: DynamoDBDocumentClient, context: RequestContext, contact: ContactEntity, change: PersonChange, now: string, skipStudentIds: string[] = [], acc?: Touched,
  ): Promise<TransactItem[]> {
    const table = this.dynamoDBClient.getTableName();
    const into = acc ?? touched();
    const afterPerson: Partial<ContactPerson> = { ...personOf(contact), ...change.set };
    for (const f of change.remove) delete (afterPerson as Record<string, unknown>)[f];
    const items: TransactItem[] = [
      contactUpdate(table, context, contact, change, now),
      ...lookupItems(table, context, contact.contactId, contact, afterPerson, now),
    ];
    const rows = await this.linkedRows(client, context.tenantId, contact.contactId);
    for (const r of rows) {
      if (skipStudentIds.includes(r.student.studentId)) continue;
      const entry = into.projections.get(r.student.studentId) ?? { student: r.student, entries: [] };
      entry.entries.push({ index: r.index, set: change.set, remove: change.remove });
      into.projections.set(r.student.studentId, entry);
    }
    const studentIds = [...new Set([...rows.map((r) => r.student.studentId), ...skipStudentIds])];
    for (const family of await this.familiesPaidBy(client, context.tenantId, contact.contactId, studentIds)) {
      into.families.set(family.familyId, familyUpdate(table, context, family, { primaryContact: contactToPrimaryContact(afterPerson as ContactPerson) }, now, { payerContactId: contact.contactId }));
    }
    if (!acc) items.push(...this.flush(table, context, into, now));
    return items;
  }

  /** One update per sibling student (all its changed rows) and per payer family. */
  private flush(table: string, context: RequestContext, acc: Touched, now: string): TransactItem[] {
    return [
      ...[...acc.projections.values()].map((p) => projectionUpdateMany(table, context, p.student, p.entries, now)),
      ...acc.families.values(),
    ];
  }

  // ==========================================================================
  // Reads
  // ==========================================================================

  /** `GET /academics/schools/:schoolId/contacts` — the school's contacts, with their children and families. */
  async list(schoolId: string, query: ContactListQueryDto, context: RequestContext): Promise<ContactListPageDto> {
    const { fullContact, keeps } = await this.gate(schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    let students = (await this.directory.roster(client, context.tenantId, schoolId)).filter((s) => !s.mergedIntoStudentId && !GONE.has(s.status));
    const families = await this.memberFamilies(client, context.tenantId, new Set(students.map((s) => s.studentId)));
    if (query.familyId) students = students.filter((s) => families.get(s.studentId) === query.familyId);

    const groups = new Map<string, Row[]>();
    for (const student of students) {
      (student.guardians ?? []).forEach((guardian, index) => {
        const key = guardianKey(context.tenantId, guardian, student.studentId);
        groups.set(key, [...(groups.get(key) ?? []), { student, guardian, index }]);
      });
    }
    const ids = [...new Set([...groups.values()].flatMap((rows) => rows.map((r) => r.guardian.contactId).filter((c): c is string => !!c)))];
    const contacts = new Map(
      (await this.dynamoDBClient.batchGetItems<ContactEntity>(client, ids.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.contact(id) }))))
        .filter((c) => c.isActive !== false)
        .map((c) => [c.contactId, c]),
    );

    const block = await loadContactBlock(this.dynamoDBClient, context.tenantId);
    let all = [...groups.entries()].map(([key, rows]) => {
      const contactId = rows.find((r) => r.guardian.contactId)?.guardian.contactId;
      const contact = contactId ? contacts.get(contactId) : undefined;
      const familyIds = [...new Set(rows.map((r) => families.get(r.student.studentId)).filter((f): f is string => !!f))];
      return { raw: rawPerson(contact, rows), dto: toContactDto(key, contact, rows, familyIds, fullContact, block, keeps) };
    });
    all = all
      .filter(({ raw }) => query.missingPhone === undefined || query.missingPhone === !raw.phones.length)
      .filter(({ dto }) => !query.portalLink || (query.portalLink === 'linked') === dto.studentAssociations.some((a) => a.portalAccess === 'linked'))
      .filter(({ raw, dto }) => matches(raw, dto, query.search, fullContact && (keeps || !isMarked(dto))));
    all.sort((a, b) => a.dto.lastSurname.localeCompare(b.dto.lastSurname) || a.dto.firstName.localeCompare(b.dto.firstName) || a.dto.key.localeCompare(b.dto.key));

    let candidateMatches: ContactCandidateMatchDto[] | undefined;
    if (query.mode === 'candidateMatches') {
      candidateMatches = fullContact ? candidates(all.filter((e) => keeps || !isMarked(e.dto)).map((e) => ({ key: e.dto.key, ...e.raw }))) : [];
      const inGroup = new Set(candidateMatches.flatMap((m) => m.keys));
      all = all.filter((e) => inGroup.has(e.dto.key));
    }

    const limit = query.limit ?? DEFAULT_LIMIT;
    const offset = decodeOffset(query.cursor, 'o');
    const items = all.slice(offset, offset + limit).map((e) => e.dto);
    const next = offset + limit < all.length ? offset + limit : undefined;
    return {
      items,
      ...(candidateMatches && { candidateMatches }),
      hasMore: next !== undefined,
      total: all.length,
      ...(next !== undefined && { lastEvaluatedKey: encodeKey({ o: next }) }),
    };
  }

  /** `GET /academics/schools/:schoolId/contacts/:contactUniqueId` — one contact, if a child at this school is linked to it. */
  async get(schoolId: string, contactUniqueId: string, context: RequestContext): Promise<ContactResponseDto> {
    const { fullContact, keeps } = await this.gate(schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const contact = await this.loadContact(client, context.tenantId, contactUniqueId);
    const rows = contact
      ? (await this.linkedRows(client, context.tenantId, contact.contactId)).filter((r) => r.student.primarySchoolId === schoolId)
      : await this.legacyRows(client, context.tenantId, schoolId, contactUniqueId);
    if (!rows.length) throw new NotFoundException({ code: 'CONTACT_NOT_FOUND', message: 'No contact with this id at the school', meta: { contactUniqueId } });
    const families = await this.memberFamilies(client, context.tenantId, new Set(rows.map((r) => r.student.studentId)));
    const familyIds = [...new Set(rows.map((r) => families.get(r.student.studentId)).filter((f): f is string => !!f))];
    const block = await loadContactBlock(this.dynamoDBClient, context.tenantId);
    return toContactDto(guardianKey(context.tenantId, rows[0].guardian, rows[0].student.studentId), contact, rows, familyIds, fullContact, block, keeps);
  }

  // ==========================================================================
  // Edit
  // ==========================================================================

  /**
   * `PATCH /academics/schools/:schoolId/contacts/:contactUniqueId` — the
   * person's own details, written on the contact, every linked child's
   * guardian row and every family the person pays for, in one audited
   * transaction. A contact not yet back-filled is edited on its guardian rows
   * alone (ACAD-6.B02).
   */
  async update(schoolId: string, contactUniqueId: string, dto: UpdateSharedContactDto, context: RequestContext): Promise<{ person: Pick<Guardian, 'firstName' | 'lastName'>; rows: Row[]; updated: number }> {
    await this.gate(schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const contact = await this.loadContact(client, context.tenantId, contactUniqueId);
    const rows = contact
      ? await this.linkedRows(client, context.tenantId, contact.contactId)
      : await this.legacyRows(client, context.tenantId, schoolId, contactUniqueId);
    if (!rows.some((r) => r.student.primarySchoolId === schoolId)) {
      throw new NotFoundException({ code: 'CONTACT_NOT_FOUND', message: 'No shared contact with this id at the school', meta: { contactUniqueId } });
    }
    if (dto.email !== undefined && (contact?.loginUserId || rows.some((r) => r.guardian.userId))) {
      throw new ConflictException({ code: 'CONTACT_EMAIL_ACCOUNT_OWNED', message: 'A linked guardian signs in with this email; change it on their account', meta: { contactUniqueId } });
    }
    if (dto.email) await refuseStudentLoginEmails(this.identity, schoolId, [dto.email], context);
    const change: PersonChange = { set: {}, remove: [] };
    for (const [field, value] of Object.entries(dto)) {
      if (value === undefined) continue;
      if (value === null) change.remove.push(field);
      else (change.set as Record<string, unknown>)[field] = value;
    }
    const fields = changedFields(change);
    const now = new Date().toISOString();
    const items = contact
      ? await this.personChangeItems(client, context, contact, change, now)
      : this.flush(this.dynamoDBClient.getTableName(), context, {
        projections: rows.reduce((m, r) => m.set(r.student.studentId, {
          student: r.student,
          entries: [...(m.get(r.student.studentId)?.entries ?? []), { index: r.index, set: change.set, remove: change.remove }],
        }), new Map<string, { student: Student; entries: ProjectionEntry[] }>()),
        families: new Map(),
      }, now);
    this.assertFits(items, contactUniqueId);
    await this.commit(client, context, items, {
      schoolId,
      action: 'CONTACT_UPDATED',
      target: { type: 'Contact', id: contactUniqueId },
      before: { fields },
      after: { fields, members: rows.map(memberRef) },
    });
    this.logger.log(`contact updated: contactUniqueId=${contactUniqueId} schoolId=${schoolId} rows=${rows.length} fields=${fields.join(',')}`);
    const person = { ...(contact ? personOf(contact) : rows[0].guardian), ...change.set } as Pick<Guardian, 'firstName' | 'lastName'>;
    return { person, rows, updated: rows.length };
  }

  // ==========================================================================
  // Shared helpers (also used by SharedContactsService and FamiliesService)
  // ==========================================================================

  async loadContact(client: DynamoDBDocumentClient, tenantId: string, contactId: string): Promise<ContactEntity | undefined> {
    const contact = await this.dynamoDBClient.getItem<ContactEntity>(client, tenantId, EntityKeyBuilder.contact(contactId));
    return contact && contact.isActive !== false ? contact : undefined;
  }

  /** The live associations of a contact (GSI2 `CONTACT#{contactId}`, filtered to the tenant per CORE-1.B07). */
  async associationsOf(client: DynamoDBDocumentClient, tenantId: string, contactId: string): Promise<StudentContactEntity[]> {
    const page = await this.dynamoDBClient.queryGSI<StudentContactEntity>(
      client, 'GSI2', studentContactGsi2pk(contactId), 'STUDENT#', 'begins_with', 'tenantId = :tenantId', { ':tenantId': tenantId },
    );
    return page.items.filter((a) => a.entityType === 'STUDENT_CONTACT' && a.isActive !== false);
  }

  /** Every guardian row projecting the contact, on live students linked to it. */
  async linkedRows(client: DynamoDBDocumentClient, tenantId: string, contactId: string): Promise<Row[]> {
    const associations = await this.associationsOf(client, tenantId, contactId);
    const students = await this.dynamoDBClient.batchGetItems<Student>(client, associations.map((a) => ({ tenantId, entityKey: EntityKeyBuilder.student(a.studentId) })));
    const rows: Row[] = [];
    for (const student of students) {
      if (student.mergedIntoStudentId) continue;
      const index = (student.guardians ?? []).findIndex((g) => g.contactId === contactId);
      if (index >= 0) rows.push({ student, guardian: student.guardians![index], index });
    }
    return rows;
  }

  /** ACAD-6.B02 rows of a contact with no Contact row yet, found on the school roster. */
  async legacyRows(client: DynamoDBDocumentClient, tenantId: string, schoolId: string, contactUniqueId: string): Promise<Row[]> {
    const rows: Row[] = [];
    for (const student of await this.directory.roster(client, tenantId, schoolId)) {
      if (student.mergedIntoStudentId) continue;
      (student.guardians ?? []).forEach((guardian, index) => {
        if (guardian.contactUniqueId === contactUniqueId || guardian.contactId === contactUniqueId) rows.push({ student, guardian, index });
      });
    }
    return rows;
  }

  /** Live families of these students whose payer is the contact. */
  async familiesPaidBy(client: DynamoDBDocumentClient, tenantId: string, contactId: string, studentIds: string[]): Promise<FamilyEntity[]> {
    const familyIds = new Set<string>();
    for (const studentId of studentIds) {
      const page = await this.dynamoDBClient.queryGSI<FamilyMemberEntity>(client, 'GSI2', studentId, 'FAMILY#', 'begins_with', 'tenantId = :tenantId', { ':tenantId': tenantId });
      page.items.forEach((m) => familyIds.add(m.familyId));
    }
    const families = await this.dynamoDBClient.batchGetItems<FamilyEntity>(client, [...familyIds].map((id) => ({ tenantId, entityKey: EntityKeyBuilder.family(id) })));
    return families.filter((f) => f.isActive !== false && f.payerContactId === contactId);
  }

  /** A payer for a family at this school: a live contact with a live child at the school, else 400. */
  async resolvePayer(client: DynamoDBDocumentClient, tenantId: string, schoolId: string, contactId: string): Promise<ContactEntity> {
    const contact = await this.loadContact(client, tenantId, contactId);
    const atSchool = contact && (await this.associationsOf(client, tenantId, contactId)).some((a) => a.schoolId === schoolId);
    if (!contact || !atSchool) {
      throw new BadRequestException({ code: 'PAYER_CONTACT_NOT_FOUND', message: 'The payer must be a contact of a student at this school', meta: { payerContactId: contactId } });
    }
    return contact;
  }

  /**
   * #1625 — the adults across a family's children, from their guardian rows:
   * one entry per Contact (or per directory key for a row not yet
   * back-filled), contact masked as the guardian directory masks it.
   */
  async familyGuardians(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, payerContactId: string | undefined, studentIds: string[]): Promise<FamilyGuardianSummaryDto[]> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const full = seesFullContact(scope.role, context.role);
    const students = await this.dynamoDBClient.batchGetItems<Student>(client, studentIds.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) })));
    const byKey = new Map<string, FamilyGuardianSummaryDto>();
    // This shape has no "no contact" field, so a marked person is listed by name only.
    const block = await loadContactBlock(this.dynamoDBClient, context.tenantId);
    const marked = new Set(students.flatMap((s) => (s.guardians ?? []).filter(block.person).map((g) => guardianKey(context.tenantId, g, s.studentId))));
    for (const student of students) {
      if (student.mergedIntoStudentId) continue;
      for (const g of student.guardians ?? []) {
        const key = guardianKey(context.tenantId, g, student.studentId);
        const entry = byKey.get(key) ?? {
          key,
          ...(g.contactId && { contactId: g.contactId }),
          firstName: g.firstName,
          lastName: g.lastName,
          ...(!marked.has(key) && g.phone && { phone: full ? g.phone : maskPhone(g.phone) }),
          ...(!marked.has(key) && g.email && { email: full ? g.email : maskEmail(g.email) }),
          contactMasked: !full,
          relationships: [],
          studentIds: [],
          isPayer: !!g.contactId && g.contactId === payerContactId,
        };
        if (!entry.relationships.includes(g.relationship)) entry.relationships.push(g.relationship);
        entry.studentIds.push(student.studentId);
        byKey.set(key, entry);
      }
    }
    return [...byKey.values()].sort((a, b) => Number(b.isPayer) - Number(a.isPayer) || a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName));
  }

  assertFits(items: TransactItem[], id: string): void {
    if (items.length > MAX_CONTACT_TRANSACT_ITEMS) {
      throw new ConflictException({ code: 'CONTACT_TOO_MANY_ROWS', message: 'This change touches too many linked records to write at once', meta: { id, rows: items.length } });
    }
  }

  async commit(client: DynamoDBDocumentClient, context: RequestContext, items: TransactItem[], event: Parameters<AcademicAuditService['commit']>[3][number]): Promise<void> {
    try {
      await this.audit.commit(client, context, items, [event]);
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'STUDENT_CHANGED', message: 'A linked record changed meanwhile; read it again and retry', meta: { contactUniqueId: event.target.id } });
      }
      throw error;
    }
  }

  /** The contacts routes are on unless switched off, and are school-wide (ACAD-6.B02 rule). */
  async gate(schoolId: string, context: RequestContext): Promise<{ fullContact: boolean; keeps: boolean }> {
    if (!(await this.enabled(context.tenantId))) {
      throw new ConflictException({ code: 'SHARED_CONTACTS_DISABLED', message: 'Shared guardians are not turned on for this tenant', meta: { flag: 'acadSharedContacts' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'SHARED_CONTACT_SCHOOL_ONLY', message: 'Shared guardians are managed school-wide', meta: { schoolId } });
    }
    return { fullContact: seesFullContact(scope.role, context.role), keeps: keepsNoContactDetails(scope.role, context.role) };
  }

  /** The family each of these students is a member of (live or not; the family read filters). */
  private async memberFamilies(client: DynamoDBDocumentClient, tenantId: string, studentIds: Set<string>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (studentIds.size <= MEMBER_LOOKUP_PER_STUDENT_MAX) {
      for (const studentId of studentIds) {
        const page = await this.dynamoDBClient.queryGSI<FamilyMemberEntity>(client, 'GSI2', studentId, 'FAMILY#', 'begins_with', 'tenantId = :tenantId', { ':tenantId': tenantId });
        for (const m of page.items) out.set(studentId, m.familyId);
      }
      return out;
    }
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.query<FamilyMemberEntity>(client, tenantId, 'FAMILY_MEMBER#', undefined, undefined, undefined, 1000, startKey);
      for (const m of page.items) if (studentIds.has(m.studentId)) out.set(m.studentId, m.familyId);
      startKey = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (startKey);
    return out;
  }
}

function memberRef(r: Row) {
  return { studentId: r.student.studentId, guardianId: r.guardian.guardianId };
}

interface RawPerson { firstName: string; lastName: string; phones: string[]; emails: string[] }

function rawPerson(contact: ContactEntity | undefined, rows: Row[]): RawPerson {
  const p = contact ?? rows[0].guardian;
  return {
    firstName: p.firstName,
    lastName: p.lastName,
    phones: [p.phone, p.alternatePhone].map(normalisePhone).filter((x): x is string => !!x),
    emails: [normaliseEmail(p.email)].filter((x): x is string => !!x),
  };
}

function linkStatusOf(g: Guardian): GuardianLinkStatus {
  return guardianLinkFields(g).linkStatus ?? 'missing';
}

export function toContactDto(key: string, contact: ContactEntity | undefined, rows: Row[], familyIds: string[], fullContact: boolean, block?: Pick<ContactBlock, 'person'>, keeps = false): ContactResponseDto {
  const stored: Partial<ContactPerson> & { firstName: string; lastName: string } = contact ?? rows[0].guardian;
  const marked = (r: Row) => !!r.guardian.contactRestricted || !!block?.person(r.guardian);
  const hidden = !keeps && rows.some(marked);
  const p: typeof stored = hidden
    ? { ...stored, phone: undefined, alternatePhone: undefined, email: undefined, address: undefined, employer: undefined, occupation: undefined }
    : stored;
  const phones = [
    p.phone && { telephoneNumber: fullContact ? p.phone : maskPhone(p.phone)!, ...(p.phoneType && { telephoneNumberType: p.phoneType }), orderOfPriority: 1 },
    p.alternatePhone && { telephoneNumber: fullContact ? p.alternatePhone : maskPhone(p.alternatePhone)!, orderOfPriority: 2 },
  ].filter((x): x is NonNullable<typeof x> => !!x);
  const loginUserId = contact?.loginUserId ?? rows.find((r) => r.guardian.userId)?.guardian.userId;
  return {
    key,
    source: contact ? 'contact' : 'projection',
    ...(contact && { contactId: contact.contactId, contactUniqueId: contact.contactUniqueId }),
    ...(!contact && rows[0].guardian.contactUniqueId && { contactUniqueId: rows[0].guardian.contactUniqueId }),
    firstName: p.firstName,
    ...(contact?.middleName && { middleName: contact.middleName }),
    lastSurname: p.lastName,
    phones,
    emails: p.email ? [{ electronicMailAddress: fullContact ? p.email : maskEmail(p.email), primaryEmailAddressIndicator: true }] : [],
    ...(fullContact && p.address && { address: p.address }),
    ...(p.occupation && { occupation: p.occupation }),
    ...(p.employer && { employer: p.employer }),
    ...(fullContact && !hidden && loginUserId && { loginUserId }),
    contactMasked: !fullContact,
    studentAssociations: rows.map((r) => ({
      studentId: r.student.studentId,
      studentName: `${r.student.firstName} ${r.student.lastName}`.trim(),
      ...(r.student.currentGradeLevel && { gradeLevel: r.student.currentGradeLevel }),
      guardianId: r.guardian.guardianId,
      relation: r.guardian.relationship,
      isPrimary: !!r.guardian.isPrimary,
      legalGuardian: !!r.guardian.isLegalGuardian,
      canPickup: r.guardian.canPickup !== false,
      contactRestricted: marked(r),
      portalAccess: linkStatusOf(r.guardian),
    })),
    familyIds,
    version: contact?.version ?? 0,
  };
}

const isMarked = (dto: ContactResponseDto) => dto.studentAssociations.some((a) => a.contactRestricted);

function matches(raw: RawPerson, dto: ContactResponseDto, search: string | undefined, fullContact: boolean): boolean {
  if (!search) return true;
  const digits = normalisePhone(search);
  if (fullContact && digits && raw.phones.some((p) => p.includes(digits) || digits.endsWith(p))) return true;
  const haystack = [raw.firstName, raw.lastName, ...(fullContact ? [...raw.emails, ...raw.phones] : []), ...dto.studentAssociations.map((a) => a.studentName)]
    .join(' ').toLowerCase();
  return search.toLowerCase().split(/\s+/).filter(Boolean).every((w) => haystack.includes(w));
}

/** Distinct contacts sharing a normalised phone or email: for the school to confirm, never merged here. */
export function candidates(entries: Array<{ key: string } & RawPerson>): ContactCandidateMatchDto[] {
  const groups = new Map<string, { reason: 'phone' | 'email'; keys: Set<string> }>();
  for (const e of entries) {
    for (const phone of e.phones) groups.set(`p:${phone}`, { reason: 'phone', keys: (groups.get(`p:${phone}`)?.keys ?? new Set()).add(e.key) });
    for (const email of e.emails) groups.set(`e:${email}`, { reason: 'email', keys: (groups.get(`e:${email}`)?.keys ?? new Set()).add(e.key) });
  }
  return [...groups.values()].filter((g) => g.keys.size > 1).map((g) => ({ reason: g.reason, keys: [...g.keys].sort() }));
}
