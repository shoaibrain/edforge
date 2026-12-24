import type { Logger } from '@nestjs/common';
import { decodeKey, queryEveryPage, recordCoreMetric, type AcademicAuditEvent } from '@app/common-utils';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { sectionEnrollmentKey, type SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { SECTION_OPEN } from '../common/section-state';
import type { AcademicAuditService } from '../common/services/academic-audit.service';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';

export type TransactItem = NonNullable<Parameters<DynamoDBClientService['transactWrite']>[1]>[number];

const EXIT_END_ATTEMPTS = 3;

export interface SectionAssociationEnd { endDate: string; reason: string; now: string; lock?: boolean; endedBeforeBegin?: boolean }

/**
 * The two writes that end a StudentSectionAssociation (ACAD-3.B04, ADR-11):
 * the association, with its reason and last day, and the section's counter.
 * A drop, a move and a school exit's cascade all end one this way.
 */
export function endSectionAssociationItems(
  tableName: string,
  context: Pick<RequestContext, 'tenantId' | 'userId'>,
  schoolId: string,
  sectionId: string,
  studentId: string,
  end: SectionAssociationEnd,
): TransactItem[] {
  return [
    {
      Update: {
        TableName: tableName,
        Key: { tenantId: context.tenantId, entityKey: sectionEnrollmentKey(schoolId, sectionId, studentId) },
        UpdateExpression: 'SET isActive = :isActive, droppedAt = :droppedAt, droppedBy = :droppedBy, dropReason = :dropReason, endDate = :endDate, updatedAt = :updatedAt, updatedBy = :updatedBy'
          + (end.endedBeforeBegin ? ', endedBeforeBegin = :true' : ''),
        ConditionExpression: 'isActive = :true',
        ExpressionAttributeValues: {
          ':isActive': false,
          ':droppedAt': end.now,
          ':droppedBy': context.userId,
          ':dropReason': end.reason,
          ':endDate': end.endDate,
          ':updatedAt': end.now,
          ':updatedBy': context.userId,
          ':true': true,
        },
      },
    },
    {
      Update: {
        TableName: tableName,
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.section(schoolId, sectionId) },
        UpdateExpression: 'SET currentEnrollment = currentEnrollment - :dec, updatedAt = :updatedAt',
        ConditionExpression: `currentEnrollment > :zero${end.lock ? ` AND ${SECTION_OPEN.condition}` : ''}`,
        ...(end.lock && { ExpressionAttributeNames: { ...SECTION_OPEN.names } }),
        ExpressionAttributeValues: { ':dec': 1, ':updatedAt': end.now, ':zero': 0, ...(end.lock && SECTION_OPEN.values) },
      },
    },
  ];
}

/**
 * A school exit ends the student's classroom memberships at that school for
 * the year the way a drop does (ACAD-3.B04): each still-active
 * StudentSectionAssociation gets its last day and the section's counter
 * drops, with its audit row, in one transaction per membership. One ended
 * meanwhile keeps its own end, so a re-run changes nothing. It runs after
 * the exit has committed, so a failure is logged, counted and returned in
 * `failed`, for the caller to answer that the exit is not finished.
 * Withdraw, transfer, no-show and promotion's withdrawn and transferred_out
 * all end classrooms through it.
 */
export async function endStudentSectionAssociations(
  deps: { dynamoDBClient: DynamoDBClientService; audit: () => Pick<AcademicAuditService, 'commit'>; logger: Pick<Logger, 'log' | 'error'> },
  client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
  context: RequestContext,
  schoolId: string,
  studentId: string,
  academicYearId: string,
  exitDate: string,
  reason: string,
): Promise<{ ended: number; failed: number }> {
  const { dynamoDBClient, logger } = deps;
  let memberships: SectionEnrollment[];
  try {
    // gsi2pk is the bare student id, shared across tenants (CORE-1.B07).
    memberships = await queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
      const page = await dynamoDBClient.queryGSI<SectionEnrollment>(
        client, 'GSI2', studentId, `SEC_ENROLL#${academicYearId}#`, 'begins_with',
        'isActive = :isActive AND tenantId = :tenantId AND schoolId = :schoolId',
        { ':isActive': true, ':tenantId': context.tenantId, ':schoolId': schoolId },
        undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  } catch (err) {
    logger.error({ action: 'exit_cascade.read_failed', error: err instanceof Error ? err.message : String(err) });
    recordCoreMetric('AcadExitCascadeFailed', { Service: 'academics', step: 'read' });
    return { ended: 0, failed: 1 };
  }

  const table = dynamoDBClient.getTableName();
  const now = new Date().toISOString();
  const codes = (err: unknown) => ((err as { name?: string })?.name === 'TransactionCanceledException'
    ? (err as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons ?? [] : []).map((r) => r.Code);
  let ended = 0;
  let failed = 0;
  for (const m of memberships) {
    const began = (m.beginDate ?? m.enrolledAt)?.slice(0, 10);
    // The student left the school before joining this classroom: endDate stays on or after the begin date, and the row covers no day.
    const endedBeforeBegin = !!began && began > exitDate;
    const endDate = endedBeforeBegin ? began! : exitDate;
    const [association, counter] = endSectionAssociationItems(table, context, m.schoolId, m.sectionId, studentId, { endDate, reason, now, endedBeforeBegin });
    const event: AcademicAuditEvent = {
      schoolId: m.schoolId,
      action: 'SECTION_STUDENT_DROPPED',
      target: { type: 'StudentSectionAssociation', id: m.entityKey },
      before: { isActive: true },
      after: { isActive: false, endDate, dropReason: reason, ...(endedBeforeBegin && { endedBeforeBegin }) },
      reason,
    };
    // Another write to the same classroom's counter can cancel the transaction, so it is tried again.
    let writes = [association, counter];
    for (let attempt = 1; ; attempt++) {
      try {
        await deps.audit().commit(client, context, writes, [event]);
        ended++;
        break;
      } catch (err) {
        const cancelled = codes(err);
        if (cancelled[0] === 'ConditionalCheckFailed') break;
        // A counter already at zero has drifted (SECTION_COUNTER_DRIFT repairs it); the membership still ends.
        if (writes.length === 2 && cancelled[1] === 'ConditionalCheckFailed') {
          writes = [association];
          continue;
        }
        if (attempt < EXIT_END_ATTEMPTS) continue;
        logger.error({ action: 'exit_cascade.end_failed', error: err instanceof Error ? err.message : String(err) });
        recordCoreMetric('AcadExitCascadeFailed', { Service: 'academics', step: 'end' });
        failed++;
        break;
      }
    }
  }
  if (ended > 0) logger.log(`Ended ${ended} section association(s) for student ${studentId}`);
  return { ended, failed };
}
