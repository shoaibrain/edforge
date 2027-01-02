import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type { StudentMergeDto, StudentMergeResultDto } from '@aibrains/shared-types';
import { decodeKey, queryEveryPage, versionConflictOr, versionGuardIfOn, withGuard, academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { createStudentContactEntity } from '../common/entities/contact.entity';
import { matchStudent, guardianPhonesOf } from './student-matching';
import { mentions, mergeGuardians, mergeNotes, mergeRecordAccessBlocks, rewriteForMerge } from './student-merge';
import { associationEnd } from './contacts/contact-rows';
import { transferCertificateClaimKey } from '../enrollment/transfer-certificate';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
type Row = Record<string, unknown> & { tenantId: string; entityKey: string; entityType?: string };

/** A moved row's write holds only while the row still carries the updatedAt and version it was read with. */
function unchangedSince(row: Row): { ConditionExpression: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Record<string, unknown> } {
  const terms = ['attribute_exists(entityKey)'];
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  for (const [attr, alias] of [['updatedAt', '#movedUpdatedAt'], ['version', '#movedVersion']] as const) {
    names[alias] = attr;
    if (row[attr] === undefined) {
      terms.push(`attribute_not_exists(${alias})`);
    } else {
      terms.push(`${alias} = :${alias.slice(1)}`);
      values[`:${alias.slice(1)}`] = row[attr];
    }
  }
  return { ConditionExpression: terms.join(' AND '), ExpressionAttributeNames: names, ...(Object.keys(values).length && { ExpressionAttributeValues: values }) };
}

/** The merge holds only while the record is the version whose guardians and notes were read. */
function atVersion(version: number | undefined): { condition: string; values: Record<string, number> } {
  return version === undefined
    ? { condition: 'attribute_not_exists(#version)', values: {} }
    : { condition: '#version = :readVersion', values: { ':readVersion': version } };
}

/** DynamoDB's transaction limit, less the two student updates and the audit row. */
const MAX_MOVED_ROWS = Math.floor((100 - 3) / 2);
const LEFT = new Set(['withdrawn', 'transferred', 'graduated', 'inactive']);
const CURRENT = new Set(['active', 'pending', 'suspended']);

/**
 * ACAD-5.B06 (#1258.4, ADR-07, ADR-08) — merge a duplicate student record
 * into the one that survives, in one audited transaction.
 *
 * Moved: every row found under the duplicate's student indexes — its
 * StudentSchoolAssociations, section memberships, grades, school and section
 * attendance, exam scores and family membership — plus the result cards of
 * its associations, its documents (the file stays where it was uploaded) and
 * the transfer-certificate numbers it holds. Guardians the survivor lacks are added (no portal link;
 * provision again). The duplicate stays as an `inactive` record pointing to
 * the survivor (`mergedIntoStudentId`), so nothing that still names it is
 * left dangling. Refused when the two are not a likely match under the
 * 5.B05 rule, when a moved row would land on one the survivor already has
 * (for example both enrolled in the same school year), or when the move
 * exceeds one transaction. Staged behind `acadStudentMerge` (default off);
 * `dryRun` reports what would move whatever the flag.
 */
@Injectable()
export class StudentMergeService {
  private readonly logger = new Logger(StudentMergeService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
  ) {}

  async merge(survivorId: string, dto: StudentMergeDto, context: RequestContext): Promise<StudentMergeResultDto> {
    const { schoolId, duplicateStudentId: duplicateId } = dto;
    const enabled = await academicFlagOn('acadStudentMerge', context.tenantId);
    if (!dto.dryRun && !enabled) {
      throw new ConflictException({ code: 'STUDENT_MERGE_DISABLED', message: 'Merging student records is not turned on for this tenant; a dry run is allowed', meta: { flag: 'acadStudentMerge' } });
    }
    if (survivorId === duplicateId) {
      throw new BadRequestException({ code: 'MERGE_SAME_STUDENT', message: 'A record cannot be merged into itself', meta: { studentId: survivorId } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'MERGE_SCHOOL_ONLY', message: 'Records are merged by school-wide staff', meta: { schoolId } });
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [survivor, duplicate] = await Promise.all([survivorId, duplicateId].map((id) =>
      this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(id))));
    for (const [id, s] of [[survivorId, survivor], [duplicateId, duplicate]] as const) {
      if (!s) throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'Student not found', meta: { studentId: id } });
      if (s.primarySchoolId !== schoolId) {
        throw new ForbiddenException({ code: 'STUDENT_OTHER_SCHOOL', message: 'Both records must belong to this school', meta: { studentId: id } });
      }
      if (s.mergedIntoStudentId) {
        throw new ConflictException({ code: 'STUDENT_ALREADY_MERGED', message: 'This record was already merged', meta: { studentId: id, mergedIntoStudentId: s.mergedIntoStudentId } });
      }
    }
    const match = matchStudent({ firstName: duplicate!.firstName, lastName: duplicate!.lastName, dateOfBirth: duplicate!.dateOfBirth, guardianPhones: guardianPhonesOf(duplicate!) }, survivor!);
    if (!match || match.confidence === 'low') {
      throw new ConflictException({
        code: 'MERGE_NOT_A_MATCH',
        message: 'The two records are not a likely match (name and date of birth, or name and guardian phone); correct them first',
        meta: { survivorStudentId: survivorId, duplicateStudentId: duplicateId, confidence: match?.confidence ?? null },
      });
    }

    const name = `${survivor!.firstName} ${survivor!.lastName}`.trim();
    const rows = await this.rowsOf(client, context.tenantId, duplicateId);
    const survivorFamilies = new Set((await this.rowsOf(client, context.tenantId, survivorId))
      .filter((r) => r.entityType === 'FAMILY_MEMBER').map((r) => r.familyId as string));
    const moves: Array<{ from: Row; to?: Row }> = [];
    const conflicts: Record<string, number> = {};
    for (const row of rows) {
      if (row.entityType === 'FAMILY_MEMBER' && survivorFamilies.size) {
        // Already in that family: the duplicate's link just goes. In another one: two families.
        if (survivorFamilies.has(row.familyId as string)) moves.push({ from: row });
        else conflicts.FAMILY_MEMBER = (conflicts.FAMILY_MEMBER ?? 0) + 1;
        continue;
      }
      const to = rewriteForMerge(row, duplicateId, survivorId, name);
      if (to.entityKey !== row.entityKey && await this.dynamoDBClient.getItem<Row>(client, context.tenantId, to.entityKey)) {
        const type = row.entityType ?? 'UNKNOWN';
        conflicts[type] = (conflicts[type] ?? 0) + 1;
        continue;
      }
      moves.push({ from: row, to });
    }
    if (Object.keys(conflicts).length) {
      throw new ConflictException({
        code: 'MERGE_CONFLICT',
        message: 'Some of the duplicate\'s rows would land on rows the survivor already has (for example both enrolled in the same school year, or in different families); resolve them first',
        meta: { conflicts },
      });
    }
    if (moves.length > MAX_MOVED_ROWS) {
      throw new ConflictException({ code: 'MERGE_TOO_LARGE', message: `The duplicate has ${moves.length} rows to move; one merge moves at most ${MAX_MOVED_ROWS}`, meta: { rows: moves.length, max: MAX_MOVED_ROWS } });
    }

    const moved: Record<string, number> = {};
    for (const { from } of moves) moved[from.entityType ?? 'UNKNOWN'] = (moved[from.entityType ?? 'UNKNOWN'] ?? 0) + 1;
    const { guardians, added, combined } = mergeGuardians(survivor!.guardians, duplicate!.guardians);
    const notes = mergeNotes(survivor!.notes, duplicate!.notes);
    const recordAccessBlocks = mergeRecordAccessBlocks(survivor!, duplicate!, guardians);
    const takeOver = LEFT.has(survivor!.status) && CURRENT.has(duplicate!.status);
    const survivorStatus = takeOver ? duplicate!.status : survivor!.status;
    const result: StudentMergeResultDto = { survivorStudentId: survivorId, duplicateStudentId: duplicateId, dryRun: !!dto.dryRun, moved, guardiansAdded: added, survivorStatus };
    if (dto.dryRun) return result;

    const now = new Date().toISOString();
    const table = this.dynamoDBClient.getTableName();
    const items: TransactItem[] = [];
    for (const move of moves) {
      // The index copy may lag: rewrite from the stored row, and only if it is still the one read.
      const from = await this.dynamoDBClient.getItem<Row>(client, context.tenantId, move.from.entityKey, true);
      if (!from || !mentions(from, duplicateId)) throw this.changed(survivorId, duplicateId);
      const to = move.to && rewriteForMerge(from, duplicateId, survivorId, name);
      const unchanged = unchangedSince(from);
      if (!to) {
        items.push({ Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: from.entityKey }, ...unchanged } });
      } else if (to.entityKey === from.entityKey) {
        items.push({ Put: { TableName: table, Item: to, ...unchanged } });
      } else {
        items.push({ Put: { TableName: table, Item: to, ConditionExpression: 'attribute_not_exists(entityKey)' } });
        items.push({ Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: from.entityKey }, ...unchanged } });
      }
    }
    const survivorGuard = await versionGuardIfOn('academics', survivor);
    const duplicateGuard = await versionGuardIfOn('academics', duplicate);
    const survivorRead = atVersion(survivor!.version);
    const duplicateRead = atVersion(duplicate!.version);
    const survivorAt = items.length;
    items.push({
      Update: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(survivorId) },
        UpdateExpression: `SET guardians = :g, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc${notes ? ', notes = :notes' : ''}${recordAccessBlocks ? ', recordAccessBlocks = :blocks' : ''}${takeOver ? ', #status = :status, currentGradeLevel = :grade, enrollmentDate = :entry REMOVE withdrawalDate' : ''}`,
        ConditionExpression: withGuard(`attribute_not_exists(mergedIntoStudentId) AND ${survivorRead.condition}`, survivorGuard),
        ExpressionAttributeNames: { '#version': 'version', ...(takeOver && { '#status': 'status' }) },
        ExpressionAttributeValues: {
          ':g': guardians, ':now': now, ':by': context.userId, ':zero': 0, ':inc': 1, ...survivorRead.values, ...survivorGuard?.values,
          ...(notes && { ':notes': notes }),
          ...(recordAccessBlocks && { ':blocks': recordAccessBlocks }),
          ...(takeOver && { ':status': duplicate!.status, ':grade': duplicate!.currentGradeLevel, ':entry': duplicate!.enrollmentDate ?? now.slice(0, 10) }),
        },
      },
    });
    items.push({
      Update: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(duplicateId) },
        UpdateExpression: 'SET #status = :inactive, mergedIntoStudentId = :survivor, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc',
        ConditionExpression: withGuard(`#status = :observed AND attribute_not_exists(mergedIntoStudentId) AND ${duplicateRead.condition}`, duplicateGuard),
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
        ExpressionAttributeValues: {
          ':inactive': 'inactive', ':survivor': survivorId, ':now': now, ':by': context.userId, ':observed': duplicate!.status, ':zero': 0, ':inc': 1,
          ...duplicateRead.values,
          ...duplicateGuard?.values,
        },
      },
    });
    // A changed row is also written to the survivor's association with that Contact, where one exists.
    for (const g of combined) {
      if (!g.contactId) continue;
      const key = EntityKeyBuilder.studentContact(survivorId, g.contactId);
      if (!(await this.dynamoDBClient.getItem<Row>(client, context.tenantId, key, true))) continue;
      items.push({
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: key },
          UpdateExpression: 'SET canPickup = :pickup, contactRestricted = :restricted, updatedAt = :now, updatedBy = :by',
          ConditionExpression: 'attribute_exists(entityKey)',
          ExpressionAttributeValues: { ':pickup': g.canPickup !== false, ':restricted': !!g.contactRestricted, ':now': now, ':by': context.userId },
        },
      });
    }
    // #1625 — the duplicate's associations end with its record.
    for (const contactId of new Set((duplicate!.guardians ?? []).map((g) => g.contactId).filter((c): c is string => !!c))) {
      const association = await this.dynamoDBClient.getItem<Row>(client, context.tenantId, EntityKeyBuilder.studentContact(duplicateId, contactId), true);
      if (association && association.isActive !== false) items.push(associationEnd(table, context, duplicateId, contactId, now));
    }
    // #1625 — a carried guardian's Contact gets an association on the survivor.
    const survivorContacts = new Set((survivor!.guardians ?? []).map((g) => g.contactId).filter(Boolean));
    for (const g of guardians.slice((survivor!.guardians ?? []).length)) {
      if (!g.contactId || survivorContacts.has(g.contactId)) continue;
      items.push({ Put: { TableName: table, Item: createStudentContactEntity(context.tenantId, survivorId, survivor!.primarySchoolId, g.contactId, g, { createdBy: context.userId, now }) } });
      survivorContacts.add(g.contactId);
    }

    try {
      await this.audit.commit(client, context, items, [{
        schoolId,
        action: 'STUDENT_MERGED',
        target: { type: 'Student', id: survivorId },
        before: { duplicateStatus: duplicate!.status, status: survivor!.status },
        after: { mergedStudentId: duplicateId, duplicateStatus: 'inactive', status: survivorStatus, moved, guardiansAdded: added },
        ...(dto.reason && { reason: dto.reason }),
        mutationId: `merge:${duplicateId}:${survivorId}`,
      }]);
    } catch (error) {
      const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
      for (const [at, guard] of [[survivorAt, survivorGuard], [survivorAt + 1, duplicateGuard]] as const) {
        if (guard && reasons?.[at]?.Code === 'ConditionalCheckFailed') versionConflictOr(error, guard, at);
      }
      if ((error as { name?: string }).name === 'TransactionCanceledException') throw this.changed(survivorId, duplicateId);
      throw error;
    }
    this.logger.log(`merge: survivor=${survivorId} duplicate=${duplicateId} rows=${moves.length} guardiansAdded=${added}`);
    return result;
  }

  private changed(survivorId: string, duplicateId: string): ConflictException {
    return new ConflictException({ code: 'MERGE_CHANGED', message: 'One of the records changed while merging; read them again and retry', meta: { survivorStudentId: survivorId, duplicateStudentId: duplicateId } });
  }

  /**
   * Every row of this tenant that names the duplicate, found under its
   * student indexes: the bare id (associations, section memberships, grades,
   * family membership), `student#id` (exam scores) and the attendance key,
   * then the result cards of each association. Its documents and the TC
   * numbers its associations claim carry no student index and are read from
   * the base table.
   */
  private async rowsOf(client: DynamoDBDocumentClient, tenantId: string, studentId: string): Promise<Row[]> {
    const read = (pk: string) => queryEveryPage<Row>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<Row>(client, 'GSI2', pk, undefined, 'eq', 'tenantId = :tenantId', { ':tenantId': tenantId }, undefined, pageSize, true, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const byKey = new Map<string, Row>();
    for (const pk of [studentId, `student#${studentId}`, GSIKeyBuilder.attendanceStudent(tenantId, studentId)]) {
      for (const row of await read(pk)) byKey.set(row.entityKey, row);
    }
    const enrollments = [...byKey.values()].filter((r) => r.entityType === 'ENROLLMENT');
    for (const { enrollmentId } of enrollments) {
      for (const row of await read(`enrollment#${enrollmentId as string}`)) byKey.set(row.entityKey, row);
    }
    for (const row of await queryEveryPage<Row>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.query<Row>(client, tenantId, EntityKeyBuilder.studentDocumentPrefix(studentId), undefined, undefined, undefined, pageSize, startKey, true);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    })) byKey.set(row.entityKey, row);
    for (const e of enrollments) {
      if (typeof e.transferCertificateNumber !== 'string' || typeof e.schoolId !== 'string') continue;
      const claim = await this.dynamoDBClient.getItem<Row>(client, tenantId, transferCertificateClaimKey(e.schoolId, e.transferCertificateNumber), true);
      if (claim?.studentId === studentId) byKey.set(claim.entityKey, claim);
    }
    return [...byKey.values()].filter((r) => r.tenantId === tenantId && mentions(r, studentId));
  }
}
