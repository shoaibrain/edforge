import { Logger } from '@nestjs/common';
import { ACADEMIC_FLAGS, TEST_SINK_FLAGS, academicFlagOn, type AcademicFlag } from '@app/common-utils';

const ACADEMICS_TIMEOUT_MS = 3000;
const logger = new Logger('FeatureSwitches');

/** Identity's own `acad*` switches for the caller's tenant, true only at `on`/`enforce`. */
export async function identitySwitches(tenantId: string): Promise<Record<string, boolean>> {
  const keys = (Object.keys(ACADEMIC_FLAGS) as AcademicFlag[]).filter((k) => ACADEMIC_FLAGS[k] === 'identity' && !TEST_SINK_FLAGS.has(k));
  const values = await Promise.all(keys.map((k) => academicFlagOn(k, tenantId)));
  return Object.fromEntries(keys.map((k, i) => [k, values[i]]));
}

/**
 * The academics switches, read from `GET /academics/flags/my` with the
 * caller's own token (no cross-service IAM). Fail-soft: any error, timeout,
 * missing base URL or malformed body gives `{}`, so the settings read never
 * fails because academics is cold or down. Only `acad*` keys with boolean
 * values are kept.
 */
export async function academicsSwitches(jwtToken: string | undefined, fetchFn: typeof fetch = fetch): Promise<Record<string, boolean>> {
  const base = process.env.ACADEMICS_SERVICE_URL;
  if (!base || !jwtToken) return {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ACADEMICS_TIMEOUT_MS);
  try {
    const res = await fetchFn(`${base.replace(/\/+$/, '')}/academics/flags/my`, {
      headers: { Authorization: `Bearer ${jwtToken}`, Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      logger.warn(`academics switches unread: status ${res.status}`);
      return {};
    }
    const body = (await res.json()) as { switches?: unknown };
    const out: Record<string, boolean> = {};
    if (body && typeof body.switches === 'object' && body.switches !== null) {
      for (const [k, v] of Object.entries(body.switches as Record<string, unknown>)) {
        if (/^acad[A-Z][A-Za-z]*$/.test(k) && typeof v === 'boolean' && !TEST_SINK_FLAGS.has(k)) out[k] = v;
      }
    }
    return out;
  } catch (err) {
    logger.warn(`academics switches unread: ${err instanceof Error ? err.name : 'error'}`);
    return {};
  } finally {
    clearTimeout(timer);
  }
}

/** Identity's switches win for the keys identity owns; academics fills the rest. */
export async function resolvedSwitches(tenantId: string, jwtToken: string | undefined, fetchFn?: typeof fetch): Promise<Record<string, boolean>> {
  const [mine, academics] = await Promise.all([identitySwitches(tenantId), academicsSwitches(jwtToken, fetchFn)]);
  const own = new Set(Object.keys(mine));
  const merged: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(academics)) if (!own.has(k)) merged[k] = v;
  return { ...merged, ...mine };
}
