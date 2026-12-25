import { Injectable } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { Leave, LeaveKeyBuilder } from '../common/entities/leave.entity';
import { StaffAssignment, StaffAssignmentKeyBuilder } from '../common/entities/staff-assignment.entity';
import { decodeKey, DynamoKey } from '@app/common-utils';

/**
 * Leave is filed once, under the staff member's primary school. Someone who
 * also works at another school is away there too, so that school needs their
 * approved leave.
 */
@Injectable()
export class VisitingStaffLeave {
  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  /** Approved leave overlapping `from`..`to`, filed elsewhere, of staff with an active non-primary assignment at the school. */
  async approvedElsewhere(
    client: DynamoDBDocumentClient,
    tenantId: string,
    schoolId: string,
    range: { from: string; to: string },
  ): Promise<Leave[]> {
    const staffIds = await this.visitingStaffIds(client, tenantId, schoolId);
    const perStaff = await Promise.all(staffIds.map((id) => this.approvedLeave(client, tenantId, id, range)));
    return perStaff.flat().filter((l) => l.schoolId !== schoolId);
  }

  private async visitingStaffIds(client: DynamoDBDocumentClient, tenantId: string, schoolId: string): Promise<string[]> {
    const ids = new Set<string>();
    let startKey: DynamoKey | undefined;
    do {
      const page = await this.dynamoDBClient.queryGSI<StaffAssignment>(
        client, 'GSI1', StaffAssignmentKeyBuilder.schoolLookup(tenantId, schoolId), 'ASSIGN#', 'begins_with',
        'entityType = :entityType', { ':entityType': 'STAFF_ASSIGNMENT' }, undefined, 500, startKey,
      );
      for (const a of page.items) if (a.assignmentStatus === 'active' && !a.isPrimary) ids.add(a.staffId);
      startKey = decodeKey(page.lastEvaluatedKey);
    } while (startKey);
    return [...ids];
  }

  private async approvedLeave(
    client: DynamoDBDocumentClient,
    tenantId: string,
    staffId: string,
    range: { from: string; to: string },
  ): Promise<Leave[]> {
    const items: Leave[] = [];
    let startKey: DynamoKey | undefined;
    do {
      const page = await this.dynamoDBClient.query<Leave>(
        client, tenantId, LeaveKeyBuilder.leavesPrefix(staffId),
        'entityType = :entityType AND startDate <= :to AND endDate >= :from AND #status = :status',
        { ':entityType': 'LEAVE', ':from': range.from, ':to': range.to, ':status': 'approved' },
        { '#status': 'status' }, undefined, startKey,
      );
      items.push(...page.items);
      startKey = decodeKey(page.lastEvaluatedKey);
    } while (startKey);
    return items;
  }
}
