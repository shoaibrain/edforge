import { Injectable, Logger } from '@nestjs/common';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  DocVerifyKeys, docContentHash, docVerifyRowKey, docVerifyUrl, shortHolderName, signDocToken, type DocVerifyRow,
} from '@app/common-utils';
import { financeFlagOn } from '../flags/finance-flags';
import { DynamoDBClientService } from './dynamodb-client.service';

const PLATFORM_TABLE = () => process.env.PLATFORM_TABLE_NAME || 'edforge-platform-basic';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface MoneyPaper {
  kind: 'invoice' | 'receipt' | 'statement' | 'credit_note';
  /** The invoice, payment or credit note id (for a statement, one derived from what it says), which is also the id the public check looks up. */
  id: string;
  schoolName: string;
  number: string;
  studentName?: string;
  issuedOn: string;
  /** Printed facts that never change once the paper is issued. */
  content: Record<string, unknown>;
  withdrawn: boolean;
}

/**
 * The check code on money papers: the same signed token and public row
 * as certificates, behind `finPaperCheck`. A print never fails for want of a
 * code.
 */
@Injectable()
export class PaperCheckService {
  private readonly logger = new Logger(PaperCheckService.name);
  private readonly keys = new DocVerifyKeys();
  private ddb?: DynamoDBDocumentClient;

  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async mark(paper: MoneyPaper, context: { tenantId: string; jwtToken: string }): Promise<string | undefined> {
    const { tenantId } = context;
    try {
      if (!process.env.DOC_VERIFY_SIGNING_KEY_PARAM || !UUID.test(paper.id)) return undefined;
      if (!(await financeFlagOn('finPaperCheck', tenantId))) return undefined;
      const contentHash = docContentHash(paper.content);
      const { keyId, key, baseUrl } = await this.keys.signingKey();
      // Offboarding finds the public row through this marker, so it is written first.
      const client = await this.dynamoDBClient.getClient(tenantId, context.jwtToken);
      await this.dynamoDBClient.putItem(client, {
        tenantId,
        entityKey: `ISSUED_DOCUMENT#${paper.kind}#${paper.id}`,
        entityType: 'ISSUED_DOCUMENT',
      });
      const [given, ...rest] = (paper.studentName ?? '').trim().split(/\s+/);
      const holderName = shortHolderName(given, rest.pop());
      const row: DocVerifyRow = {
        ...docVerifyRowKey(paper.id),
        tenantId,
        schoolName: paper.schoolName,
        documentType: paper.kind,
        issuedOn: paper.issuedOn.slice(0, 10),
        paperNumber: paper.number,
        ...(holderName && { holderName }),
        status: paper.withdrawn ? 'revoked' : 'valid',
        contentHash,
        updatedAt: new Date().toISOString(),
      };
      await this.client().send(new PutCommand({
        TableName: PLATFORM_TABLE(),
        Item: row,
        ConditionExpression: 'attribute_not_exists(pk) OR tenantId = :tid',
        ExpressionAttributeValues: { ':tid': tenantId },
      }));
      return docVerifyUrl(baseUrl, signDocToken(paper.id, contentHash, keyId, key));
    } catch (error) {
      this.logger.warn(`paper check: ${paper.kind} printed without a code (${(error as { name?: string }).name ?? 'error'})`);
      return undefined;
    }
  }

  /**
   * Turns a printed paper's answer to "withdrawn". Runs whatever the switch
   * says, so a code printed while it was on stays right. A paper never printed
   * with a code has no row and is left alone.
   */
  async withdraw(id: string, tenantId: string): Promise<void> {
    if (!process.env.DOC_VERIFY_SIGNING_KEY_PARAM || !UUID.test(id)) return;
    try {
      await this.client().send(new UpdateCommand({
        TableName: PLATFORM_TABLE(),
        Key: docVerifyRowKey(id),
        UpdateExpression: 'SET #status = :s, updatedAt = :now',
        ConditionExpression: 'attribute_exists(pk) AND tenantId = :tid',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':s': 'revoked', ':now': new Date().toISOString(), ':tid': tenantId },
      }));
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') return;
      // The money change has committed; the next print of the paper repairs the row.
      this.logger.error(`paper check: could not withdraw ${id} (${(error as { name?: string }).name ?? 'error'})`);
    }
  }

  private client(): DynamoDBDocumentClient {
    this.ddb ??= DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION, maxAttempts: 3 }), {
      marshallOptions: { removeUndefinedValues: true },
    });
    return this.ddb;
  }
}
