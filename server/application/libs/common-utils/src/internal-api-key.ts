import { timingSafeEqual } from 'crypto';

/**
 * The keys an internal route accepts: `INTERNAL_API_KEY`, plus
 * `INTERNAL_API_KEY_PREVIOUS` while a key change rolls out (CORE-1.B11).
 */
export function internalApiKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  return [env.INTERNAL_API_KEY, env.INTERNAL_API_KEY_PREVIOUS].filter((k): k is string => !!k);
}

/** Constant-time match of a presented `x-internal-api-key` against any accepted key. */
export function matchesInternalApiKey(provided: unknown, keys: string[]): boolean {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const presented = Buffer.from(provided);
  let match = false;
  for (const key of keys) {
    const expected = Buffer.from(key);
    if (expected.length === presented.length && timingSafeEqual(new Uint8Array(expected), new Uint8Array(presented))) match = true;
  }
  return match;
}
