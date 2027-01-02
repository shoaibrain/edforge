import { Injectable, Logger } from '@nestjs/common';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  DocVerifyKeys, academicFlagOn, docContentHash, docVerifyRowKey, docVerifyUrl, signDocToken, type DocVerifyRow,
} from '@app/common-utils';

const PLATFORM_TABLE = () => process.env.PLATFORM_TABLE_NAME || 'edforge-platform-basic';

/** The paper's head as the public check draws it: the school's own details, nothing about the holder. */
export type SchoolHead = Pick<DocVerifyRow, 'schoolAddress' | 'schoolColor'>;

export function schoolHead(branding: { addressLines?: string[]; primaryColor?: string }): SchoolHead {
  return {
    ...(branding.addressLines?.length && { schoolAddress: branding.addressLines }),
    ...(branding.primaryColor && { schoolColor: branding.primaryColor }),
  };
}

export interface VerifyMark {
  /** What goes on the paper. */
  url: string;
  contentHash: string;
}

/**
 * #1858 B4 — the public lookup row for each issued paper, in the platform
 * table, keyed by the paper's id alone so the public verify page needs no
 * tenant. Written with the function's own role, which may touch only
 * `DOC_VERIFY#` keys; the tenant id on the row guards every later change.
 * Behind `acadDocVerify` (default off) and the verify settings being present.
 */
@Injectable()
export class DocVerifyIndexService {
  private readonly logger = new Logger(DocVerifyIndexService.name);
  private readonly keys = new DocVerifyKeys();
  private ddb?: DynamoDBDocumentClient;

  async docVerifyOn(tenantId: string): Promise<boolean> {
    if (!process.env.DOC_VERIFY_SIGNING_KEY_PARAM) return false;
    return academicFlagOn('acadDocVerify', tenantId);
  }

  /** The verify address for a paper and the hash of what it says. */
  async mark(issuedDocumentId: string, content: unknown): Promise<VerifyMark> {
    const contentHash = docContentHash(content);
    const { keyId, key, baseUrl } = await this.keys.signingKey();
    const token = signDocToken(issuedDocumentId, contentHash, keyId, key);
    return { url: docVerifyUrl(baseUrl, token), contentHash };
  }

  async put(issuedDocumentId: string, tenantId: string, row: Omit<DocVerifyRow, 'pk' | 'sk' | 'tenantId' | 'status' | 'updatedAt'>): Promise<void> {
    await this.client().send(new PutCommand({
      TableName: PLATFORM_TABLE(),
      Item: { ...docVerifyRowKey(issuedDocumentId), tenantId, ...row, status: 'valid', updatedAt: new Date().toISOString() } satisfies DocVerifyRow,
      ConditionExpression: 'attribute_not_exists(pk) OR tenantId = :tid',
      ExpressionAttributeValues: { ':tid': tenantId },
    }));
  }

  /**
   * Sets the status on each row this tenant owns; a missing row is left
   * missing. Runs whenever verification is set up, flag or not, so a paper
   * indexed while the flag was on still shows as revoked after it is off.
   */
  async setStatus(issuedDocumentIds: readonly string[], tenantId: string, status: DocVerifyRow['status']): Promise<void> {
    if (!process.env.DOC_VERIFY_SIGNING_KEY_PARAM) return;
    const now = new Date().toISOString();
    for (const id of issuedDocumentIds) {
      try {
        await this.client().send(new UpdateCommand({
          TableName: PLATFORM_TABLE(),
          Key: docVerifyRowKey(id),
          UpdateExpression: 'SET #status = :s, updatedAt = :now',
          ConditionExpression: 'attribute_exists(pk) AND tenantId = :tid',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':s': status, ':now': now, ':tid': tenantId },
        }));
      } catch (error) {
        if ((error as { name?: string }).name !== 'ConditionalCheckFailedException') throw error;
      }
    }
  }

  /** Best effort: removes a row written for a paper whose issue did not commit. */
  async discard(issuedDocumentId: string, tenantId: string): Promise<void> {
    await this.client().send(new DeleteCommand({
      TableName: PLATFORM_TABLE(),
      Key: docVerifyRowKey(issuedDocumentId),
      ConditionExpression: 'tenantId = :tid',
      ExpressionAttributeValues: { ':tid': tenantId },
    })).catch((error: unknown) => {
      this.logger.warn(`doc verify: could not discard an uncommitted row (${(error as { name?: string }).name ?? 'error'})`);
    });
  }

  private client(): DynamoDBDocumentClient {
    this.ddb ??= DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION, maxAttempts: 3 }), {
      marshallOptions: { removeUndefinedValues: true },
    });
    return this.ddb;
  }
}
