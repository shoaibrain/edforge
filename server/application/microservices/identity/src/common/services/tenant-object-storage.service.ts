import { Injectable, Logger } from '@nestjs/common';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { TokenVendingMachine } from '@app/auth/token-vending-machine';

export interface StoredObjectHead { contentType?: string; contentLength?: number }
export interface StoredObject { bytes: Buffer; contentType?: string }

/**
 * Objects under `tenants/<tenantId>/…` in the private PDF-assets bucket, read
 * and written with the caller's tenant-vended credentials: the identity ABAC
 * role may only touch `tenants/${aws:PrincipalTag/tenant}/*`, so no key can
 * reach another tenant's objects. Used for profile photos; branding logos can
 * read their bytes the same way.
 */
@Injectable()
export class TenantObjectStorageService {
  private readonly logger = new Logger(TenantObjectStorageService.name);

  static bucket(): string {
    const b = process.env.PDF_ASSETS_BUCKET;
    if (!b) throw new Error('PDF_ASSETS_BUCKET is not set');
    return b;
  }

  async client(jwtToken: string): Promise<S3Client> {
    const creds = JSON.parse(await new TokenVendingMachine(false).assumeRole(jwtToken, 3600));
    return new S3Client({
      region: process.env.AWS_REGION || 'ap-south-1',
      credentials: { accessKeyId: creds.AccessKeyId, secretAccessKey: creds.SecretAccessKey, sessionToken: creds.SessionToken },
      // A presigned PUT signed with the SDK's default checksum fails for any
      // non-empty browser upload (see S3PresignerService).
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
  }

  async presignPut(jwtToken: string, key: string, contentType: string, contentLength: number, expiresIn: number): Promise<string> {
    const client = await this.client(jwtToken);
    return getSignedUrl(
      client,
      new PutObjectCommand({ Bucket: TenantObjectStorageService.bucket(), Key: key, ContentType: contentType, ContentLength: contentLength }),
      { expiresIn },
    );
  }

  /**
   * The object's type and size, or null when there is none. The role has no
   * s3:ListBucket, so S3 answers a missing key with 403, not 404; callers
   * pass only keys under the caller's own tenant prefix.
   */
  async head(jwtToken: string, key: string): Promise<StoredObjectHead | null> {
    const client = await this.client(jwtToken);
    try {
      const out = await client.send(new HeadObjectCommand({ Bucket: TenantObjectStorageService.bucket(), Key: key }));
      return { contentType: out.ContentType, contentLength: out.ContentLength };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async put(jwtToken: string, key: string, body: Buffer, contentType: string): Promise<void> {
    const client = await this.client(jwtToken);
    await client.send(new PutObjectCommand({ Bucket: TenantObjectStorageService.bucket(), Key: key, Body: body, ContentType: contentType }));
  }

  /** The object, or null when there is none; a missing key answers 403 here too (see head). */
  async get(jwtToken: string, key: string): Promise<StoredObject | null> {
    const client = await this.client(jwtToken);
    try {
      const out = await client.send(new GetObjectCommand({ Bucket: TenantObjectStorageService.bucket(), Key: key }));
      const bytes = out.Body ? Buffer.from(await out.Body.transformToByteArray()) : Buffer.alloc(0);
      return { bytes, contentType: out.ContentType };
    } catch (error) {
      if (!isMissing(error)) throw error;
      // A real permission fault answers 403 as well, so it must leave a trace. No key: it carries ids.
      if (statusOf(error) === 403) this.logger.warn('Stored object read answered 403; treated as not found');
      return null;
    }
  }
}

function statusOf(error: unknown): number | undefined {
  return (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
}

function isMissing(error: unknown): boolean {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  const status = e.$metadata?.httpStatusCode;
  return e.name === 'NotFound' || e.name === 'Forbidden' || status === 404 || status === 403;
}
