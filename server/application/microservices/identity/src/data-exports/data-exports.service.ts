/**
 * #1981 sibling — a school's TenantAdmin downloads all of the school's data.
 *
 *   POST /data-exports         puts TenantDataExportRequested on the bus; the
 *                              controlplane export function builds the ZIP.
 *   GET  /data-exports/latest  the state, and a 10-minute link when ready.
 *
 * This service never writes `{tenantId}/DATA_EXPORT`: the export function is
 * its only writer, and its conditional write is what holds the 24-hour limit
 * (two clicks cannot start two exports). The read here only turns an
 * obvious repeat into a 429 early. Both the row read and the download link
 * use the caller's tenant-vended (ABAC) credentials, so IAM keeps them inside
 * the caller's tenant: the platform read is bound by LeadingKeys and the
 * link can only sign keys under `tenants/<tenant>/data-export/`.
 *
 * Each request is first recorded as `DATA_EXPORT_REQUEST#<requestId>` in the
 * caller's own identity partition; the export function builds only for a
 * request it finds there.
 */
import { HttpException, HttpStatus, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { TokenVendingMachine } from '@app/auth/token-vending-machine';
import { IDENTITY_EVENT_SOURCE } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';

export const DATA_EXPORT_REQUESTED = 'TenantDataExportRequested';
export const DATA_EXPORT_COOLDOWN_MS = 24 * 3_600_000;
export const DOWNLOAD_LINK_SECONDS = 600;
/** Past the export function's 15-minute timeout: a `building` row this old is a killed run, shown as failed. Mirrors DATA_EXPORT_STALE_MINUTES. */
export const DATA_EXPORT_STALE_MS = 20 * 60_000;
export const DATA_EXPORT_REQUEST_PREFIX = 'DATA_EXPORT_REQUEST#';

export interface DataExportRow {
  state: 'building' | 'ready' | 'failed';
  requestId: string;
  startedAt: string;
  updatedAt?: string;
  readyAt?: string;
  expiresAt?: string;
  archiveKey?: string;
  sha256?: string;
  bytes?: number;
  rows?: number;
  documents?: number;
}

export interface DataExportView {
  state: 'none' | 'building' | 'ready' | 'failed' | 'expired';
  startedAt?: string;
  failedAt?: string;
  fileName?: string;
  readyAt?: string;
  expiresAt?: string;
  nextAllowedAt?: string;
  sha256?: string;
  bytes?: number;
  rows?: number;
  documents?: number;
  downloadUrl?: string;
  downloadUrlExpiresAt?: string;
}

export interface DataExportCaller {
  tenantId: string;
  userId: string;
  jwtToken: string;
}

/** The row's state as the school should see it: a `building` row past the stale limit is a run that died. */
export function effectiveState(row: Pick<DataExportRow, 'state' | 'startedAt'>, now: Date): DataExportRow['state'] {
  const stale = row.state === 'building' && new Date(row.startedAt).getTime() + DATA_EXPORT_STALE_MS < now.getTime();
  return stale ? 'failed' : row.state;
}

/** When a new export may start after `row`, or null when it may start now. Mirrors the export function's condition. */
export function cooldownUntil(row: Pick<DataExportRow, 'state' | 'startedAt'> | undefined, now: Date): string | null {
  if (!row || effectiveState(row, now) === 'failed') return null;
  const until = new Date(row.startedAt).getTime() + DATA_EXPORT_COOLDOWN_MS;
  return until > now.getTime() ? new Date(until).toISOString() : null;
}

export interface DataExportDeps {
  tenantDb: (tenantId: string, jwtToken: string) => Promise<DynamoDBDocumentClient>;
  s3Client: (jwtToken: string) => Promise<S3Client>;
  eventBridge: () => EventBridgeClient;
  presign: typeof getSignedUrl;
  now: () => Date;
  env: NodeJS.ProcessEnv;
}

@Injectable()
export class DataExportsService {
  private readonly logger = new Logger(DataExportsService.name);
  private readonly deps: DataExportDeps;

  constructor(dynamoDBClient: DynamoDBClientService) {
    let bus: EventBridgeClient | undefined;
    this.deps = {
      tenantDb: (tenantId, jwt) => dynamoDBClient.getClient(tenantId, jwt),
      s3Client: async (jwt) => {
        const creds = JSON.parse(await new TokenVendingMachine(false).assumeRole(jwt, 900));
        return new S3Client({
          region: process.env.AWS_REGION ?? 'ap-south-1',
          credentials: { accessKeyId: creds.AccessKeyId, secretAccessKey: creds.SecretAccessKey, sessionToken: creds.SessionToken },
        });
      },
      eventBridge: () => (bus ??= new EventBridgeClient({})),
      presign: getSignedUrl,
      now: () => new Date(),
      env: process.env,
    };
  }

  /** Test seam. */
  static withDeps(deps: DataExportDeps): DataExportsService {
    const svc = Object.create(DataExportsService.prototype) as DataExportsService;
    Object.assign(svc, { deps, logger: new Logger(DataExportsService.name) });
    return svc;
  }

  private async readRow(caller: DataExportCaller): Promise<DataExportRow | undefined> {
    const client = await this.deps.tenantDb(caller.tenantId, caller.jwtToken);
    const out = await client.send(new GetCommand({
      TableName: this.deps.env.PLATFORM_TABLE_NAME || 'edforge-platform-basic',
      Key: { pk: caller.tenantId, sk: 'DATA_EXPORT' },
    }));
    return out.Item as DataExportRow | undefined;
  }

  async request(caller: DataExportCaller): Promise<{ requestId: string; state: 'requested' }> {
    const until = cooldownUntil(await this.readRow(caller), this.deps.now());
    if (until) {
      throw new HttpException(
        { errorCode: 'DATA_EXPORT_RATE_LIMITED', message: 'A data export was already started in the last 24 hours.', nextAllowedAt: until },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const busName = this.deps.env.EVENT_BUS_NAME;
    if (!busName) throw new InternalServerErrorException('EVENT_BUS_NAME is not set');
    const requestId = randomUUID();
    const requestedAt = this.deps.now().toISOString();
    const db = await this.deps.tenantDb(caller.tenantId, caller.jwtToken);
    await db.send(new PutCommand({
      TableName: this.deps.env.TABLE_NAME || 'edforge-identity-basic',
      Item: {
        tenantId: caller.tenantId, entityKey: `${DATA_EXPORT_REQUEST_PREFIX}${requestId}`, entityType: 'DATA_EXPORT_REQUEST',
        requestId, requestedBy: caller.userId, requestedAt,
      },
      ConditionExpression: 'attribute_not_exists(entityKey)',
    }));
    const out = await this.deps.eventBridge().send(new PutEventsCommand({
      Entries: [{
        EventBusName: busName,
        Source: IDENTITY_EVENT_SOURCE,
        DetailType: DATA_EXPORT_REQUESTED,
        Detail: JSON.stringify({ tenantId: caller.tenantId, requestId, requestedBy: caller.userId, requestedAt }),
      }],
    }));
    if (out.FailedEntryCount) throw new InternalServerErrorException('The export request was not accepted; try again.');
    this.logger.log(`data export requested for tenant ${caller.tenantId} (${requestId})`);
    return { requestId, state: 'requested' };
  }

  async latest(caller: DataExportCaller): Promise<DataExportView> {
    const row = await this.readRow(caller);
    const now = this.deps.now();
    if (!row) return { state: 'none' };
    const nextAllowedAt = cooldownUntil(row, now) ?? undefined;
    const base = { startedAt: row.startedAt, nextAllowedAt };
    if (row.state !== 'ready') {
      // A run that was killed never wrote its failure, so it has no time to give.
      return { state: effectiveState(row, now), ...base, ...(row.state === 'failed' && { failedAt: row.updatedAt }) };
    }
    const view = {
      ...base, readyAt: row.readyAt, expiresAt: row.expiresAt,
      fileName: row.archiveKey?.split('/').pop(), sha256: row.sha256, bytes: row.bytes, rows: row.rows, documents: row.documents,
    };
    if (!row.expiresAt || new Date(row.expiresAt).getTime() <= now.getTime()) return { state: 'expired', ...view };
    const prefix = `tenants/${caller.tenantId}/data-export/`;
    const bucket = this.deps.env.DATA_EXPORT_BUCKET;
    if (!row.archiveKey?.startsWith(prefix) || !bucket) {
      this.logger.error(`data export row for tenant ${caller.tenantId} has no usable archive key or bucket`);
      throw new InternalServerErrorException('The export cannot be downloaded; ask support.');
    }
    const s3 = await this.deps.s3Client(caller.jwtToken);
    const downloadUrl = await this.deps.presign(s3, new GetObjectCommand({ Bucket: bucket, Key: row.archiveKey }), { expiresIn: DOWNLOAD_LINK_SECONDS });
    return { state: 'ready', ...view, downloadUrl, downloadUrlExpiresAt: new Date(now.getTime() + DOWNLOAD_LINK_SECONDS * 1000).toISOString() };
  }
}
