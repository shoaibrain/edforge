import { Injectable } from '@nestjs/common';
import { CopyObjectCommand, GetObjectCommand, GetObjectTaggingCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { TokenVendingMachine } from '@app/auth';

export const UPLOAD_URL_SECONDS = 300;
export const DOWNLOAD_URL_SECONDS = 600;

/** `assets` is the private PDF-assets bucket; `documents` is the scanned documents bucket, where a file is readable only once the scanner tagged it clean. */
export type FileStore = 'assets' | 'documents';
export type ScanState = 'pending' | 'clean' | 'rejected';

export interface StoredObject { contentType?: string; contentLength?: number }

/**
 * ACAD-8.B08/B09 — academic files (classwork attachments, student documents)
 * in the private PDF-assets bucket under `tenants/<tenantId>/academics/…`.
 * Every URL is signed with the caller's tenant-vended credentials, and the
 * academics ABAC role may only touch `tenants/${aws:PrincipalTag/tenant}/
 * academics/*`, so a URL cannot reach another tenant's files whatever key it
 * names. The browser uploads directly with the presigned PUT (Content-Type
 * and length signed in) and downloads with a short-lived presigned GET.
 */
@Injectable()
export class AcademicFileStorageService {
  constructor(private readonly clientFactory: (jwtToken: string) => Promise<S3Client> = AcademicFileStorageService.vendedClient) {}

  static bucket(): string {
    const b = process.env.PDF_ASSETS_BUCKET;
    if (!b) throw new Error('PDF_ASSETS_BUCKET is not set');
    return b;
  }

  static documentsBucket(): string {
    const b = process.env.DOCUMENTS_BUCKET;
    if (!b) throw new Error('DOCUMENTS_BUCKET is not set');
    return b;
  }

  private static bucketFor(store: FileStore): string {
    return store === 'documents' ? AcademicFileStorageService.documentsBucket() : AcademicFileStorageService.bucket();
  }

  /** A key in the scanned documents bucket: the scanner only looks under `tenants/<tenant>/documents/`. */
  static documentKey(tenantId: string, ...parts: string[]): string {
    return ['tenants', tenantId, 'documents', ...parts].join('/');
  }

  static key(tenantId: string, ...parts: string[]): string {
    return ['tenants', tenantId, 'academics', ...parts].join('/');
  }

  static async vendedClient(jwtToken: string): Promise<S3Client> {
    const creds = JSON.parse(await new TokenVendingMachine(false).assumeRole(jwtToken, 3600));
    return new S3Client({
      region: process.env.AWS_REGION || 'ap-south-1',
      credentials: { accessKeyId: creds.AccessKeyId, secretAccessKey: creds.SecretAccessKey, sessionToken: creds.SessionToken },
      // A presigned PUT signed with the SDK's default checksum fails for any
      // non-empty browser upload (see identity's S3PresignerService).
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
  }

  async uploadUrl(jwtToken: string, key: string, contentType: string, contentLength: number, store: FileStore = 'assets'): Promise<string> {
    const client = await this.clientFactory(jwtToken);
    return getSignedUrl(client, new PutObjectCommand({ Bucket: AcademicFileStorageService.bucketFor(store), Key: key, ContentType: contentType, ContentLength: contentLength }), { expiresIn: UPLOAD_URL_SECONDS });
  }

  async downloadUrl(jwtToken: string, key: string, fileName: string, store: FileStore = 'assets', mode: 'attachment' | 'inline' = 'attachment'): Promise<string> {
    const client = await this.clientFactory(jwtToken);
    const disposition = `${mode}; filename*=UTF-8''${encodeURIComponent(fileName)}`;
    return getSignedUrl(client, new GetObjectCommand({ Bucket: AcademicFileStorageService.bucketFor(store), Key: key, ResponseContentDisposition: disposition }), { expiresIn: DOWNLOAD_URL_SECONDS });
  }

  /**
   * A server-side copy of a readable (scanned clean) object to a new key in the same bucket. The copy carries no
   * tags (the role cannot write them), so it is unreadable until the scanner checks and tags it again.
   */
  async copy(jwtToken: string, fromKey: string, toKey: string, store: FileStore = 'assets'): Promise<void> {
    const client = await this.clientFactory(jwtToken);
    const bucket = AcademicFileStorageService.bucketFor(store);
    await client.send(new CopyObjectCommand({ Bucket: bucket, Key: toKey, CopySource: `${bucket}/${fromKey.split('/').map(encodeURIComponent).join('/')}`, TaggingDirective: 'REPLACE' }));
  }

  /**
   * The uploaded object's type and size, or null when nothing was uploaded.
   * The academics role has no s3:ListBucket, so S3 answers HeadObject on a
   * missing key with 403, not 404. Callers pass only keys they built under
   * the caller's own tenant prefix, so a 403 there means "not uploaded".
   */
  async head(jwtToken: string, key: string, store: FileStore = 'assets'): Promise<StoredObject | null> {
    const client = await this.clientFactory(jwtToken);
    try {
      const out = await client.send(new HeadObjectCommand({ Bucket: AcademicFileStorageService.bucketFor(store), Key: key }));
      return { contentType: out.ContentType, contentLength: out.ContentLength };
    } catch (error) {
      const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      const status = e.$metadata?.httpStatusCode;
      if (e.name === 'NotFound' || e.name === 'Forbidden' || status === 404 || status === 403) return null;
      throw error;
    }
  }

  /**
   * Where a file in the documents bucket stands with the scanner: `clean` (readable), `rejected` (infected,
   * a wrong type or undecodable), `pending` (no verdict yet, or it errored and will retry), or null when
   * nothing was uploaded (S3 answers 403 for a missing key without s3:ListBucket, as in `head`).
   */
  async scanState(jwtToken: string, key: string): Promise<ScanState | null> {
    const client = await this.clientFactory(jwtToken);
    try {
      const out = await client.send(new GetObjectTaggingCommand({ Bucket: AcademicFileStorageService.documentsBucket(), Key: key }));
      const verdict = out.TagSet?.find((t) => t.Key === 'scan')?.Value;
      if (verdict === 'clean') return 'clean';
      if (verdict === 'infected' || verdict === 'rejected') return 'rejected';
      return 'pending';
    } catch (error) {
      const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      const status = e.$metadata?.httpStatusCode;
      if (e.name === 'NoSuchKey' || e.name === 'NotFound' || e.name === 'Forbidden' || e.name === 'AccessDenied' || status === 404 || status === 403) return null;
      throw error;
    }
  }
}
