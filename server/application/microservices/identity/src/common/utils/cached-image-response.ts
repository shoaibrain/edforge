import type { Request, Response } from 'express';

export const IMMUTABLE_IMAGE_CACHE = 'private, max-age=31536000, immutable';
export const REVALIDATE_IMAGE_CACHE = 'private, no-cache';

export interface CachedImage {
  bytes: Buffer;
  contentType: string;
  /** The image's current version; the `?v=` a client sends to cache it for good. */
  version: string;
  /** A smaller copy of the same version (`w96`); it gets its own ETag. */
  variant?: string;
}

/**
 * Headers for an image served at `...?v=<version>`: a request naming the
 * current version may be cached for a year (a new image gets a new version,
 * so a new URL); any other request must revalidate against the ETag.
 */
export function cachedImageHeaders(currentVersion: string, requestedVersion?: string, variant?: string): Record<string, string> {
  return {
    'Cache-Control': requestedVersion === currentVersion ? IMMUTABLE_IMAGE_CACHE : REVALIDATE_IMAGE_CACHE,
    ETag: variant ? `"${currentVersion}-${variant}"` : `"${currentVersion}"`,
    'X-Content-Type-Options': 'nosniff',
  };
}

function matchesEtag(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  return ifNoneMatch.split(',').map((t) => t.trim().replace(/^W\//, '')).some((t) => t === etag || t === '*');
}

/**
 * Writes an image to an Express response (use with `@Res()`): 304 when the
 * client's If-None-Match already names this version, else the bytes. On
 * Lambda the body leaves base64-encoded because `image/*` is a binary type in
 * `lambda.ts`; API Gateway decodes it only when the request's `Accept` names
 * a binary media type the REST API lists.
 */
export function sendCachedImage(req: Pick<Request, 'headers'>, res: Response, image: CachedImage, requestedVersion?: string): void {
  const headers = cachedImageHeaders(image.version, requestedVersion, image.variant);
  res.set(headers);
  if (matchesEtag(req.headers['if-none-match'] as string | undefined, headers.ETag)) {
    res.status(304).end();
    return;
  }
  res.status(200).type(image.contentType).send(image.bytes);
}
