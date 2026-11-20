import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { v4 as uuid } from 'uuid';
import { flag } from '@app/common-utils';
import {
  SHARED_CONTACT_MAX_MEMBERS,
  type LinkSharedContactDto,
  type SharedContactResponseDto,
  type UpdateSharedContactDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Guardian, Student } from '../common/entities/student.entity';
import { GuardianDirectoryService } from './guardian-directory';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** A guardian row on one student: the student, the row and its position in `guardians`. */
interface Row { student: Student; guardian: Guardian; index: number }

/**
 * ACAD-6.B02 (#1261.2, ADR-09) — a guardian shared by siblings. The school
 * links guardian rows of different students as one person (Ed-Fi Contact);
 * an edit of the person's own details is then written on every linked row in
 * one transaction, with the audit row (ADR-07). Linking is explicit: nothing
 * here infers a person from a shared phone. Staged behind
 * `acadSharedContacts` (default off) until Platform Core agrees the guardian
 * shape on #926.
 */
@Injectable()
export class SharedContactsService {
  private readonly logger = new Logger(SharedContactsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly directory: GuardianDirectoryService,
  ) {}

  async link(schoolId: string, dto: LinkSharedContactDto, context: RequestContext): Promise<SharedContactResponseDto> {
    await this.gate(schoolId, context);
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
    const contactUniqueId = existing[0] ?? uuid();
    const others = existing[0] ? (await this.rowsOf(client, context.tenantId, schoolId, contactUniqueId)).filter((r) => !ids.includes(r.student.studentId)) : [];
    const all = [...others, ...rows];
    if (all.length > SHARED_CONTACT_MAX_MEMBERS) {
      throw new ConflictException({ code: 'CONTACT_TOO_MANY_MEMBERS', message: `A shared contact links at most ${SHARED_CONTACT_MAX_MEMBERS} guardian rows`, meta: { members: all.length } });
    }
    for (const r of rows) {
      const other = (r.student.guardians ?? []).find((g, i) => i !== r.index && g.contactUniqueId === contactUniqueId);
      if (other) throw new BadRequestException({ code: 'CONTACT_MEMBER_REPEATED', message: 'The student already has a guardian row in this shared contact', meta: { studentId: r.student.studentId } });
    }

    const toWrite = rows.filter((r) => r.guardian.contactUniqueId !== contactUniqueId);
    if (toWrite.length) {
      const now = new Date().toISOString();
      const items = toWrite.map((r) => this.rowUpdate(context, r, now, { contactUniqueId }, []));
      await this.commit(client, context, items, {
        schoolId,
        action: 'CONTACT_LINKED',
        target: { type: 'Contact', id: contactUniqueId },
        before: { members: all.filter((r) => !toWrite.includes(r)).map(memberRef) },
        after: { members: all.map(memberRef) },
      });
    }
    this.logger.log(`shared contact linked: contactUniqueId=${contactUniqueId} schoolId=${schoolId} rows=${toWrite.length} members=${all.length}`);
    return response(contactUniqueId, schoolId, rows[0].guardian, all, toWrite.length);
  }

  async update(schoolId: string, contactUniqueId: string, dto: UpdateSharedContactDto, context: RequestContext): Promise<SharedContactResponseDto> {
    await this.gate(schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await this.rowsOf(client, context.tenantId, schoolId, contactUniqueId);
    if (!rows.length) throw new NotFoundException({ code: 'CONTACT_NOT_FOUND', message: 'No shared contact with this id at the school', meta: { contactUniqueId } });
    // The sign-in email of a guardian with a portal account is identity's (CORE-13.B08 syncs it here).
    if (dto.email !== undefined && rows.some((r) => r.guardian.userId)) {
      throw new ConflictException({ code: 'CONTACT_EMAIL_ACCOUNT_OWNED', message: 'A linked guardian signs in with this email; change it on their account', meta: { contactUniqueId } });
    }
    const set: Record<string, unknown> = {};
    const remove: string[] = [];
    for (const [field, value] of Object.entries(dto)) {
      if (value === undefined) continue;
      if (value === null) remove.push(field);
      else set[field] = value;
    }
    const fields = [...Object.keys(set), ...remove].sort();
    const now = new Date().toISOString();
    await this.commit(client, context, rows.map((r) => this.rowUpdate(context, r, now, set, remove)), {
      schoolId,
      action: 'CONTACT_UPDATED',
      target: { type: 'Contact', id: contactUniqueId },
      before: { fields },
      after: { fields, members: rows.map(memberRef) },
    });
    this.logger.log(`shared contact updated: contactUniqueId=${contactUniqueId} schoolId=${schoolId} rows=${rows.length} fields=${fields.join(',')}`);
    const first = { ...rows[0].guardian, ...set } as Guardian;
    return response(contactUniqueId, schoolId, first, rows, rows.length);
  }

  private async gate(schoolId: string, context: RequestContext): Promise<void> {
    if (!['on', 'enforce'].includes((await flag('academics', 'acadSharedContacts')) ?? 'off')) {
      throw new ConflictException({ code: 'SHARED_CONTACTS_DISABLED', message: 'Shared guardians are not turned on for this tenant', meta: { flag: 'acadSharedContacts' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'SHARED_CONTACT_SCHOOL_ONLY', message: 'Shared guardians are managed school-wide', meta: { schoolId } });
    }
  }

  /** Every guardian row at the school linked to the contact. */
  private async rowsOf(client: DynamoDBDocumentClient, tenantId: string, schoolId: string, contactUniqueId: string): Promise<Row[]> {
    const rows: Row[] = [];
    for (const student of await this.directory.roster(client, tenantId, schoolId)) {
      if (student.mergedIntoStudentId) continue;
      (student.guardians ?? []).forEach((guardian, index) => {
        if (guardian.contactUniqueId === contactUniqueId) rows.push({ student, guardian, index });
      });
    }
    return rows;
  }

  /** One guardian row's update, bound to the student version read and to the row still being at that position. */
  private rowUpdate(context: RequestContext, r: Row, now: string, set: Record<string, unknown>, remove: string[]): TransactItem {
    const names: Record<string, string> = { '#version': 'version' };
    const values: Record<string, unknown> = { ':now': now, ':by': context.userId, ':one': 1, ':zero': 0, ':v': r.student.version ?? 0, ':gid': r.guardian.guardianId };
    const path = (field: string) => {
      names[`#f_${field}`] = field;
      return `guardians[${r.index}].#f_${field}`;
    };
    const sets = Object.entries(set).map(([field, value]) => {
      values[`:f_${field}`] = value;
      return `${path(field)} = :f_${field}`;
    });
    const removes = remove.map(path);
    return {
      Update: {
        TableName: this.dynamoDBClient.getTableName(),
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(r.student.studentId) },
        UpdateExpression: `SET ${[...sets, 'updatedAt = :now', 'updatedBy = :by', '#version = if_not_exists(#version, :zero) + :one'].join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
        ConditionExpression: `(attribute_not_exists(#version) OR #version = :v) AND guardians[${r.index}].guardianId = :gid`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      },
    };
  }

  private async commit(client: DynamoDBDocumentClient, context: RequestContext, items: TransactItem[], event: Parameters<AcademicAuditService['commit']>[3][number]): Promise<void> {
    try {
      await this.audit.commit(client, context, items, [event]);
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'STUDENT_CHANGED', message: 'A linked student record changed meanwhile; read it again and retry', meta: { contactUniqueId: event.target.id } });
      }
      throw error;
    }
  }
}

function memberRef(r: Row) {
  return { studentId: r.student.studentId, guardianId: r.guardian.guardianId };
}

function response(contactUniqueId: string, schoolId: string, person: Guardian, rows: Row[], updated: number): SharedContactResponseDto {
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
