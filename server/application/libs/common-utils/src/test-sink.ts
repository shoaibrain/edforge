import { randomUUID } from 'crypto';
import { academicFlagOn } from './academic-flags';

/**
 * #2398 — on a test tenant, invitations and pushes are written here instead of
 * being sent, so no real person is reached and a test can read what was "sent".
 * Both gates must hold: the tenant's METADATA tag is `internal-…` and the
 * service's flag (`acadTestSinkEmail` in identity, `acadTestSinkPush` in academics) is
 * on for the tenant. A production or untagged tenant never sinks, whatever the flag.
 */
export const TEST_SINK_PREFIX = 'TEST_SINK#';
export const TEST_SINK_TTL_SECONDS = 72 * 60 * 60;
export const TEST_SINK_READ_CAP = 200;
/** Operator-only switches: never listed in a tenant's workspace feature switches. */
export const TEST_SINK_FLAGS: ReadonlySet<string> = new Set(['acadTestSinkEmail', 'acadTestSinkPush']);

const TEST_TENANT_TAG = /^internal-[a-z0-9-]+$/;

export type TestSinkChannel = 'email' | 'push';
export type TestSinkFlag = 'acadTestSinkEmail' | 'acadTestSinkPush';

export interface TestSinkEntry {
  channel: TestSinkChannel;
  /** The login for an email, the party (`staff:…`, `user:…`) for a push. */
  to: string;
  /** What would have gone out: `invite`, `invite-resend`, `login-reissue`, or the message category for a push. */
  template: string;
  /** The record it belongs to (user id, send id). */
  ref?: string;
  subject?: string;
  /** How many devices a push would have gone to. */
  devices?: number;
}

export interface TestSinkRow extends TestSinkEntry {
  tenantId: string;
  entityKey: string;
  entityType: 'TEST_SINK';
  sentAt: string;
  ttl: number;
}

export function isTestTenantTag(tag: string | undefined | null): boolean {
  return typeof tag === 'string' && TEST_TENANT_TAG.test(tag);
}

/**
 * Whether the tenant's messages go to the sink. The flag is read first, so a
 * tenant without it costs no extra read. A tag that cannot be read throws:
 * with the flag on, neither a real send nor a silent drop is safe.
 */
export async function testSinkActive(flag: TestSinkFlag, tenantId: string, readTag: () => Promise<string | undefined | null>): Promise<boolean> {
  if (!tenantId || !(await academicFlagOn(flag, tenantId))) return false;
  return isTestTenantTag(await readTag());
}

export function testSinkRow(tenantId: string, entry: TestSinkEntry, now: Date = new Date(), id: string = randomUUID()): TestSinkRow {
  const sentAt = now.toISOString();
  return {
    tenantId,
    entityKey: `${TEST_SINK_PREFIX}${sentAt}#${id}`,
    entityType: 'TEST_SINK',
    ...entry,
    sentAt,
    ttl: Math.floor(now.getTime() / 1000) + TEST_SINK_TTL_SECONDS,
  };
}

export interface TestSinkMessage extends TestSinkEntry {
  sentAt: string;
}

/** Newest first, at most `TEST_SINK_READ_CAP`, rows past their TTL left out (DynamoDB removes them late). */
export function testSinkMessages(rows: TestSinkRow[], opts: { since?: string; to?: string; now?: Date } = {}): TestSinkMessage[] {
  const nowSeconds = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const to = opts.to?.trim().toLowerCase();
  return rows
    .filter((r) => r.entityType === 'TEST_SINK' && r.ttl > nowSeconds)
    .filter((r) => !opts.since || r.sentAt >= opts.since)
    .filter((r) => !to || r.to.toLowerCase() === to)
    .sort((a, b) => (a.entityKey < b.entityKey ? 1 : -1))
    .slice(0, TEST_SINK_READ_CAP)
    .map(({ channel, to: recipient, template, ref, subject, devices, sentAt }) => ({
      channel, to: recipient, template, sentAt,
      ...(ref ? { ref } : {}), ...(subject ? { subject } : {}), ...(devices !== undefined ? { devices } : {}),
    }));
}
