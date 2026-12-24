import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { Logger } from '@nestjs/common';

/**
 * Runtime flags for staged rollouts (Platform Core plan §0.4).
 *
 * One SSM String parameter per service, `<prefix>/<service>`, whose value is a
 * JSON object mapping flag → mode, e.g. `{"familiesStaffOnly":"warn"}`. A flip
 * is an `aws ssm put-parameter` — no stack deploy — and takes effect within the
 * cache TTL.
 *
 * Safety rules, each covered by runtime-flags.spec.ts:
 * - A missing parameter, a missing key or a malformed value reads as the
 *   default (`off` unless the caller passes another), i.e. the old behaviour.
 * - An SSM error keeps the last good value; with none, the default.
 * - Results (including failures) are cached for the TTL so a broken SSM path
 *   cannot add a call to every request.
 * - `CORE_FLAGS_JSON` (`{"<service>":{"<flag>":"<mode>"}}`) replaces SSM
 *   entirely — for local runs and integration tests.
 *
 * The CDK stack grants each service `ssm:GetParameter` on its own parameter
 * only, and deliberately does not create the parameter: a template-owned value
 * would be reset to the template's value whenever the resource updated.
 */
export type FlagMode = string;

export const DEFAULT_FLAG_PARAM_PREFIX = '/edforge/core-flags';
export const DEFAULT_FLAG_TTL_MS = 60_000;

type FlagMap = Record<string, FlagMode>;

interface CacheEntry {
  flags: FlagMap;
  expiresAt: number;
  good: boolean;
}

export interface RuntimeFlagsOptions {
  client?: Pick<SSMClient, 'send'>;
  ttlMs?: number;
  prefix?: string;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

export class RuntimeFlags {
  private readonly logger = new Logger(RuntimeFlags.name);
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<CacheEntry>>();
  private client?: Pick<SSMClient, 'send'>;
  private readonly ttlMs: number;
  private readonly prefix: string;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(opts: RuntimeFlagsOptions = {}) {
    this.client = opts.client;
    this.ttlMs = opts.ttlMs ?? DEFAULT_FLAG_TTL_MS;
    this.env = opts.env ?? process.env;
    this.prefix = (opts.prefix ?? this.env.CORE_FLAGS_PARAM_PREFIX ?? DEFAULT_FLAG_PARAM_PREFIX).replace(/\/$/, '');
    this.now = opts.now ?? Date.now;
  }

  /** The flag's mode, or `defaultMode` when it is not set. */
  async get(service: string, key: string, defaultMode: FlagMode = 'off'): Promise<FlagMode> {
    const flags = await this.forService(service);
    const value = flags[key];
    return typeof value === 'string' && value.length > 0 ? value : defaultMode;
  }

  /** All flags for a service (empty object when none are set). */
  async forService(service: string): Promise<FlagMap> {
    return (await this.entry(service)).flags;
  }

  /**
   * All flags for a service, or undefined when no read has ever succeeded in
   * this process (a fresh start while the parameter is unreadable). After one
   * good read, a failed refresh keeps answering the last good value.
   */
  async forServiceKnown(service: string): Promise<FlagMap | undefined> {
    const entry = await this.entry(service);
    return entry.good ? entry.flags : undefined;
  }

  private async entry(service: string): Promise<CacheEntry> {
    const override = this.env.CORE_FLAGS_JSON;
    if (override !== undefined) return { flags: this.fromOverride(override, service), expiresAt: 0, good: true };

    const cached = this.cache.get(service);
    if (cached && cached.expiresAt > this.now()) return cached;

    let pending = this.inflight.get(service);
    if (!pending) {
      pending = this.load(service, cached).finally(() => this.inflight.delete(service));
      this.inflight.set(service, pending);
    }
    return pending;
  }

  /** Drop cached values (tests, or after a known flip in the same process). */
  clear(): void {
    this.cache.clear();
  }

  private async load(service: string, previous?: CacheEntry): Promise<CacheEntry> {
    const name = `${this.prefix}/${service}`;
    let entry: CacheEntry;
    try {
      const res = await this.ssm().send(new GetParameterCommand({ Name: name }));
      entry = { flags: this.parse(res.Parameter?.Value, name), expiresAt: this.now() + this.ttlMs, good: true };
    } catch (err) {
      const errName = (err as { name?: string })?.name;
      if (errName === 'ParameterNotFound') {
        entry = { flags: {}, expiresAt: this.now() + this.ttlMs, good: true };
      } else {
        this.logger.warn(`runtime flags: reading ${name} failed (${errName ?? 'error'}); keeping the last good value`);
        entry = { flags: previous?.good ? previous.flags : {}, expiresAt: this.now() + this.ttlMs, good: previous?.good ?? false };
      }
    }
    this.cache.set(service, entry);
    return entry;
  }

  private parse(raw: string | undefined, name: string): FlagMap {
    if (!raw) return {};
    try {
      const value: unknown = JSON.parse(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
      const out: FlagMap = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (typeof v === 'string') out[k] = v;
      }
      return out;
    } catch {
      this.logger.warn(`runtime flags: ${name} is not a JSON object of strings; treating every flag as unset`);
      return {};
    }
  }

  private fromOverride(raw: string, service: string): FlagMap {
    try {
      const all: unknown = JSON.parse(raw);
      const section = all && typeof all === 'object' ? (all as Record<string, unknown>)[service] : undefined;
      return section && typeof section === 'object' && !Array.isArray(section)
        ? this.parse(JSON.stringify(section), 'CORE_FLAGS_JSON')
        : {};
    } catch {
      this.logger.warn('runtime flags: CORE_FLAGS_JSON is not valid JSON; treating every flag as unset');
      return {};
    }
  }

  private ssm(): Pick<SSMClient, 'send'> {
    if (!this.client) this.client = new SSMClient({ maxAttempts: 2 });
    return this.client;
  }
}

let shared: RuntimeFlags | undefined;

/** The process-wide reader used by services. */
export function runtimeFlags(): RuntimeFlags {
  if (!shared) shared = new RuntimeFlags();
  return shared;
}

/** Shorthand: `await flag('academics', 'familiesStaffOnly')`. */
export function flag(service: string, key: string, defaultMode: FlagMode = 'off'): Promise<FlagMode> {
  return runtimeFlags().get(service, key, defaultMode);
}
