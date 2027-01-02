import type { KeyObject } from 'crypto';
import { Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { DocVerifyKeys, docVerifyRowKey, verifyDocToken, type DocVerifyRow } from '@app/common-utils';

const PLATFORM_TABLE = () => process.env.PLATFORM_TABLE_NAME || 'edforge-platform-basic';

/**
 * #2386 — what the public check shows, and nothing more (owner's ruling, 23
 * Dec): whether the paper stands, the school, the kind, the printed number
 * and the shortened name the row was written with. The school's letterhead
 * address and colour are the head of the approved page. Built field by field, so
 * nothing else on the row can reach the answer.
 */
export interface DocVerifyAnswer {
  status: DocVerifyRow['status'] | 'expired';
  schoolName: string;
  schoolAddress?: string[];
  schoolColor?: string;
  documentType: string;
  paperNumber?: string;
  holderName?: string;
}

/** The date in the last time zone to reach it (UTC-12), so a paper never reads as run out while its last day lasts anywhere. */
export function lastZoneToday(now: Date): string {
  return new Date(now.getTime() - 12 * 3_600_000).toISOString().slice(0, 10);
}

/**
 * #1858 B4 — answers GET /tenants/verify/:token for anyone holding a printed
 * paper. A forged or changed token, an unknown paper and a paper whose
 * printed content no longer matches all get the same 404, so the answer
 * tells nothing about which check failed. When the keys or the index cannot
 * be read it answers 503, so a genuine paper never looks forged during an
 * outage. The token is never logged.
 */
@Injectable()
export class DocVerifyService {
  private readonly logger = new Logger(DocVerifyService.name);
  private readonly keys = new DocVerifyKeys();
  private ddb?: DynamoDBDocumentClient;

  async verify(token: string): Promise<DocVerifyAnswer> {
    const claims = process.env.DOC_VERIFY_PUBLIC_KEYS_PARAM ? verifyDocToken(token, await this.publicKeys()) : null;
    if (!claims) throw this.notFound();
    const out = await this.client().send(new GetCommand({ TableName: PLATFORM_TABLE(), Key: docVerifyRowKey(claims.documentId) })).catch((error: unknown) => {
      this.logger.warn(`doc verify: paper index unavailable (${(error as { name?: string }).name ?? 'error'})`);
      throw this.unavailable();
    });
    const row = out.Item as DocVerifyRow | undefined;
    if (!row || !row.contentHash?.startsWith(claims.contentHash)) {
      this.logger.log(`doc verify: no matching paper (${row ? 'content differs' : 'unknown id'})`);
      throw this.notFound();
    }
    const expired = row.status === 'valid' && !!row.validUntil && row.validUntil < lastZoneToday(new Date());
    return {
      status: expired ? 'expired' : row.status,
      schoolName: row.schoolName,
      ...(row.schoolAddress && { schoolAddress: row.schoolAddress }),
      ...(row.schoolColor && { schoolColor: row.schoolColor }),
      documentType: row.documentType,
      ...(row.paperNumber && { paperNumber: row.paperNumber }),
      ...(row.holderName && { holderName: row.holderName }),
    };
  }

  private async publicKeys(): Promise<Map<number, KeyObject>> {
    try {
      return await this.keys.publicKeys();
    } catch (error) {
      this.logger.warn(`doc verify: public keys unavailable (${(error as { name?: string }).name ?? 'error'})`);
      throw this.unavailable();
    }
  }

  /** A genuine paper must not look forged while the check itself is down. */
  private unavailable(): ServiceUnavailableException {
    return new ServiceUnavailableException({ code: 'DOCUMENT_CHECK_UNAVAILABLE', message: 'Documents cannot be checked right now; try again in a few minutes' });
  }

  private notFound(): NotFoundException {
    return new NotFoundException({ code: 'DOCUMENT_NOT_VERIFIED', message: 'No document issued through EdForge matches this code' });
  }

  private client(): DynamoDBDocumentClient {
    this.ddb ??= DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION, maxAttempts: 3 }));
    return this.ddb;
  }
}
