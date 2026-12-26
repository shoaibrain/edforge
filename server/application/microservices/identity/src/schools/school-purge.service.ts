import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { BatchWriteCommand, DynamoDBDocumentClient, QueryCommand, QueryCommandInput } from '@aws-sdk/lib-dynamodb';
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import type { SchoolPurgeCounts, SchoolPurgeResponseDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { TenantObjectStorageService } from '../common/services/tenant-object-storage.service';
import { RequestContext } from '../common/entities/base.entity';

/** Every academics sort-key type that is keyed `<TYPE>#{schoolId}…` (academics EntityKeyBuilder and module key helpers). */
export const ACADEMICS_SCHOOL_PREFIXES = [
  'ABSENCE_TEMPLATE', 'ADMIT_PRINT', 'ATTDAYSHEET', 'BOARD_EXAM', 'CLASS', 'CLASSROOM', 'CLASSWORK', 'CLASSWORK_TOPIC', 'CONTENT_STANDARD', 'COURSE',
  'CURRICULUM_SETTINGS', 'ENROLLMENT', 'EXAM', 'EXT_EXAM_REG', 'EXT_EXAM_REG_LOCK', 'GRADEPOLICY', 'GRADEPOLICYDEFAULT',
  'IMPORT_MAPPING', 'INCIDENT', 'INCIDENT_NOTICE', 'INCIDENT_STUDENT', 'LEARNING_STANDARD', 'LS_EQUIVALENCE', 'MESSAGE_INBOX', 'MESSAGE_SEND', 'MESSAGING_SETTINGS',
  'MONTHLY_ATTEND', 'MONTHLY_REPORT_DOWNLOAD', 'PROMOTION_RULE', 'PROMOTION_RULE_LOCK', 'RUBRIC_CATEGORY', 'SCHEDULE',
  'SCHOOL', 'SECTION', 'SEC_ENROLL', 'SIBLING_DISMISSAL', 'STUDENT_DUPLICATE_DISMISSAL', 'TC_NUMBER',
] as const;

/** Every finance sort-key type that is keyed `<TYPE>#{schoolId}…` (finance EntityKeyBuilder and module key helpers). */
export const FINANCE_SCHOOL_PREFIXES = [
  'ADJUSTMENT_IDEMPOTENCY', 'AGREEMENT', 'AGREEMENT_ACTIVE_LOCK', 'AGREEMENT_AUDIT', 'AGREEMENT_MEMBER',
  'AGREEMENT_TERM_LOCK', 'BILLING_ACCOUNT', 'CREDIT_NOTE', 'DISCOUNT_RULE', 'FEE_ASSIGNMENT', 'FEE_STRUCTURE',
  'FINANCE_ACTIVE_EXPORT', 'GATEWAY_CONFIG', 'INVOICE', 'INVOICE_NUMBER', 'INVOICE_PERIOD', 'LOCKSEQ', 'PAYMENT',
  'PAYMENT_IDEMPOTENCY', 'RECEIPT', 'REFUND', 'REFUND_IDEMPOTENCY', 'SEQUENCE',
] as const;

type ItemKey = { tenantId: string; entityKey: string };

const BATCH = 25;
const MAX_BATCH_ATTEMPTS = 6;

/**
 * R4B-8 — removes everything a `setup` school left behind: its identity rows
 * (`SCHOOL#{sid}…`, keeping the audit trail, and the calendar event rows
 * `CALEVENT#{sid}#…`), the role and staff assignments
 * at it, the academics and finance rows keyed by it, and its objects in the
 * PDF-assets bucket. Runs on the caller's tenant-vended session, so IAM
 * (`dynamodb:LeadingKeys`, the tenant-tagged S3 prefixes) keeps every read and
 * delete inside the caller's tenant. The caller decides whether the school
 * may be purged.
 */
@Injectable()
export class SchoolPurgeService {
  private readonly logger = new Logger(SchoolPurgeService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly auditedWrite: AuditedWriteService,
    private readonly storage: TenantObjectStorageService,
  ) {}

  async purge(schoolId: string, dryRun: boolean, context: RequestContext): Promise<SchoolPurgeResponseDto> {
    const academicsTable = process.env.ACADEMICS_TABLE_NAME;
    const financeTable = process.env.FINANCE_TABLE_NAME;
    const bucket = process.env.PDF_ASSETS_BUCKET;
    if (!academicsTable || !financeTable || !bucket) {
      throw new InternalServerErrorException('School purge is not configured: ACADEMICS_TABLE_NAME, FINANCE_TABLE_NAME and PDF_ASSETS_BUCKET are required');
    }
    const identityTable = this.dynamoDBClient.getTableName();
    const tenantId = context.tenantId;
    const client = await this.dynamoDBClient.getClient(tenantId, context.jwtToken);
    const s3 = await this.storage.client(context.jwtToken);

    const schoolSk = `SCHOOL#${schoolId}`;
    const auditSk = `${schoolSk}#AUDIT#`;
    const identityKeys = (await this.queryKeys(client, this.prefixQuery(identityTable, tenantId, schoolSk)))
      .filter((k) => !k.entityKey.startsWith(auditSk));
    const calendarEventKeys = await this.queryKeys(client, this.prefixQuery(identityTable, tenantId, `CALEVENT#${schoolId}#`));
    const staffAssignmentKeys = await this.queryKeys(client, {
      TableName: identityTable,
      IndexName: 'GSI1',
      KeyConditionExpression: 'gsi1pk = :pk AND begins_with(gsi1sk, :sk)',
      FilterExpression: 'entityType = :et',
      ExpressionAttributeValues: { ':pk': `TENANT#${tenantId}#SCHOOL#${schoolId}`, ':sk': 'ASSIGN#', ':et': 'STAFF_ASSIGNMENT' },
    });
    const roleSuffix = `#ROLE#${schoolId}`;
    const roleKeys = (await this.queryKeys(client, {
      TableName: identityTable,
      IndexName: 'GSI3',
      KeyConditionExpression: 'gsi3pk = :pk',
      ExpressionAttributeValues: { ':pk': `TENANT#${tenantId}#SCHOOL#${schoolId}` },
    })).filter((k) => k.entityKey.startsWith('USER#') && k.entityKey.endsWith(roleSuffix));
    const academicsKeys = await this.prefixKeys(client, academicsTable, tenantId, ACADEMICS_SCHOOL_PREFIXES, schoolId);
    const financeKeys = await this.prefixKeys(client, financeTable, tenantId, FINANCE_SCHOOL_PREFIXES, schoolId);
    const objectPrefixes = [
      `tenants/${tenantId}/schools/${schoolId}/`,
      `tenants/${tenantId}/academics/students/${schoolId}/`,
      `tenants/${tenantId}/academics/classwork/${schoolId}/`,
    ];
    const objectKeys = (await Promise.all(objectPrefixes.map((p) => this.listObjects(s3, bucket, p)))).flat();

    const counts: SchoolPurgeCounts = {
      identity: identityKeys.length + staffAssignmentKeys.length + calendarEventKeys.length,
      roleAssignments: roleKeys.length,
      academics: academicsKeys.length,
      finance: financeKeys.length,
      s3Objects: objectKeys.length,
    };
    if (dryRun) return { dryRun: true, counts };

    await this.deleteObjects(s3, bucket, objectKeys);
    await this.deleteKeys(client, academicsTable, academicsKeys);
    await this.deleteKeys(client, financeTable, financeKeys);
    await this.deleteKeys(client, identityTable, [...roleKeys, ...staffAssignmentKeys, ...calendarEventKeys]);
    // The school row goes last, so a failure part-way leaves a school a retry can still find.
    await this.deleteKeys(client, identityTable, [
      ...identityKeys.filter((k) => k.entityKey !== schoolSk),
      ...identityKeys.filter((k) => k.entityKey === schoolSk),
    ]);

    this.logger.log(
      `School purged: schoolId=${schoolId} identity=${counts.identity} roleAssignments=${counts.roleAssignments} ` +
        `academics=${counts.academics} finance=${counts.finance} s3Objects=${counts.s3Objects}`,
    );
    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'SCHOOL',
      targetEntityId: schoolId,
      action: 'delete',
      changes: (Object.keys(counts) as Array<keyof SchoolPurgeCounts>).map((field) => ({
        field: `purged.${field}`,
        oldValue: counts[field],
        newValue: 0,
      })),
      reason: 'setup school purged',
      severity: 'high',
    });
    return { dryRun: false, deleted: true, counts };
  }

  private prefixQuery(table: string, tenantId: string, prefix: string): QueryCommandInput {
    return {
      TableName: table,
      KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
      ExpressionAttributeValues: { ':t': tenantId, ':p': prefix },
      ProjectionExpression: 'tenantId, entityKey',
    };
  }

  private async prefixKeys(
    client: DynamoDBDocumentClient,
    table: string,
    tenantId: string,
    prefixes: readonly string[],
    schoolId: string,
  ): Promise<ItemKey[]> {
    const pages = await Promise.all(prefixes.map((p) => this.queryKeys(client, this.prefixQuery(table, tenantId, `${p}#${schoolId}`))));
    return pages.flat();
  }

  private async queryKeys(client: DynamoDBDocumentClient, input: QueryCommandInput): Promise<ItemKey[]> {
    const keys: ItemKey[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await client.send(new QueryCommand({ ...input, ExclusiveStartKey: startKey }));
      for (const item of page.Items ?? []) {
        if (typeof item.tenantId === 'string' && typeof item.entityKey === 'string') {
          keys.push({ tenantId: item.tenantId, entityKey: item.entityKey });
        }
      }
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return keys;
  }

  private async deleteKeys(client: DynamoDBDocumentClient, table: string, keys: ItemKey[]): Promise<void> {
    for (let i = 0; i < keys.length; i += BATCH) {
      let requests = keys.slice(i, i + BATCH).map((Key) => ({ DeleteRequest: { Key } }));
      for (let attempt = 0; requests.length > 0; attempt++) {
        if (attempt >= MAX_BATCH_ATTEMPTS) {
          throw new InternalServerErrorException(`School purge left ${requests.length} unprocessed deletes`);
        }
        if (attempt > 0) await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
        const res = await client.send(new BatchWriteCommand({ RequestItems: { [table]: requests } }));
        requests = (res.UnprocessedItems?.[table] ?? []) as typeof requests;
      }
    }
  }

  private async listObjects(s3: S3Client, bucket: string, prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
      for (const o of page.Contents ?? []) if (o.Key) keys.push(o.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }

  private async deleteObjects(s3: S3Client, bucket: string, keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 1000) {
      const res = await s3.send(new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
      }));
      if (res.Errors?.length) {
        throw new InternalServerErrorException(`School purge could not delete ${res.Errors.length} objects`);
      }
    }
  }
}
