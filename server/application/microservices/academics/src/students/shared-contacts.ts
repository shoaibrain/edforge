import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { v4 as uuid } from 'uuid';
import {
  SHARED_CONTACT_MAX_MEMBERS,
  type LinkSharedContactDto,
  type SharedContactResponseDto,
  type UpdateSharedContactDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Guardian, Student } from '../common/entities/student.entity';
import { ContactsService } from './contacts/contacts.service';
import { CONTACT_PERSON_FIELDS, createContactEntity, createStudentContactEntity, personOf, type ContactEntity } from '../common/entities/contact.entity';
import {
  associationEnd,
  associationPut,
  contactPut,
  contactToPrimaryContact,
  contactTombstone,
  familyUpdate,
  lookupItems,
  projectionUpdate,
  type TransactItem,
} from './contacts/contact-rows';

/** A guardian row on one student: the student, the row and its position in `guardians`. */
interface Row { student: Student; guardian: Guardian; index: number }

/**
 * ACAD-6.B02 (#1261.2, ADR-09) — a guardian shared by siblings. The school
 * links guardian rows of different students as one person; since #1625 that
 * person is an Ed-Fi Contact row, so linking merges the rows' contacts into
 * one (the others are kept as history) and an edit of the person's own
 * details reaches every child and the families the person pays for in one
 * audited transaction (ADR-07). Linking is explicit: nothing here infers a
 * person from a shared phone. On unless `acadSharedContacts` is switched off.
 */
@Injectable()
export class SharedContactsService {
  private readonly logger = new Logger(SharedContactsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly contacts: ContactsService,
  ) {}

  async link(schoolId: string, dto: LinkSharedContactDto, context: RequestContext): Promise<SharedContactResponseDto> {
    await this.contacts.gate(schoolId, context);
    const ids = dto.members.map((m) => m.studentId);
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException({ code: 'CONTACT_MEMBER_REPEATED', message: 'Each student can bring one guardian row to a shared contact', meta: { schoolId } });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const students = await this.dynamoDBClient.batchGetItems<Student>(client, ids.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) })));
    const byId = new Map(students.map((s) => [s.studentId, s]));
    const rows: Row[] = dto.members.map(({ studentId, guardianId }) => {
      const student = byId.get(studentId);
      if (!student || student.primarySchoolId !== schoolId || student.mergedIntoStudentId) {
        throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'Student not found at this school', meta: { studentId } });
      }
      const index = (student.guardians ?? []).findIndex((g) => g.guardianId === guardianId);
      if (index < 0) throw new NotFoundException({ code: 'GUARDIAN_NOT_FOUND', message: 'The student has no such guardian', meta: { studentId, guardianId } });
      return { student, guardian: student.guardians![index], index };
    });

    const existing = [...new Set(rows.map((r) => r.guardian.contactUniqueId).filter((c): c is string => !!c))];
    if (existing.length > 1) {
      throw new ConflictException({ code: 'CONTACT_MEMBERS_SPLIT', message: 'These guardians already belong to different shared contacts', meta: { contactUniqueIds: existing } });
    }
    const memberContacts = new Map<string, ContactEntity>();
    for (const id of new Set(rows.map((r) => r.guardian.contactId).filter((c): c is string => !!c))) {
      const contact = await this.contacts.loadContact(client, context.tenantId, id);
      if (contact) memberContacts.set(id, contact);
    }
    const contactUniqueId = existing[0] ?? [...memberContacts.keys()][0] ?? uuid();
    const survivor = memberContacts.get(contactUniqueId) ?? await this.contacts.loadContact(client, context.tenantId, contactUniqueId);

    const others = (survivor
      ? await this.contacts.linkedRows(client, context.tenantId, contactUniqueId)
      : existing[0] ? await this.contacts.legacyRows(client, context.tenantId, schoolId, contactUniqueId) : []
    ).filter((r) => !ids.includes(r.student.studentId));
    const all = [...others, ...rows];
    if (all.length > SHARED_CONTACT_MAX_MEMBERS) {
      throw new ConflictException({ code: 'CONTACT_TOO_MANY_MEMBERS', message: `A shared contact links at most ${SHARED_CONTACT_MAX_MEMBERS} guardian rows`, meta: { members: all.length } });
    }
    for (const r of rows) {
      const other = (r.student.guardians ?? []).find((g, i) => i !== r.index && (g.contactUniqueId === contactUniqueId || g.contactId === contactUniqueId));
      if (other) throw new BadRequestException({ code: 'CONTACT_MEMBER_REPEATED', message: 'The student already has a guardian row in this shared contact', meta: { studentId: r.student.studentId } });
    }

    const toWrite = rows.filter((r) => r.guardian.contactUniqueId !== contactUniqueId || r.guardian.contactId !== contactUniqueId);
    if (toWrite.length) {
      const now = new Date().toISOString();
      const items = await this.mergeItems(client, context, contactUniqueId, survivor, rows[0].guardian, toWrite, now);
      this.contacts.assertFits(items, contactUniqueId);
      await this.contacts.commit(client, context, items, {
        schoolId,
        action: 'CONTACT_LINKED',
        target: { type: 'Contact', id: contactUniqueId },
        before: { members: all.filter((r) => !toWrite.includes(r)).map(memberRef) },
        after: { members: all.map(memberRef) },
      });
    }
    this.logger.log(`shared contact linked: contactUniqueId=${contactUniqueId} schoolId=${schoolId} rows=${toWrite.length} members=${all.length}`);
    return response(contactUniqueId, schoolId, survivor ?? rows[0].guardian, all, toWrite.length);
  }

  async update(schoolId: string, contactUniqueId: string, dto: UpdateSharedContactDto, context: RequestContext): Promise<SharedContactResponseDto> {
    const { person, rows, updated } = await this.contacts.update(schoolId, contactUniqueId, dto, context);
    return response(contactUniqueId, schoolId, person, rows, updated);
  }

  /**
   * The rows that link `toWrite` to the surviving contact: the contact when
   * new, each row stamped and its association moved, and every contact left
   * with no child merged into the survivor, with its payer families re-pointed.
   */
  private async mergeItems(
    client: DynamoDBDocumentClient, context: RequestContext, contactId: string, survivor: ContactEntity | undefined, seed: Guardian, toWrite: Row[], now: string,
  ): Promise<TransactItem[]> {
    const table = this.dynamoDBClient.getTableName();
    const items: TransactItem[] = [];
    if (!survivor) {
      const contact = createContactEntity(context.tenantId, contactId, personOf(seed), { loginUserId: seed.userId, createdBy: context.userId, now });
      items.push(contactPut(table, contact), ...lookupItems(table, context, contactId, {}, contact, now));
    }
    const moving = new Set<string>();
    // Every linked row projects the surviving person, so a later student edit diffs against the Contact, not stale copies.
    const person = personOf(survivor ?? seed);
    for (const r of toWrite) {
      const stale = CONTACT_PERSON_FIELDS.filter((f) => r.guardian[f] !== undefined && person[f] === undefined);
      items.push(projectionUpdate(table, context, r.student, r.index, { ...person, contactUniqueId: contactId, contactId }, stale, now));
      if (r.guardian.contactId !== contactId) {
        if (r.guardian.contactId) {
          items.push(associationEnd(table, context, r.student.studentId, r.guardian.contactId, now));
          moving.add(r.guardian.contactId);
        }
        items.push(associationPut(table, createStudentContactEntity(context.tenantId, r.student.studentId, r.student.primarySchoolId, contactId, r.guardian, { createdBy: context.userId, now })));
      }
    }
    const movingStudents = new Set(toWrite.map((r) => r.student.studentId));
    const payer = contactToPrimaryContact(survivor ?? seed);
    const families = new Set<string>();
    for (const oldId of moving) {
      const old = await this.contacts.loadContact(client, context.tenantId, oldId);
      if (!old) continue;
      const left = (await this.contacts.associationsOf(client, context.tenantId, oldId)).filter((a) => !movingStudents.has(a.studentId));
      if (left.length) continue;
      items.push(contactTombstone(table, context, old, contactId, now), ...lookupItems(table, context, oldId, old, {}, now));
      for (const family of await this.contacts.familiesPaidBy(client, context.tenantId, oldId, [...movingStudents])) {
        if (families.has(family.familyId)) continue;
        families.add(family.familyId);
        items.push(familyUpdate(table, context, family, { payerContactId: contactId, primaryContact: payer }, now, { payerContactId: oldId }));
      }
    }
    return items;
  }
}

function memberRef(r: Row) {
  return { studentId: r.student.studentId, guardianId: r.guardian.guardianId };
}

function response(contactUniqueId: string, schoolId: string, person: Pick<Guardian, 'firstName' | 'lastName'>, rows: Row[], updated: number): SharedContactResponseDto {
  return {
    contactUniqueId,
    schoolId,
    firstName: person.firstName,
    lastName: person.lastName,
    members: rows.map((r) => ({
      studentId: r.student.studentId,
      guardianId: r.guardian.guardianId,
      relationship: r.guardian.relationship,
      studentFirstName: r.student.firstName,
      studentLastName: r.student.lastName,
    })),
    updated,
  };
}
