import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { accessLockKey } from '@app/auth';
import { REVIEW_ACCESS_MAX_DAYS, type EndReviewAccessDto, type GrantReviewAccessDto, type ReviewAccessResponseDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { queryEveryPage } from '../common/services/query-pages';
import { PeopleAuditService, roleAuditSnapshot, roleAuditTarget } from '../common/services/people-audit.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext, type SchoolRole } from '../common/entities/base.entity';
import type { PermissionOverride, RoleAssignment } from '../common/entities/role-assignment.entity';

/** The roles a review reads under: everything a principal and an accountant read. */
export const REVIEW_ROLES: readonly SchoolRole[] = ['Principal', 'Accountant'];

/** Care records a review never reads, whatever its roles allow: denied on the row, so every permission check refuses them. */
export const REVIEW_DENIED: readonly PermissionOverride[] = [
  ...(['view', 'create', 'edit', 'delete', 'manage'] as const).map((action) => ({ resource: 'health-records', action, effect: 'deny' as const })),
  ...(['view', 'create', 'edit', 'manage'] as const).map((action) => ({ resource: 'incidents', action, effect: 'deny' as const })),
];

export interface AccessLock {
  tenantId: string;
  entityKey: string;
  entityType: 'ACCESS_LOCK';
  userId: string;
  mode: 'read-only';
  lockedAt: string;
  lockedBy: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * #2395 — review access: a dedicated account that reads one school as its
 * principal and accountant would, for a set time, and can never write.
 *
 * Two rows: the account's lock (`USER#{id}#ACCESS_LOCK`, read by every
 * service's ReadOnlyAccessGuard, which refuses the account's writes on every
 * route) and its role row at the school (Principal + Accountant, `readOnly`,
 * always with `expiresAt`, so reads stop when it runs out). The lock is
 * written first and never removed: ending a grant only deactivates the role
 * row. Only a TenantAdmin grants or ends it (route guard).
 */
@Injectable()
export class ReviewAccessService {
  private readonly logger = new Logger(ReviewAccessService.name);
  private readonly peopleAudit: PeopleAuditService;
  /** The clock; replaced in tests. */
  now: () => Date = () => new Date();

  constructor(private readonly dynamoDBClient: DynamoDBClientService) {
    this.peopleAudit = new PeopleAuditService(dynamoDBClient);
  }

  async grant(userId: string, dto: GrantReviewAccessDto, context: RequestContext): Promise<ReviewAccessResponseDto> {
    if (userId === context.userId) throw new ForbiddenException({ code: 'REVIEW_SELF', message: 'You cannot give review access to yourself' });
    const now = this.now();
    const ends = new Date(dto.expiresAt);
    if (!(ends.getTime() > now.getTime())) throw new BadRequestException({ code: 'REVIEW_EXPIRY_PAST', message: 'The end time must be in the future' });
    if (ends.getTime() - now.getTime() > REVIEW_ACCESS_MAX_DAYS * DAY_MS) {
      throw new BadRequestException({ code: 'REVIEW_EXPIRY_TOO_LONG', message: `Review access can run at most ${REVIEW_ACCESS_MAX_DAYS} days` });
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const user = await this.dynamoDBClient.getItem<{ globalRole?: string }>(client, context.tenantId, EntityKeyBuilder.user(userId));
    if (!user) throw new NotFoundException('User not found');
    // A TenantAdmin passes every permission check, so it could never be held to view-only by role.
    if (user.globalRole === 'TenantAdmin') {
      throw new ConflictException({ code: 'REVIEW_ADMIN_ACCOUNT', message: 'An organization admin cannot hold review access. Use a separate account.' });
    }
    const school = await this.dynamoDBClient.getItem(client, context.tenantId, EntityKeyBuilder.school(dto.schoolId));
    if (!school) throw new NotFoundException('School not found');

    // A dedicated account: any role row it holds that is not a review grant refuses the grant.
    const rows = await this.roleRows(userId, context);
    const other = rows.find((r) => r.readOnly !== true);
    if (other) {
      throw new ConflictException({ code: 'REVIEW_ACCOUNT_NOT_DEDICATED', message: 'This account holds other roles. Review access needs an account of its own.' });
    }

    const at = now.toISOString();
    const existingLock = await this.dynamoDBClient.getItem<AccessLock>(client, context.tenantId, accessLockKey(userId));
    if (!existingLock) {
      const lock: AccessLock = {
        tenantId: context.tenantId,
        entityKey: accessLockKey(userId),
        entityType: 'ACCESS_LOCK',
        userId,
        mode: 'read-only',
        lockedAt: at,
        lockedBy: context.userId,
      };
      await this.dynamoDBClient.putItem(client, lock, 'attribute_not_exists(entityKey)');
    }

    const before = rows.find((r) => r.schoolId === dto.schoolId);
    const row: RoleAssignment = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.roleAssignment(userId, dto.schoolId),
      entityType: 'ROLE_ASSIGNMENT',
      userId,
      schoolId: dto.schoolId,
      role: REVIEW_ROLES[0],
      roles: [...REVIEW_ROLES],
      grants: REVIEW_ROLES.map((role) => ({ role, source: 'admin' as const, grantedBy: context.userId, grantedAt: at })),
      readOnly: true,
      permissionOverrides: [...REVIEW_DENIED],
      assignedAt: at,
      assignedBy: context.userId,
      expiresAt: ends.toISOString(),
      isActive: true,
      gsi3pk: GSIKeyBuilder.schoolUsers(context.tenantId, dto.schoolId),
      gsi3sk: GSIKeyBuilder.schoolReviewer(userId),
      createdAt: before?.createdAt ?? at,
      createdBy: before?.createdBy ?? context.userId,
      updatedAt: at,
      updatedBy: context.userId,
      version: (before?.version ?? 0) + 1,
    };
    await this.dynamoDBClient.putItem(client, row);

    this.logger.log(`AUDIT ${JSON.stringify({ audit: { action: 'REVIEW_ACCESS_GRANTED', actor: context.userId, tenantId: context.tenantId, target: userId, schoolId: dto.schoolId, expiresAt: row.expiresAt, at } })}`);
    await this.peopleAudit.record(context, {
      action: 'REVIEW_ACCESS_GRANTED',
      ...roleAuditTarget(userId, dto.schoolId),
      ...(before && { before: roleAuditSnapshot(before) }),
      after: roleAuditSnapshot(row),
      reason: dto.reason,
    });
    return this.get(userId, context);
  }

  async end(userId: string, schoolId: string, dto: EndReviewAccessDto, context: RequestContext): Promise<ReviewAccessResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const row = await this.dynamoDBClient.getItem<RoleAssignment>(client, context.tenantId, EntityKeyBuilder.roleAssignment(userId, schoolId));
    if (!row || row.readOnly !== true) throw new NotFoundException('No review access at this school');
    if (row.isActive) {
      const at = this.now().toISOString();
      const ended = await this.dynamoDBClient.updateItem<RoleAssignment>(
        client,
        context.tenantId,
        row.entityKey,
        'SET isActive = :f, deactivatedAt = :at, deactivatedBy = :by, deactivationReason = :why, updatedAt = :at, updatedBy = :by, #version = #version + :inc',
        { ':f': false, ':at': at, ':by': context.userId, ':why': dto.reason, ':inc': 1, ':t': true },
        'readOnly = :t',
        { '#version': 'version' },
      );
      this.logger.log(`AUDIT ${JSON.stringify({ audit: { action: 'REVIEW_ACCESS_ENDED', actor: context.userId, tenantId: context.tenantId, target: userId, schoolId, at } })}`);
      await this.peopleAudit.record(context, {
        action: 'REVIEW_ACCESS_ENDED',
        ...roleAuditTarget(userId, schoolId),
        before: roleAuditSnapshot(row),
        after: roleAuditSnapshot(ended),
        reason: dto.reason,
      });
    }
    return this.get(userId, context);
  }

  async get(userId: string, context: RequestContext): Promise<ReviewAccessResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [lock, rows] = await Promise.all([
      this.dynamoDBClient.getItem<AccessLock>(client, context.tenantId, accessLockKey(userId)),
      this.roleRows(userId, context),
    ]);
    const now = this.now().getTime();
    return {
      userId,
      readOnly: lock?.mode === 'read-only',
      grants: rows.filter((r) => r.readOnly === true).map((r) => ({
        schoolId: r.schoolId,
        ...(r.expiresAt && { expiresAt: r.expiresAt }),
        active: r.isActive && (!r.expiresAt || new Date(r.expiresAt).getTime() > now),
      })),
    };
  }

  private async roleRows(userId: string, context: RequestContext): Promise<RoleAssignment[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    return queryEveryPage<RoleAssignment>(
      this.dynamoDBClient, client, context.tenantId, `USER#${userId}#ROLE#`, 'entityType = :type', { ':type': 'ROLE_ASSIGNMENT' },
    );
  }
}
