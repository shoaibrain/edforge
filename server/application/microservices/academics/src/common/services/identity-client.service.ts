/**
 * Identity Client Service
 * 
 * HTTP client for calling the Identity Service from Academics Service.
 * Uses circuit breaker and retry strategy for resilience.
 */

import { pdfRenderer } from '@app/common-utils/lazy-pdf';
import type { ShiftBellHours } from '../../sections/period-hours';
import { ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { maskEmail } from '@app/logger';
import { HttpClientService, RequestContext } from '@app/http-client';
import { recordScopeEmailFallback, scopeEmailFallbackEnabled } from '../utils/scope-metrics';

import {
  type AttendancePolicy,
  type CalendarBlockListItemDto,
  type CalendarDateResponseDto,
  type GradingPeriodResponseDto,
  type SchoolLeaveListResponse,
} from '@aibrains/shared-types';
import type { Archetype as PdfArchetype, DocType, SchoolBrandingSource } from '@aibrains/pdf-renderer';
// NOTE: `getDescriptor` / `hasDescriptor` are runtime imports, so academics
// bundles @react-pdf transitively through @aibrains/pdf-renderer (~3 MB).
// Converting these two to a descriptor-only entry point is tracked in the
// cost-redesign plan (C0.7 follow-up); the type imports above are already erased.

/**
 * School response from Identity Service
 */
export interface SchoolResponse {
  schoolId: string;
  schoolCode: string;
  /**
   * External government/EMIS school code (e.g. Nepal IEMIS). Required for
   * PABSON tenants, optional elsewhere. Present when the identity service
   * has populated it on the School entity.
   */
  emisSchoolCode?: string;
  name: string;
  shortName?: string;
  schoolType: string;
  gradeRange: {
    start: string;
    end: string;
  };
  /**
   * Phase 1 — the authoritative list of grade-level codes the school
   * operates (subset of `ORDERED_GRADES`). Identity backfills this from
   * `gradeRange.start..gradeRange.end` for legacy rows, so consumers can
   * trust it's populated on every response. Used by ELS.1 to validate
   * `Exam.gradeLevels[]` ⊆ school's enabled set.
   */
  enabledGradeLevels?: string[];
  phone?: string;
  address?: Record<string, unknown>;
  contactInfo?: { primaryPhone?: string };
  status: string;
  timezone: string;
  locale: string;
  academicCalendarType: 'semester' | 'quarter' | 'trimester';
  currentAcademicYearId?: string;
}

/**
 * Academic year response from Identity Service
 */
export interface AcademicYearResponse {
  yearId: string;
  schoolId: string;
  name: string;
  startDate: string;
  endDate: string;
  status: string;
  isCurrent: boolean;
}

/**
 * Staff response from Identity Service
 */
/** Employment that has ended: the person cannot be given a classroom. */
export const ENDED_EMPLOYMENT: ReadonlySet<string> = new Set(['terminated', 'resigned', 'retired']);

export interface StaffResponse {
  staffId: string;
  staffUniqueId?: string;
  /** The staff member's login, when they have one. */
  userId?: string;
  firstName: string;
  lastSurname: string;
  email: string;
  role: string;
  employmentStatus: string;
  primarySchoolId?: string;
  department?: string;
  title?: string;
  /** Set when the staff member has a profile photo (R4B-6). */
  photoVersion?: string;
  photoUrl?: string;
  schoolAssignments?: Array<{
    schoolId: string;
    isPrimary: boolean;
    role?: string;
    endDate?: string;
  }>;
}

/**
 * Paginated staff list response from Identity Service
 */
export interface StaffListResponse {
  items: StaffResponse[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
}

/**
 * Academic session response from Identity Service
 */
export interface AcademicSessionResponse {
  academicSessionId: string;
  schoolId: string;
  academicYearId?: string;
  sessionName: string;
  beginDate: string;
  endDate: string;
}

/**
 * Class period response from Identity Service
 */
export interface ClassPeriodResponse {
  periodId: string;
  schoolId: string;
  classPeriodName: string;
  startTime: string;
  endTime: string;
}

export type ShiftBellSource = 'calendar_date' | 'effective_default' | 'class_periods';

/** One period of the date's bell: the per-day timing of a standalone ClassPeriod (schedule model A). */
export interface ShiftBellPeriod {
  classPeriodId: string | null;
  name: string | null;
  startTime: string | null;
  endTime: string | null;
  order: number | null;
}

export interface ShiftBell {
  bellScheduleId: string | null;
  name: string | null;
  dayType: string | null;
  source: ShiftBellSource;
  periods: ShiftBellPeriod[];
}

/** The date as identity's shift profile reads it; a field identity did not send is null. */
export interface ShiftDay {
  isInstructionalDay: boolean | null;
  /** Identity's classification of the date: weekend, holiday, vacation, exam_day, regular. An exam window can mark a weekend instructional, so the school week is read from here. */
  classification?: string | null;
  bell: ShiftBell | null;
  /** #1638 B3/B5 — grades whose bell that day differs from `bell`. */
  gradeBells: Array<{ gradeLevels: string[]; bell: ShiftBell }>;
}

export interface LeaveCoverRow {
  leaveId?: string;
  staffId: string;
  staffName?: string;
  substituteStaffId?: string;
  substituteName?: string;
  startDate: string;
  endDate: string;
  /** #2696 — cover of single periods; wins over `substituteStaffId` for its period. */
  classCover?: Array<{ date: string; sectionId: string; classPeriodId: string; substituteStaffId: string; substituteName?: string }>;
}

const BELL_SOURCES: readonly string[] = ['calendar_date', 'effective_default', 'class_periods'];
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const hhmm = (v: unknown): string | null => {
  const m = typeof v === 'string' ? /^(\d{1,2}):(\d{2})/.exec(v) : null;
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return `${m[1].padStart(2, '0')}:${m[2]}`;
};
const isoDay = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

function parseShiftBell(raw: unknown): ShiftBell | null {
  const b = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  return b && typeof b.source === 'string' && BELL_SOURCES.includes(b.source)
    ? {
        bellScheduleId: str(b.bellScheduleId),
        name: str(b.name),
        dayType: str(b.dayType),
        source: b.source as ShiftBellSource,
        periods: (Array.isArray(b.periods) ? b.periods : [])
          .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object')
          .map((p) => ({
            classPeriodId: str(p.classPeriodId),
            name: str(p.name),
            startTime: hhmm(p.startTime),
            endTime: hhmm(p.endTime),
            order: typeof p.order === 'number' && Number.isFinite(p.order) ? p.order : null,
          })),
      }
    : null;
}

export function parseShiftDay(raw: unknown): ShiftDay {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const gradeBells = (Array.isArray(r.gradeBells) ? r.gradeBells : []).flatMap((g) => {
    const e = (g && typeof g === 'object' ? g : {}) as Record<string, unknown>;
    const bell = parseShiftBell(e.bell);
    const gradeLevels = Array.isArray(e.gradeLevels) ? e.gradeLevels.map(str).filter((v): v is string => v !== null) : [];
    return bell && gradeLevels.length > 0 ? [{ gradeLevels, bell }] : [];
  });
  return { isInstructionalDay: typeof r.isInstructionalDay === 'boolean' ? r.isInstructionalDay : null, classification: typeof r.classification === 'string' ? r.classification : null, bell: parseShiftBell(r.bell), gradeBells };
}

export function parseLeaveCoverRows(items: unknown): LeaveCoverRow[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    const l = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const staffId = str(l.staffId);
    const startDate = isoDay(l.startDate);
    const endDate = isoDay(l.endDate);
    if (!staffId || !startDate || !endDate || (l.status !== undefined && l.status !== 'approved')) return [];
    const leaveId = str(l.leaveId);
    const staffName = str(l.staffName);
    const substituteStaffId = str(l.substituteStaffId);
    const substituteName = str(l.substituteName) ?? str(l.substituteStaffName);
    const classCover = (Array.isArray(l.classCover) ? l.classCover : []).flatMap((entry) => {
      const c = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
      const date = isoDay(c.date);
      const sectionId = str(c.sectionId);
      const classPeriodId = str(c.classPeriodId);
      const substitute = str(c.substituteStaffId);
      const name = str(c.substituteName);
      return date && sectionId && classPeriodId && substitute
        ? [{ date, sectionId, classPeriodId, substituteStaffId: substitute, ...(name && { substituteName: name }) }]
        : [];
    });
    return [{
      staffId, startDate, endDate,
      ...(classCover.length > 0 && { classCover }),
      ...(leaveId && { leaveId }),
      ...(staffName && { staffName }),
      ...(substituteStaffId && { substituteStaffId }),
      ...(substituteName && { substituteName }),
    }];
  });
}

/** Identity's `GET /schools/:schoolId/branding` (the fields printed documents use). */
/** #2392 — identity's staff attendance range answer, narrowed to one date and read tolerantly. */
export function parseStaffAttendanceDay(raw: unknown, date: string): { enabled: boolean; entries: Array<{ staffId: string; status: string }> | null } {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const days = Array.isArray(r.days) ? r.days : [];
  const day = days.find((d) => !!d && typeof d === 'object' && (d as Record<string, unknown>).date === date) as Record<string, unknown> | undefined;
  const entries = day && Array.isArray(day.entries)
    ? day.entries.flatMap((e) => {
      const o = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>;
      const staffId = str(o.staffId);
      const status = str(o.status);
      return staffId && status ? [{ staffId, status }] : [];
    })
    : null;
  return { enabled: r.enabled === true, entries };
}

export interface SchoolBrandingFetchResponse {
  branding: (NonNullable<SchoolBrandingSource['branding']> & { brandingVersionId?: string }) | null;
  urls?: SchoolBrandingSource['urls'];
}

/**
 * Location response from Identity Service
 */
export interface LocationResponse {
  locationId: string;
  schoolId: string;
  roomNumber: string;
  locationType: string;
  buildingName?: string;
  capacity?: number;
  isActive?: boolean;
}

/**
 * Calendar date response from Identity Service
 */
export interface CalendarDateResponse {
  calendarDateId: string;
  schoolId: string;
  date: string;
  isInstructionalDay: boolean;
  isHoliday: boolean;
  isWeekend: boolean;
  dayOfWeek: string;
  calendarEvents?: Array<{
    description?: string;
    isAllDay?: boolean;
    eventType: string;
  }>;
  blockName?: string;
  subEventName?: string;
}

/**
 * Parent account response from Identity Service
 */
export interface ParentAccountResponse {
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  schoolId: string;
  studentId: string;
  schoolRole: 'Parent';
  status: string;
  /** CORE-5.B12 — an existing account was reused; no invitation was sent. */
  reused?: boolean;
  inviteSent?: boolean;
}

/**
 * Student account response from Identity Service
 */
export interface StudentAccountResponse {
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  schoolId: string;
  studentId: string;
  schoolRole: 'Student';
  status: string;
}

/** Cache entry for user role lookups */
interface RoleCacheEntry {
  data: { role: string; roles?: string[]; staffId?: string } | null;
  cachedAt: number;
}

/**
 * Identity-side response for `GET /schools/:schoolId/pdf-templates/:docType/current`.
 *
 * Mirrors `PdfTemplateCurrentResponse` exported from the identity service's
 * pdf-templates module. Declared locally (NOT imported from identity)
 * because cross-service type imports are forbidden — identity is HTTP-only.
 * The contract is shipped through this duplicated shape; identity-side
 * changes must update both sides in lockstep (same convention as
 * `SchoolResponse` above).
 *
 * Sprint C.1.4.
 */
export interface PdfTemplateCurrentResponse {
  docType: DocType;
  templateConfig: Record<string, unknown>;
  source: 'persisted' | 'default';
  templateId?: string;
  configVersion?: number;
}

/**
 * Cache entry for `getCurrentTemplate`. Stores the resolved response with
 * a wall-clock timestamp for TTL semantics. Sprint C.1.4.
 */
interface TemplateCacheEntry {
  response: PdfTemplateCurrentResponse;
  cachedAt: number;
}

/** Cross-request template cache TTL — 60s. */
const TEMPLATE_CACHE_TTL_MS = 60_000;
/** Cap on cached template entries; LRU-evict oldest on overflow. */
const TEMPLATE_CACHE_MAX_ENTRIES = 100;

const ROLE_CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutes (reduced from 10 to limit staleness on role changes)

/**
 * Per-request cache for identity-service school lookups.
 *
 * IEMIS bulk imports (and any batch op that creates N students for the
 * same school) previously invoked `getSchool` once per row, pinning the
 * commit phase on N inter-service HTTP round-trips. This wrapper memoizes
 * the School response for the lifetime of a single request/operation,
 * collapsing N lookups to 1.
 *
 * NOT a long-lived cache — construct a fresh instance at the top of each
 * request handler (or SQS message handler) and hand it down to callees.
 * Staleness is impossible because the cache is thrown away with the
 * request context.
 */
export class RequestScopedSchoolCache {
  private readonly cache = new Map<string, Promise<SchoolResponse>>();
  private hits = 0;
  private misses = 0;

  constructor(
    private readonly identityClient: Pick<IdentityClientService, 'getSchool'>,
  ) {}

  /**
   * Returns a cached School response or fetches on cache miss. Concurrent
   * callers for the same schoolId share the in-flight promise — avoids
   * the classic "N parallel creates stampede the backend" footgun.
   */
  async getSchool(schoolId: string, context: RequestContext): Promise<SchoolResponse> {
    const existing = this.cache.get(schoolId);
    if (existing) {
      this.hits++;
      return existing;
    }
    this.misses++;
    const pending = this.identityClient.getSchool(schoolId, context);
    this.cache.set(schoolId, pending);
    // If the underlying call fails, evict so later callers can retry.
    pending.catch(() => this.cache.delete(schoolId));
    return pending;
  }

  stats(): { hits: number; misses: number } {
    return { hits: this.hits, misses: this.misses };
  }
}

const TENANT_TIMEZONE_TTL_MS = 5 * 60_000;
const tenantTimezoneCache = new Map<string, { timeZone: string; at: number }>();

/** Identity adds the signature, seal and letterhead images only for our own services. */
function paperAssetHeaders(): Record<string, string> {
  const key = process.env.INTERNAL_API_KEY;
  return key ? { 'x-internal-api-key': key } : {};
}

/** Identity's cap on `GET /schools/:schoolId/staff/names`. */
const STAFF_NAMES_PER_CALL = 50;

@Injectable()
export class IdentityClientService {
  private readonly logger = new Logger(IdentityClientService.name);
  private readonly identityServiceUrl: string;
  /** In-memory cache for user role lookups (avoids repeated Identity Service calls) */
  private readonly roleCache = new Map<string, RoleCacheEntry>();
  /**
   * In-memory cache for per-(tenant,school,docType) PDF template lookups
   * (60s TTL, 100-entry LRU). Sprint C.1.4. See `getCurrentTemplate`.
   */
  private readonly templateCache = new Map<string, TemplateCacheEntry>();
  /**
   * Single-flight dedup for in-flight `getCurrentTemplate` fetches.
   *
   * **Sprint C.1.4 (CodeRabbit catch).** Without this map, N concurrent
   * callers on a cache miss each fire one identity-service GET. The
   * RequestScopedSchoolCache in this same file uses the same Promise-
   * storing pattern to dedupe the IEMIS-779-row stampede class; we use
   * it here for the analogous batch-render stampede class (e.g., finance
   * generating PDFs for a whole AY at once).
   *
   * Key uses the same `${tenantId}:${schoolId}:${docType}` shape as
   * `templateCache`. Cleared on settle (success OR rejection) so a
   * failed fetch doesn't pin the slot.
   */
  private readonly pendingPdfTemplateRequests = new Map<string, Promise<PdfTemplateCurrentResponse>>();

  // Timeout and retry configuration for permission checks
  private readonly REQUEST_TIMEOUT = 5000; // 5 seconds
  private readonly MAX_RETRIES = 2;
  private readonly BACKOFF_BASE = 100; // ms

  constructor(private readonly httpClient: HttpClientService) {
    // Use ECS Service Connect DNS name for internal service communication
    this.identityServiceUrl = process.env.IDENTITY_SERVICE_URL || 
      'http://identity-api.default.sc:3010';
    
    this.logger.log(`Identity Client initialized with URL: ${this.identityServiceUrl}`);
  }

  /**
   * Get the current PDF template for `(school, docType)`.
   *
   * **Sprint C.1.4** — cross-service helper consumed by render endpoints
   * (C.3.2 ReportCard in academics; C.1.5/C.1.6 invoice+receipt in finance
   * mirror this method). Wraps `GET /schools/:schoolId/pdf-templates/:docType/current`
   * on the identity service with:
   *   - **Per-process LRU cache** keyed `{tenantId}:{schoolId}:{docType}`,
   *     60s TTL, 100-entry cap. Identical config across tenants because
   *     the underlying templates change rarely (operator edits via C.2.x
   *     editor) and a 60s staleness window is acceptable trade for
   *     dropping N inter-service HTTPs per render to ~1.
   *   - **Graceful-degradation fallback** — on identity 5xx (or network
   *     failure), return `descriptor.defaults(fallbackArchetype, 'en-US')`
   *     so the calling render endpoint never 500s due to a template-fetch
   *     failure. PABSON tenants would temporarily see GENERIC defaults
   *     during an identity outage (English-only, gregorian dates); the
   *     caller can pass `fallbackArchetype: 'PABSON'` if it already knows
   *     the tenant archetype, preserving locale.
   *   - **4xx errors propagate** — 404 (unknown school), 403 (missing
   *     `pdf-templates:view`), 400 (unknown docType) are real client
   *     errors; we surface them upstream so the calling endpoint can
   *     translate to its own response envelope.
   *
   * @param options.fallbackArchetype — used only on identity 5xx (and only
   *   then). When omitted, defaults to `'GENERIC'`.
   */
  async getCurrentTemplate(
    schoolId: string,
    docType: string,
    context: RequestContext,
    options?: { fallbackArchetype?: PdfArchetype },
  ): Promise<PdfTemplateCurrentResponse> {
    const key = `${context.tenantId}:${schoolId}:${docType}`;
    const now = Date.now();
    const start = now;

    // Cache hit within TTL — LRU touch on read (delete + re-set to move
    // the entry to the most-recently-used end of the insertion-ordered Map).
    const cached = this.templateCache.get(key);
    if (cached && now - cached.cachedAt < TEMPLATE_CACHE_TTL_MS) {
      this.templateCache.delete(key);
      this.templateCache.set(key, cached);
      this.logger.debug(
        `getCurrentTemplate: cache hit schoolId=${schoolId} docType=${docType} age=${now - cached.cachedAt}ms`,
      );
      return cached.response;
    }

    // Single-flight dedup — if another caller is already fetching this key,
    // await their result instead of firing a duplicate HTTP. Cleared on
    // settle below via `.finally`. (CodeRabbit Sprint C.1.4 fix.)
    const inFlight = this.pendingPdfTemplateRequests.get(key);
    if (inFlight) {
      this.logger.debug(
        `getCurrentTemplate: in-flight share schoolId=${schoolId} docType=${docType}`,
      );
      return inFlight;
    }

    // Fetch from identity. encodeURIComponent on each path segment is
    // defensive — schoolId is a UUID and docType is an enum string today,
    // both safe — but encoding fences against future reuse with untrusted
    // input that could otherwise smuggle `..%2F` path-traversal or break
    // routing. (CodeRabbit Sprint C.1.4 fix.)
    const url =
      `${this.identityServiceUrl}/schools/${encodeURIComponent(schoolId)}` +
      `/pdf-templates/${encodeURIComponent(docType)}/current`;
    const fetchPromise: Promise<PdfTemplateCurrentResponse> = (async () => {
      // Errors reject this promise and propagate to the outer catch (5xx
      // fallback + 4xx propagation) when it is awaited below.
      const response = await this.httpClient.get<PdfTemplateCurrentResponse>(
        url,
        {},
        context,
      );
      // **LRU refresh-order fix** — JS Map.set on an EXISTING key updates
      // the value but does NOT move the entry in insertion order. An
      // expired entry that gets refreshed would otherwise stay at its
      // original (now oldest) position and get evicted on the next
      // overflow sweep despite being just-fetched. Delete first to
      // force MRU placement on re-insert. (CodeRabbit Sprint C.1.4 fix.)
      this.templateCache.delete(key);
      this.templateCache.set(key, { response: response.data, cachedAt: now });
      // Evict oldest entries (insertion-order = LRU) while over cap.
      while (this.templateCache.size > TEMPLATE_CACHE_MAX_ENTRIES) {
        const oldestKey = this.templateCache.keys().next().value;
        if (oldestKey === undefined) break;
        this.templateCache.delete(oldestKey);
      }
      this.logger.debug(
        `getCurrentTemplate: ${response.data.source} schoolId=${schoolId} docType=${docType} ${Date.now() - start}ms`,
      );
      return response.data;
    })();
    this.pendingPdfTemplateRequests.set(key, fetchPromise);
    // Clear the slot on settle so a failed fetch doesn't pin in-flight state.
    // Uses `.then(cleanup, cleanup)` rather than `.finally()` because
    // `.finally()` re-throws the underlying rejection on its chained
    // promise — which would surface as an UnhandledPromiseRejection in
    // tests since this cleanup chain is not awaited. The two-arg `.then`
    // swallows both outcomes (cleanup is the same handler either way);
    // the original `fetchPromise` is still awaited below and its rejection
    // is caught by the outer try.
    const cleanup = () => {
      // Only delete if the slot still holds our promise — guards against
      // the unlikely case where another code path stored a newer promise
      // on the same key while this one was settling.
      if (this.pendingPdfTemplateRequests.get(key) === fetchPromise) {
        this.pendingPdfTemplateRequests.delete(key);
      }
    };
    void fetchPromise.then(cleanup, cleanup);

    try {
      return await fetchPromise;
    } catch (error: any) {
      const status = error?.response?.status;
      // 5xx (or network failure with no status code) → degrade gracefully.
      // 4xx is a real client error — propagate so the caller renders the
      // right diagnostic in its own response envelope.
      if (status === undefined || status >= 500) {
        this.logger.warn(
          `getCurrentTemplate: identity ${status ?? 'NETWORK'} on schoolId=${schoolId} docType=${docType}; ` +
            `returning descriptor default (fallbackArchetype=${options?.fallbackArchetype ?? 'GENERIC'})`,
        );
        return this.synthesizeDescriptorDefault(docType, options?.fallbackArchetype);
      }
      this.logger.debug(
        `getCurrentTemplate: schoolId=${schoolId} docType=${docType} status=${status} ${Date.now() - start}ms`,
      );
      throw error;
    }
  }

  /**
   * Build a `PdfTemplateCurrentResponse` from the renderer's descriptor
   * defaults — used by `getCurrentTemplate`'s 5xx fallback path AND callable
   * by tests for assertion. Throws `ServiceUnavailableException` when the
   * requested `docType` isn't a known descriptor (unrecoverable — can't
   * synthesize a default for a type we don't know).
   *
   * Sprint C.1.4.
   */
  private synthesizeDescriptorDefault(
    docType: string,
    fallbackArchetype?: PdfArchetype,
  ): PdfTemplateCurrentResponse {
    if (!pdfRenderer().hasDescriptor(docType as DocType)) {
      throw new ServiceUnavailableException(
        `Identity service unavailable AND docType '${docType}' is not a known descriptor — ` +
          `cannot synthesize fallback config. Known docTypes are registered in @aibrains/pdf-renderer.`,
      );
    }
    const archetype = fallbackArchetype ?? 'GENERIC';
    const descriptor = pdfRenderer().getDescriptor(docType as DocType);
    return {
      docType: docType as DocType,
      templateConfig: descriptor.defaults(archetype, 'en-US') as unknown as Record<string, unknown>,
      source: 'default',
    };
  }

  /**
   * Test-only escape hatch — clears the template cache. Useful in jest
   * spec setup to avoid cross-test leakage. Not exposed via Nest DI.
   *
   * Sprint C.1.4.
   */
  _clearTemplateCacheForTest(): void {
    this.templateCache.clear();
  }

  /**
   * Get school by ID
   */
  async getSchool(schoolId: string, context: RequestContext): Promise<SchoolResponse> {
    const start = Date.now();
    this.logger.debug(`getSchool: schoolId=${schoolId}`);
    try {
      const response = await this.httpClient.get<SchoolResponse>(
        `${this.identityServiceUrl}/schools/${schoolId}`,
        {},
        context
      );
      this.logger.debug(`getSchool: schoolId=${schoolId} status=200 ${Date.now() - start}ms`);
      return response.data;
    } catch (error: any) {
      this.logger.debug(`getSchool: schoolId=${schoolId} status=${error.response?.status || 'ERR'} ${Date.now() - start}ms`);
      this.handleError(error, 'getSchool', schoolId);
      throw error;
    }
  }

  /**
   * Validate school exists
   */
  async validateSchoolExists(schoolId: string, context: RequestContext): Promise<boolean> {
    try {
      await this.getSchool(schoolId, context);
      return true;
    } catch (error: any) {
      if (error.response?.status === 404) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Get current academic year for a school
   */
  async getCurrentAcademicYear(schoolId: string, context: RequestContext): Promise<AcademicYearResponse | null> {
    const start = Date.now();
    this.logger.debug(`getCurrentAcademicYear: schoolId=${schoolId}`);
    try {
      const response = await this.httpClient.get<AcademicYearResponse>(
        `${this.identityServiceUrl}/schools/${schoolId}/academic-years/current`,
        {},
        context
      );
      this.logger.debug(`getCurrentAcademicYear: schoolId=${schoolId} yearId=${response.data?.yearId} ${Date.now() - start}ms`);
      return response.data;
    } catch (error: any) {
      if (error.response?.status === 404) {
        this.logger.debug(`getCurrentAcademicYear: schoolId=${schoolId} not found (404) ${Date.now() - start}ms`);
        return null;
      }
      this.handleError(error, 'getCurrentAcademicYear', schoolId);
      throw error;
    }
  }

  /** One academic year of the school, or null when it does not exist. */
  async getAcademicYear(schoolId: string, yearId: string, context: RequestContext): Promise<AcademicYearResponse | null> {
    try {
      const response = await this.httpClient.get<AcademicYearResponse>(
        `${this.identityServiceUrl}/schools/${schoolId}/academic-years/${yearId}`,
        {},
        context,
      );
      return response.data;
    } catch (error) {
      if ((error as { response?: { status?: number } }).response?.status === 404) return null;
      this.handleError(error, 'getAcademicYear', `${schoolId}/${yearId}`);
    }
  }


  async getPresence(
    userIds: string[],
    context: RequestContext,
  ): Promise<Array<{ userId: string; band: 'today' | 'week' | 'older' | 'never'; lastSeenAt?: string; coarse?: boolean }>> {
    if (!userIds.length) {
      return [];
    }
    try {
      const response = await this.httpClient.get<{
        items: Array<{ userId: string; band: 'today' | 'week' | 'older' | 'never'; lastSeenAt?: string; coarse?: boolean }>;
      }>(
        `${this.identityServiceUrl}/users/summary`,
        { params: { view: 'presence', userIds: userIds.join(',') } },
        context,
      );
      return response.data.items;
    } catch (error) {
      this.handleError(error, 'getPresence', 'presence');
      throw error;
    }
  }

  /**
   * Get all academic years for a school
   */
  async getAcademicYears(
    schoolId: string, 
    context: RequestContext
  ): Promise<AcademicYearResponse[]> {
    try {
      const response = await this.httpClient.get<{ items: AcademicYearResponse[] }>(
        `${this.identityServiceUrl}/schools/${schoolId}/academic-years`,
        { params: { limit: 200 } },
        context
      );
      return response.data.items;
    } catch (error: any) {
      this.handleError(error, 'getAcademicYears', schoolId);
      throw error;
    }
  }

  /**
   * CF-04: list active grading periods for an academic year (uses calendar:view).
   */
  async getGradingPeriods(
    schoolId: string,
    academicYearId: string,
    context: RequestContext,
  ): Promise<Array<{ termId: string; name: string; startDate: string; endDate: string; isActive?: boolean; examStartDate?: string; examEndDate?: string }>> {
    try {
      const response = await this.httpClient.get<{
        items: Array<{ termId: string; name: string; startDate: string; endDate: string; isActive?: boolean; examStartDate?: string; examEndDate?: string }>;
      }>(
        `${this.identityServiceUrl}/schools/${schoolId}/academic-years/${academicYearId}/grading-periods`,
        {},
        context,
      );
      return response.data.items ?? [];
    } catch (error: any) {
      if (error?.response?.status === 404) return [];
      this.handleError(error, 'getGradingPeriods', `${schoolId}/${academicYearId}`);
      throw error;
    }
  }

  /** The grading-periods read as identity answers it, one page: `hasMore` means it is not the whole list. */
  async readGradingPeriods(
    schoolId: string,
    academicYearId: string,
    context: RequestContext,
  ): Promise<{ items: GradingPeriodResponseDto[]; hasMore: boolean }> {
    try {
      const response = await this.httpClient.get<{ items?: GradingPeriodResponseDto[]; hasMore?: boolean }>(
        `${this.identityServiceUrl}/schools/${schoolId}/academic-years/${academicYearId}/grading-periods`,
        {},
        context,
      );
      return { items: response.data.items ?? [], hasMore: !!response.data.hasMore };
    } catch (error) {
      this.handleError(error, 'readGradingPeriods', `${schoolId}/${academicYearId}`);
    }
  }

  /** The calendar-dates read as identity answers it: every year's rows between two dates. */
  async readCalendarDates(
    schoolId: string,
    query: { from: string; to: string; limit: number },
    context: RequestContext,
  ): Promise<{ items: CalendarDateResponseDto[]; hasMore: boolean }> {
    try {
      const qs = new URLSearchParams({ ...query, limit: String(query.limit) }).toString();
      const response = await this.httpClient.get<{ items?: CalendarDateResponseDto[]; hasMore?: boolean }>(
        `${this.identityServiceUrl}/schools/${schoolId}/calendar-dates?${qs}`,
        {},
        context,
      );
      return { items: response.data.items ?? [], hasMore: !!response.data.hasMore };
    } catch (error) {
      this.handleError(error, 'readCalendarDates', schoolId);
    }
  }

  /** The leaders' approved-leave read as identity answers it. */
  async readApprovedSchoolLeave(
    schoolId: string,
    query: { from: string; to: string },
    context: RequestContext,
  ): Promise<SchoolLeaveListResponse> {
    try {
      const qs = new URLSearchParams({ ...query, status: 'approved' }).toString();
      const response = await this.httpClient.get<Partial<SchoolLeaveListResponse>>(
        `${this.identityServiceUrl}/schools/${schoolId}/leave?${qs}`,
        {},
        context,
      );
      return { items: response.data.items ?? [], truncated: !!response.data.truncated };
    } catch (error) {
      this.handleError(error, 'readApprovedSchoolLeave', schoolId);
    }
  }

  /**
   * B2 / CF-07: record on the academic year in identity (via InternalApiKeyGuard)
   * that year-end enrollment close completed cleanly, unlocking active -> completed
   * without making enrollmentsClosedAt client-writable.
   */
  async markAcademicYearEnrollmentsClosed(
    schoolId: string,
    academicYearId: string,
    closedAt: string,
    context: RequestContext,
  ): Promise<void> {
    const internalKey = process.env.INTERNAL_API_KEY;
    if (!internalKey) {
      throw new Error('INTERNAL_API_KEY is not configured');
    }
    await this.httpClient.post(
      `${this.identityServiceUrl}/internal/academic-years/${academicYearId}/enrollments-closed`,
      { schoolId, closedAt },
      { headers: { 'x-internal-api-key': internalKey } },
      context,
    );
  }

  /**
   * Get staff member by ID
   */
  async getStaff(staffId: string, context: RequestContext): Promise<StaffResponse> {
    try {
      const response = await this.httpClient.get<StaffResponse>(
        `${this.identityServiceUrl}/staff/${staffId}`,
        {},
        context
      );
      return response.data;
    } catch (error: any) {
      this.handleError(error, 'getStaff', staffId);
    }
  }

  /** #2379 — a user's display name, to sign a comment with; undefined when it cannot be read. */
  async displayNameOf(userId: string, context: RequestContext): Promise<string | undefined> {
    try {
      const response = await this.httpClient.get<{ displayName: string | null }>(
        `${this.identityServiceUrl}/users/${encodeURIComponent(userId)}/display-name`,
        {},
        context,
      );
      return response.data?.displayName ?? undefined;
    } catch (error) {
      this.logger.warn(`displayNameOf: lookup failed for ${userId}: ${(error as Error).message}`);
      return undefined;
    }
  }

  /**
   * Whether `userId` is a user of the caller's tenant (CORE-3.B02). Uses the
   * intra-tenant `GET /users/:id/display-name`, which any signed-in user may
   * call and which answers null for an unknown id; `GET /users/:id` is
   * self-or-TenantAdmin and would refuse a Principal. A transport failure
   * throws rather than reading as "no such user".
   */
  async userExistsInTenant(userId: string, context: RequestContext): Promise<boolean> {
    try {
      const response = await this.httpClient.get<{ displayName: string | null }>(
        `${this.identityServiceUrl}/users/${encodeURIComponent(userId)}/display-name`,
        {},
        context,
      );
      return response.data?.displayName != null;
    } catch (error) {
      const failure = error as { response?: { status?: number }; message?: string };
      if (failure.response?.status === 404) return false;
      this.logger.warn(`userExistsInTenant: lookup failed for ${userId}: ${failure.message}`);
      throw new ServiceUnavailableException('The user could not be looked up; try again');
    }
  }

  /** A user's display name for labelling what they wrote; undefined when unknown or unreadable. */
  async getUserDisplayName(userId: string, context: RequestContext): Promise<string | undefined> {
    try {
      const response = await this.httpClient.get<{ displayName: string | null }>(
        `${this.identityServiceUrl}/users/${encodeURIComponent(userId)}/display-name`,
        {},
        context,
      );
      return response.data?.displayName ?? undefined;
    } catch (error) {
      this.logger.warn(`getUserDisplayName: lookup failed for ${userId}: ${(error as Error).message}`);
      return undefined;
    }
  }

  /**
   * CORE-5.B10/5.B11 — the tenant user with this email, as identity's
   * school-scoped lookup returns it, or null when there is none (404). A
   * refusal is 403 REPAIR_LINK_FORBIDDEN; any other failure is 503.
   */
  async lookupSchoolUser(
    schoolId: string,
    email: string,
    context: RequestContext,
  ): Promise<{ userId: string; accountStatus: string; studentLogin?: boolean } | null> {
    try {
      const response = await this.httpClient.get<{ userId: string; accountStatus: string; studentLogin?: boolean }>(
        `${this.identityServiceUrl}/schools/${encodeURIComponent(schoolId)}/users/lookup?email=${encodeURIComponent(email)}`,
        {},
        context,
      );
      return response.data;
    } catch (error) {
      const status = (error as { response?: { status?: number } }).response?.status;
      if (status === 404) return null;
      if (status === 403) throw new ForbiddenException({ code: 'REPAIR_LINK_FORBIDDEN', message: 'Only TenantAdmin, or the Principal or VicePrincipal of the school, can repair a portal link' });
      this.logger.warn(`lookupSchoolUser failed: status=${status ?? 'none'}`);
      throw new ServiceUnavailableException('The user lookup failed; try again');
    }
  }

  /**
   * #2381 — the userIds holding `role` at the school (identity's school users
   * list, GSI3; any role a row holds matches). Readable by TenantAdmin and the
   * school's Principal or VicePrincipal. Up to `max` users; throws on failure.
   */
  async listSchoolUserIds(schoolId: string, role: string, context: RequestContext, max = 50): Promise<string[]> {
    const response = await this.httpClient.get<{ users?: Array<{ userId?: string }> }>(
      `${this.identityServiceUrl}/schools/${encodeURIComponent(schoolId)}/users`,
      { params: { role, limit: max } },
      context,
    );
    return (response.data?.users ?? []).map((u) => u.userId).filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, max);
  }

  /**
   * The staffId on the caller's own identity user record. `GET /users/:id`
   * allows self-access, and every scope is resolved for the caller.
   * `failed` is set when the lookup itself failed (anything but a 404).
   */
  async getOwnStaffId(userId: string, context: RequestContext): Promise<{ staffId?: string; failed: boolean }> {
    try {
      const response = await this.httpClient.get<{ staffId?: string }>(
        `${this.identityServiceUrl}/users/${userId}`,
        {},
        context,
      );
      return { staffId: response.data?.staffId || undefined, failed: false };
    } catch (error: any) {
      if (error.response?.status === 404) return { failed: false };
      this.logger.warn(`Own staff link lookup failed for ${userId}: ${error.message}`);
      return { failed: true };
    }
  }

  /**
   * Names and roles of named staff, through identity's messaging-safe
   * `GET /schools/:schoolId/staff/names` (any role at the school may ask,
   * families included; only current staff there come back). 50 ids a call.
   * Throws when identity cannot answer, including while its switch is off.
   */
  async getStaffNames(schoolId: string, staffIds: string[], context: RequestContext): Promise<Map<string, { name: string; role?: string }>> {
    const out = new Map<string, { name: string; role?: string }>();
    const ids = [...new Set(staffIds)];
    for (let i = 0; i < ids.length; i += STAFF_NAMES_PER_CALL) {
      const response = await this.httpClient.get<{ items?: Array<{ staffId: string; name: string; role?: string }> }>(
        `${this.identityServiceUrl}/schools/${encodeURIComponent(schoolId)}/staff/names`,
        { params: { ids: ids.slice(i, i + STAFF_NAMES_PER_CALL).join(',') } },
        context,
      );
      for (const item of response.data?.items ?? []) out.set(item.staffId, { name: item.name, ...(item.role ? { role: item.role } : {}) });
    }
    return out;
  }

  /**
   * Get staff member by email (User-to-Staff bridge)
   */
  async getStaffByEmail(email: string, context: RequestContext): Promise<StaffResponse | null> {
    try {
      const response = await this.httpClient.get<StaffResponse>(
        `${this.identityServiceUrl}/staff/by-email`,
        { params: { email } },
        context
      );
      return response.data;
    } catch (error: any) {
      if (error.response?.status === 404) {
        return null;
      }
      this.handleError(error, 'getStaffByEmail', email);
    }
  }

  /**
   * Get all staff for a school
   */
  async getSchoolStaff(
    schoolId: string,
    context: RequestContext,
    filters?: { role?: string; employmentStatus?: string; limit?: number; cursor?: string },
  ): Promise<StaffListResponse> {
    try {
      const params: Record<string, any> = {};
      if (filters?.role) params.role = filters.role;
      if (filters?.employmentStatus) params.employmentStatus = filters.employmentStatus;
      if (filters?.limit) params.limit = filters.limit;
      if (filters?.cursor) params.cursor = filters.cursor;

      const response = await this.httpClient.get<StaffListResponse>(
        `${this.identityServiceUrl}/schools/${schoolId}/staff`,
        { params },
        context
      );
      return response.data;
    } catch (error: any) {
      this.handleError(error, 'getSchoolStaff', schoolId);
    }
  }

  /**
   * #1777 — a staff member's profile photo bytes through identity's own read
   * (`GET /staff/:staffId/photo`, StaffPhotoReadGuard decides on the caller's
   * token); null when there is none or identity refuses.
   */
  async getStaffPhoto(staffId: string, version: string | undefined, context: RequestContext): Promise<Buffer | null> {
    try {
      const response = await this.httpClient.get<ArrayBuffer>(
        `${this.identityServiceUrl}/staff/${encodeURIComponent(staffId)}/photo`,
        // API Gateway passes the image through as bytes only when the request accepts an image type.
        { params: version ? { v: version } : {}, responseType: 'arraybuffer', headers: { Accept: 'image/*' } },
        context,
      );
      return Buffer.from(response.data);
    } catch (error: any) {
      const status = error?.response?.status ?? error?.status;
      if (status === 404 || status === 403) return null;
      this.handleError(error, 'getStaffPhoto', staffId);
      throw error;
    }
  }

  /** Names of named staff who are current at the school; empty when it cannot be read (`acadStaffNamesRead` off included). */
  async staffNamesAtSchool(schoolId: string, staffIds: string[], context: RequestContext): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    try {
      for (let i = 0; i < staffIds.length; i += 50) {
        const response = await this.httpClient.get<{ items: Array<{ staffId: string; name: string }> }>(
          `${this.identityServiceUrl}/schools/${encodeURIComponent(schoolId)}/staff/names?ids=${staffIds.slice(i, i + 50).map(encodeURIComponent).join(',')}`,
          {},
          context,
        );
        for (const item of response.data?.items ?? []) out.set(item.staffId, item.name);
      }
    } catch (error) {
      this.logger.warn(`staffNamesAtSchool: lookup failed: ${(error as Error).message}`);
    }
    return out;
  }

  /** The staff member, or null when there is none (404). Other failures throw. */
  async getStaffIfExists(staffId: string, context: RequestContext): Promise<StaffResponse | null> {
    try {
      return await this.getStaff(staffId, context);
    } catch (error: any) {
      if (error.response?.status === 404 || error instanceof NotFoundException) return null;
      throw error;
    }
  }

  /**
   * Validate staff member exists
   */
  async validateStaffExists(staffId: string, context: RequestContext): Promise<boolean> {
    try {
      await this.getStaff(staffId, context);
      return true;
    } catch (error: any) {
      if (error.response?.status === 404 || error instanceof NotFoundException) {
        return false;
      }
      throw error;
    }
  }

  // ============================================
  // RBAC Permission Check
  // ============================================

  /**
   * Check if a user has permission for a specific resource:action at a school.
   * Calls the identity service's permission check endpoint.
   *
   * Fail-closed: if the identity service is unavailable, access is denied.
   *
   * @returns { allowed: boolean, reason?: string }
   */
  async checkPermission(
    userId: string,
    resource: string,
    action: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const start = Date.now();
    this.logger.debug(`checkPermission: userId=${userId} ${resource}:${action} schoolId=${schoolId}`);
    for (let attempt = 0; attempt <= this.MAX_RETRIES; attempt++) {
      try {
        const response = await Promise.race([
          this.httpClient.post<{ allowed: boolean; reason?: string }>(
            `${this.identityServiceUrl}/users/${userId}/roles/permissions/check`,
            { resource, action, schoolId },
            {},
            context,
          ),
          this.timeoutPromise<never>(this.REQUEST_TIMEOUT),
        ]);
        this.logger.debug(
          `checkPermission: userId=${userId} ${resource}:${action} allowed=${response.data.allowed} attempt=${attempt} ${Date.now() - start}ms`,
        );
        return response.data;
      } catch (error: any) {
        if (attempt === this.MAX_RETRIES) {
          this.logger.error(
            `checkPermission FAILED after ${this.MAX_RETRIES + 1} attempts for ${userId}: ${resource}:${action} at ${schoolId} ${Date.now() - start}ms`,
            { error: error.message, status: error.response?.status },
          );
          return { allowed: false, reason: 'Permission check unavailable — access denied (fail-closed)' };
        }
        this.logger.debug(`checkPermission: retry attempt=${attempt + 1} for ${userId} ${resource}:${action}`);
        await this.sleep(this.BACKOFF_BASE * Math.pow(2, attempt));
      }
    }
    return { allowed: false, reason: 'Permission check unavailable' };
  }

  /** #1628 R4B-12: the caller holds `resource:action` at any of their active schools. Fail-closed. */
  async checkPermissionAnySchool(
    userId: string,
    resource: string,
    action: string,
    context: RequestContext,
  ): Promise<{ allowed: boolean; reason?: string }> {
    for (let attempt = 0; attempt <= this.MAX_RETRIES; attempt++) {
      try {
        const response = await Promise.race([
          this.httpClient.post<{ allowed: boolean; reason?: string }>(
            `${this.identityServiceUrl}/users/${userId}/roles/permissions/check`,
            { resource, action, anySchool: true },
            {},
            context,
          ),
          this.timeoutPromise<never>(this.REQUEST_TIMEOUT),
        ]);
        return response.data;
      } catch (error: any) {
        if (attempt === this.MAX_RETRIES) {
          this.logger.error(`checkPermissionAnySchool FAILED for ${userId}: ${resource}:${action}`, { status: error.response?.status });
          return { allowed: false, reason: 'Permission check unavailable — access denied (fail-closed)' };
        }
        await this.sleep(this.BACKOFF_BASE * Math.pow(2, attempt));
      }
    }
    return { allowed: false, reason: 'Permission check unavailable' };
  }

  /**
   * Get a user's role at a specific school.
   * Used by DataScopeService to determine row-level access.
   *
   * @returns Role info with optional staffId, or null if no role found
   */
  async getUserRole(
    userId: string,
    schoolId: string,
    context: RequestContext,
    email?: string,
    emailVerified?: boolean,
  ): Promise<{ role: string; roles?: string[]; staffId?: string; readOnly?: boolean; staffLinkUnread?: boolean } | null> {
    // Check cache first (avoids repeated Identity Service + staff email lookups)
    const cacheKey = `${userId}:${schoolId}`;
    const cached = this.roleCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < ROLE_CACHE_TTL_MS) {
      this.logger.debug(`getUserRole: userId=${userId} schoolId=${schoolId} cache=HIT role=${cached.data?.role || 'null'}`);
      return cached.data;
    }

    const start = Date.now();
    this.logger.debug(`getUserRole: userId=${userId} schoolId=${schoolId} cache=MISS`);

    // Step 1: Fetch role from identity service
    let role: string;
    let roles: string[];
    let readOnly = false;
    try {
      const response = await this.httpClient.get<{
        role: string;
        roles?: string[];
        userId: string;
        schoolId: string;
        departmentId?: string;
        isActive?: boolean;
        expiresAt?: string;
        readOnly?: boolean;
      }>(
        `${this.identityServiceUrl}/users/${userId}/roles/${schoolId}`,
        {},
        context,
      );
      role = response.data.role;
      readOnly = response.data.readOnly === true;
      // Every role held at the school (CORE-4.B09); older responses carry `role` only.
      roles = Array.isArray(response.data.roles) && response.data.roles.includes(role) ? response.data.roles : [role];
      // The single-school role read returns the row whatever its state, so a
      // deactivated or expired role still produced a data scope (SEC-09).
      // CORE-2.B08 treats it as no role.
      const revoked = response.data.isActive === false
        ? 'inactive'
        : response.data.expiresAt && new Date(response.data.expiresAt) <= new Date() ? 'expired' : undefined;
      if (revoked) {
        this.logger.warn(`getUserRole: no scope for ${revoked} role userId=${userId} schoolId=${schoolId}`);
        this.roleCache.set(cacheKey, { data: null, cachedAt: Date.now() });
        return null;
      }
      this.logger.debug(`getUserRole: userId=${userId} schoolId=${schoolId} role=${role} ${Date.now() - start}ms`);
    } catch (error: any) {
      if (error.response?.status === 404) {
        this.logger.debug(`getUserRole: userId=${userId} schoolId=${schoolId} no role (404) ${Date.now() - start}ms`);
        this.roleCache.set(cacheKey, { data: null, cachedAt: Date.now() });
        return null;
      }
      this.logger.error(`getUserRole HTTP failed for ${userId} at ${schoolId}: ${error.message} ${Date.now() - start}ms`);
      throw error;
    }

    // Step 2: for Teachers, resolve staffId from the caller's own user record
    // (FIN-H.4); the email lookup is a counted fallback for users with no link.
    // Without a staffId, DataScopeService assigns an empty Teacher scope.
    let staffId: string | undefined;
    if (role === 'Teacher') {
      const own = await this.getOwnStaffId(userId, context);
      staffId = own.staffId;
      if (!staffId && email && !scopeEmailFallbackEnabled()) {
        recordScopeEmailFallback('teacher', 'refused_disabled');
      } else if (!staffId && email && emailVerified !== true) {
        recordScopeEmailFallback('teacher', 'refused_unverified');
      } else if (!staffId && email) {
        try {
          const staff = await this.getStaffByEmail(email, context);
          staffId = staff?.staffId;
          if (staffId) recordScopeEmailFallback('teacher', own.failed ? 'used_after_lookup_failure' : 'used');
        } catch (error: any) {
          this.logger.warn(`Staff lookup failed for Teacher ${userId}: ${error.message}`);
        }
      }
      if (!staffId) {
        // An unread link is not "no link": caching it would leave the teacher without classes for minutes.
        if (own.failed) return { role, roles, ...(readOnly && { readOnly }), staffLinkUnread: true };
        this.logger.warn(`Teacher ${userId} has no staffId`);
      }
    }

    const result = { role, roles, staffId, ...(readOnly && { readOnly }) };
    this.roleCache.set(cacheKey, { data: result, cachedAt: Date.now() });
    return result;
  }

  /**
   * Invalidate cached role for a specific user at a school.
   * Called when a user's role changes (e.g., SchoolRoleChanged event).
   */
  invalidateRoleCache(userId: string, schoolId: string): void {
    const key = `${userId}:${schoolId}`;
    this.roleCache.delete(key);
    this.logger.debug(`Role cache invalidated for ${key}`);
  }

  // ============================================
  // Feature flags (S0.6)
  // ============================================

  // ============================================
  // Master Schedule (Sprint 3)
  // ============================================

  /**
   * Get academic session by ID
   */
  async getAcademicSession(
    schoolId: string,
    sessionId: string,
    context: RequestContext,
  ): Promise<AcademicSessionResponse | null> {
    try {
      const response = await this.httpClient.get<AcademicSessionResponse>(
        `${this.identityServiceUrl}/schools/${schoolId}/academic-sessions/${sessionId}`,
        {},
        context,
      );
      return response.data;
    } catch (error: any) {
      if (error.response?.status === 404) {
        return null;
      }
      this.handleError(error, 'getAcademicSession', sessionId);
    }
  }

  /**
   * Get class period by ID
   */
  async getClassPeriod(
    schoolId: string,
    periodId: string,
    context: RequestContext,
  ): Promise<ClassPeriodResponse | null> {
    try {
      const response = await this.httpClient.get<ClassPeriodResponse>(
        `${this.identityServiceUrl}/schools/${schoolId}/class-periods/${periodId}`,
        {},
        context,
      );
      return response.data;
    } catch (error: any) {
      if (error.response?.status === 404) {
        return null;
      }
      this.handleError(error, 'getClassPeriod', periodId);
    }
  }

  /**
   * A school's branding and short-lived asset URLs, for printed documents
   * (ACAD-3.B05). Same identity route finance's invoices and receipts use.
   */
  async getBranding(schoolId: string, context: RequestContext): Promise<SchoolBrandingFetchResponse> {
    const response = await this.httpClient.get<SchoolBrandingFetchResponse>(
      `${this.identityServiceUrl}/schools/${encodeURIComponent(schoolId)}/branding`,
      { headers: paperAssetHeaders() },
      context,
    );
    return response.data;
  }

  /** A school's class periods in order (ACAD-3.B09 availability). */
  async listClassPeriods(schoolId: string, context: RequestContext): Promise<ClassPeriodResponse[]> {
    try {
      const response = await this.httpClient.get<{ items: ClassPeriodResponse[] }>(
        `${this.identityServiceUrl}/schools/${schoolId}/class-periods`,
        {},
        context,
      );
      return response.data.items ?? [];
    } catch (error) {
      if ((error as { response?: { status?: number } }).response?.status === 404) {
        return [];
      }
      this.handleError(error, 'listClassPeriods', schoolId);
    }
  }

  /**
   * Get location by ID
   */
  async getLocation(
    schoolId: string,
    locationId: string,
    context: RequestContext,
  ): Promise<LocationResponse | null> {
    try {
      const response = await this.httpClient.get<LocationResponse>(
        `${this.identityServiceUrl}/schools/${schoolId}/locations/${locationId}`,
        {},
        context,
      );
      return response.data;
    } catch (error: any) {
      if (error.response?.status === 404) {
        return null;
      }
      this.handleError(error, 'getLocation', locationId);
    }
  }

  // ============================================
  // School Configuration
  // ============================================

  /**
   * Get school configuration (hours, days, period duration)
   */
  /**
   * The tenant's workspace timezone (`regional.defaultTimezone`), or null when
   * it is unavailable; callers then date by UTC. Never throws.
   */
  async getTenantTimezone(context: RequestContext): Promise<string | null> {
    // #1793: read on every scope resolution, so successes are cached briefly per tenant.
    const cached = tenantTimezoneCache.get(context.tenantId);
    if (cached && Date.now() - cached.at < TENANT_TIMEZONE_TTL_MS) return cached.timeZone;
    try {
      const response = await this.httpClient.get<{ regional?: { defaultTimezone?: string } }>(`${this.identityServiceUrl}/tenants/my/settings`, {}, context);
      const timeZone = response.data?.regional?.defaultTimezone || null;
      if (timeZone) tenantTimezoneCache.set(context.tenantId, { timeZone, at: Date.now() });
      return timeZone;
    } catch (error) {
      this.logger.warn(`getTenantTimezone: identity settings unavailable; dating by UTC (${error instanceof Error ? error.message : String(error)})`);
      return null;
    }
  }

  /** A school's bells, for checking a class period against a shift's own hours. Empty on failure. */
  async listBellSchedules(schoolId: string, context: RequestContext): Promise<ShiftBellHours[]> {
    try {
      const response = await this.httpClient.get<{ items?: ShiftBellHours[] }>(
        `${this.identityServiceUrl}/schools/${encodeURIComponent(schoolId)}/bell-schedules`,
        {},
        context,
      );
      return response.data?.items ?? [];
    } catch (error) {
      this.logger.warn(`listBellSchedules: unavailable (${error instanceof Error ? error.message : String(error)})`);
      return [];
    }
  }

  async getSchoolConfiguration(
    schoolId: string,
    context: RequestContext,
  ): Promise<{ startTime?: string; endTime?: string; schoolDays?: number[]; periodDuration?: number; attendancePolicy?: AttendancePolicy; attendanceBacklogDays?: number; features?: { studentSelfPhotoUpload?: boolean } } | null> {
    try {
      const response = await this.httpClient.get<any>(
        `${this.identityServiceUrl}/schools/${schoolId}/configuration`,
        {},
        context,
      );
      return response.data;
    } catch (error: any) {
      if (error.response?.status === 404) {
        return null;
      }
      this.handleError(error, 'getSchoolConfiguration', schoolId);
    }
  }

  // ============================================
  // Calendar (Sprint 5)
  // ============================================

  /**
   * Get calendar date info for a school on a specific date
   * Returns null if calendar date is not configured (graceful degradation)
   */
  async getCalendarDate(
    schoolId: string,
    date: string,
    context: RequestContext,
  ): Promise<CalendarDateResponse | null> {
    try {
      const response = await this.httpClient.get<CalendarDateResponse>(
        `${this.identityServiceUrl}/schools/${schoolId}/calendar-dates/${date}`,
        {},
        context,
      );
      return response.data;
    } catch (error: any) {
      if (error.response?.status === 404) {
        return null;
      }
      this.handleError(error, 'getCalendarDate', `${schoolId}/${date}`);
    }
  }

  /**
   * ACAD-7.B01 — the school's CalendarDate rows of one academic year between
   * two dates (inclusive). Identity returns the AY-scoped set filtered in full;
   * `hasMore` means the window held more rows than `limit`, so the caller
   * must not treat the answer as complete.
   */
  async listCalendarDates(
    schoolId: string,
    query: { academicYearId: string; startDate: string; endDate: string; limit: number },
    context: RequestContext,
  ): Promise<{ items: CalendarDateResponse[]; hasMore: boolean }> {
    try {
      const qs = new URLSearchParams({ ...query, limit: String(query.limit) }).toString();
      const response = await this.httpClient.get<{ items: CalendarDateResponse[]; hasMore?: boolean }>(
        `${this.identityServiceUrl}/schools/${schoolId}/calendar-dates?${qs}`,
        {},
        context,
      );
      return { items: response.data.items ?? [], hasMore: !!response.data.hasMore };
    } catch (error) {
      this.handleError(error, 'listCalendarDates', schoolId);
    }
  }

  /**
   * The school's calendar blocks of one academic year overlapping [from, to]
   * (inclusive), every page up to `maxPages`; `hasMore` means pages were left
   * unread, so the caller must not treat the answer as complete.
   */
  async listCalendarBlocks(
    schoolId: string,
    query: { academicYearId: string; from: string; to: string },
    context: RequestContext,
    maxPages = 10,
  ): Promise<{ items: CalendarBlockListItemDto[]; hasMore: boolean }> {
    const items: CalendarBlockListItemDto[] = [];
    let cursor: string | undefined;
    try {
      for (let page = 0; page < maxPages; page++) {
        const qs = new URLSearchParams({ schoolId, ...query, limit: '200', ...(cursor && { cursor }) }).toString();
        const response = await this.httpClient.get<{ items?: CalendarBlockListItemDto[]; hasMore?: boolean; cursor?: string }>(
          `${this.identityServiceUrl}/calendar-blocks?${qs}`,
          {},
          context,
        );
        items.push(...(response.data.items ?? []));
        cursor = response.data.hasMore ? response.data.cursor : undefined;
        if (!cursor) return { items, hasMore: !!response.data.hasMore };
      }
      return { items, hasMore: true };
    } catch (error) {
      this.handleError(error, 'listCalendarBlocks', schoolId);
    }
  }

  /**
   * R4B-9 — the school's approved staff leave overlapping [from, to]. `names`
   * is the leaders' read (TenantAdmin, Principal, VicePrincipal) with each
   * leave row; `counts` is the per-day count any staff role may read.
   * `truncated` means rows were left unread.
   */
  async listSchoolLeave(
    schoolId: string,
    query: { from: string; to: string; view: 'names' | 'counts' },
    context: RequestContext,
  ): Promise<{ rows?: Array<{ staffId: string; staffName: string; startDate: string; endDate: string }>; days?: Array<{ date: string; count: number }>; truncated: boolean }> {
    try {
      const qs = new URLSearchParams({
        from: query.from,
        to: query.to,
        status: 'approved',
        ...(query.view === 'counts' && { view: 'counts' }),
      }).toString();
      const response = await this.httpClient.get<{ items?: Array<Record<string, any>>; truncated?: boolean }>(
        `${this.identityServiceUrl}/schools/${schoolId}/leave?${qs}`,
        {},
        context,
      );
      const items = response.data.items ?? [];
      const truncated = !!response.data.truncated;
      return query.view === 'counts'
        ? { days: items.map((d) => ({ date: String(d.date), count: Number(d.count) })), truncated }
        : { rows: items.map((l) => ({ staffId: String(l.staffId), staffName: String(l.staffName ?? ''), startDate: String(l.startDate), endDate: String(l.endDate) })), truncated };
    } catch (error) {
      this.handleError(error, 'listSchoolLeave', schoolId);
    }
  }

  /**
   * R4B-11 — the date's classification and bell from identity's
   * `GET /schools/:id/shift-profile?date=`, parsed tolerantly. null when the
   * school has no calendar row for the date (identity's 404).
   */
  async getShiftDay(schoolId: string, date: string, context: RequestContext): Promise<ShiftDay | null> {
    try {
      const response = await this.httpClient.get<unknown>(
        `${this.identityServiceUrl}/schools/${encodeURIComponent(schoolId)}/shift-profile?date=${encodeURIComponent(date)}`,
        {},
        context,
      );
      return parseShiftDay(response.data);
    } catch (error) {
      if ((error as { response?: { status?: number } }).response?.status === 404) return null;
      this.handleError(error, 'getShiftDay', schoolId);
    }
  }

  /**
   * R4B-11 — approved leave overlapping [from, to] with each row's substitute.
   * `involving: 'me'` is the caller's own leave and the leave they cover, the
   * read a teacher may make; without it, the leaders' read of the school.
   */
  async listApprovedLeave(
    schoolId: string,
    query: { from: string; to: string; involving?: 'me'; view?: 'cover' },
    context: RequestContext,
  ): Promise<{ rows: LeaveCoverRow[]; truncated: boolean }> {
    try {
      const qs = new URLSearchParams({
        from: query.from,
        to: query.to,
        status: 'approved',
        ...(query.involving && { involving: query.involving }),
        ...(query.view && { view: query.view }),
      }).toString();
      const response = await this.httpClient.get<{ items?: unknown[]; truncated?: boolean }>(
        `${this.identityServiceUrl}/schools/${encodeURIComponent(schoolId)}/leave?${qs}`,
        {},
        context,
      );
      return { rows: parseLeaveCoverRows(response.data?.items), truncated: !!response.data?.truncated };
    } catch (error) {
      this.handleError(error, 'listApprovedLeave', schoolId);
    }
  }

  /**
   * #2392 — the date's staff attendance (hajiri) from identity's
   * `GET /schools/:id/staff-attendance?from=&to=`, a leaders' read.
   * `entries` is null when the day is not marked yet.
   */
  async getStaffAttendanceDay(
    schoolId: string,
    date: string,
    context: RequestContext,
  ): Promise<{ enabled: boolean; entries: Array<{ staffId: string; status: string }> | null }> {
    try {
      const response = await this.httpClient.get<{ enabled?: unknown; days?: unknown }>(
        `${this.identityServiceUrl}/schools/${encodeURIComponent(schoolId)}/staff-attendance?from=${encodeURIComponent(date)}&to=${encodeURIComponent(date)}`,
        {},
        context,
      );
      return parseStaffAttendanceDay(response.data, date);
    } catch (error) {
      this.handleError(error, 'getStaffAttendanceDay', schoolId);
    }
  }

  // ============================================
  // Portal Account Provisioning
  // ============================================

  /**
   * Create a parent portal account in the Identity service.
   * Creates Cognito user + DynamoDB record + 'Parent' SchoolRole.
   *
   * @returns The created parent account, or null if the user already exists (409)
   */
  async createParentAccount(
    dto: {
      email: string;
      firstName: string;
      lastName: string;
      phone?: string;
      schoolId: string;
      studentId: string;
      guardianId?: string;
    },
    context: RequestContext,
  ): Promise<ParentAccountResponse | null> {
    try {
      const response = await this.httpClient.post<ParentAccountResponse>(
        `${this.identityServiceUrl}/users/parent-accounts`,
        dto,
        {},
        context,
      );
      return response.data;
    } catch (error: any) {
      // A "same person?" refusal is a question for an admin, not an account that exists: the code must reach the guardian.
      if (error.response?.status === 409 && !String(error.response.data?.code ?? '').startsWith('SAME_PERSON_')) {
        this.logger.log(`Parent account already exists for student ${dto.studentId} — skipping`);
        return null;
      }
      this.logger.error(
        `Failed to create parent account for ${maskEmail(dto.email)} (student ${dto.studentId}): ${error.message}`,
        { status: error.response?.status },
      );
      throw error;
    }
  }

  /**
   * Create a student portal account in the Identity service.
   * Creates Cognito user + DynamoDB record + 'Student' SchoolRole.
   *
   * @returns The created student account, or null if the user already exists (409)
   */
  async createStudentAccount(
    dto: {
      email: string;
      firstName: string;
      lastName: string;
      schoolId: string;
      studentId: string;
    },
    context: RequestContext,
  ): Promise<StudentAccountResponse | null> {
    try {
      const response = await this.httpClient.post<StudentAccountResponse>(
        `${this.identityServiceUrl}/users/student-accounts`,
        dto,
        {},
        context,
      );
      return response.data;
    } catch (error: any) {
      if (error.response?.status === 409 && !String(error.response.data?.code ?? '').startsWith('SAME_PERSON_')) {
        this.logger.log(`Student account already exists for student ${dto.studentId} — skipping`);
        return null;
      }
      this.logger.error(
        `Failed to create student account for ${maskEmail(dto.email)} (student ${dto.studentId}): ${error.message}`,
        { status: error.response?.status },
      );
      throw error;
    }
  }

  /**
   * Handle HTTP errors with proper logging and error transformation
   */
  private handleError(error: any, operation: string, resourceId: string): never {
    // Check for circuit breaker open
    if (error.isCircuitBreakerOpen) {
      this.logger.error(`Circuit breaker OPEN for Identity Service during ${operation}`, {
        operation,
        resourceId
      });
      throw new ServiceUnavailableException(
        'Identity service is temporarily unavailable. Please try again later.'
      );
    }

    // Check for 404 Not Found
    if (error.response?.status === 404) {
      throw new NotFoundException(`Resource not found: ${resourceId}`);
    }

    // Log and rethrow other errors
    this.logger.error(`Error in ${operation}: ${error.message}`, {
      operation,
      resourceId,
      status: error.response?.status,
      error: error.message
    });

    // For 5xx errors, wrap in ServiceUnavailableException
    if (error.response?.status >= 500) {
      throw new ServiceUnavailableException(
        'Identity service encountered an error. Please try again later.'
      );
    }

    // Network errors (DNS failure, connection refused, timeout) — no HTTP response
    if (!error.response) {
      throw new ServiceUnavailableException(
        'Identity service is unreachable. Please try again later.'
      );
    }

    throw error;
  }

  /** Returns a promise that rejects after the given timeout */
  private timeoutPromise<T>(ms: number): Promise<T> {
    return new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Request timed out after ${ms}ms`)), ms),
    );
  }

  /** Sleep for the given duration */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

