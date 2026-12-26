/**
 * Identity Client Service for Finance Service
 *
 * Communicates with the Identity service for:
 * - School validation
 * - Permission checks
 * - User role resolution
 * - Student data lookups
 */

import { pdfRenderer } from '@app/common-utils/lazy-pdf';
import { Injectable, Logger, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { HttpClientService } from '@app/http-client';
import { RequestContext } from '../entities/base.entity';
import { FinanceErrors } from '../errors/finance-errors';
import { classifyFinanceAccess, effectiveRoles, FINANCE_STAFF_ROLES, type FinanceAccess } from '../auth/finance-access';
import { isValidTimeZone } from '../utils/local-date.util';
import type { Archetype as PdfArchetype, DocType } from '@aibrains/pdf-renderer';
import { DirectReads, type StudentEnrollmentRecord } from './direct-reads';
import { tenantDocumentClient } from './dynamodb-client.service';

const ROLE_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const LINKED_STUDENTS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
/**
 * EPIC-FB FB-0.2 — school display-name cache TTL. Read paths (invoice
 * list/detail, PDF/receipt renders) now resolve the CURRENT school name on
 * every request; this cache keeps that at ~1 identity hop per school per
 * 5 minutes per process. A school rename therefore propagates to finance
 * responses within 5 minutes (vs never, pre-FB-0.2).
 */
const SCHOOL_NAME_CACHE_TTL_MS = 5 * 60 * 1000;
/**
 * EPIC-FB BH-1.4 — academic-year list cache TTL. Sibling-discount rule
 * scoping resolves the generation DTO's AY *label* (`dto.academicYear`) to
 * the rule-pinned `academicYearId` UUID via identity's
 * `GET /schools/:schoolId/academic-years`. Mirrors SCHOOL_NAME_CACHE_TTL_MS
 * (5-min, keyed by schoolId) so a bulk run pays ~1 identity hop per school
 * per 5 minutes. Failures are NOT cached (retry next call).
 */
const ACADEMIC_YEARS_CACHE_TTL_MS = 5 * 60 * 1000;
const BACKOFF_BASE = 200;
/** Cross-request PDF template cache TTL — Sprint C.1.4. 60s. */
const TEMPLATE_CACHE_TTL_MS = 60_000;
/** Cap on cached template entries; LRU-evict oldest on overflow. */
const TEMPLATE_CACHE_MAX_ENTRIES = 100;

/** Page size of the student directory fetch, which pages to the end of the roster. */
const DIRECTORY_PAGE_LIMIT = 1000;

/**
 * Page cap for `getStudentIdsByGrade`, a loop guard only: 50 pages of up to
 * 1,000 students each is far past the 5,000-student bulk cap. Reaching it
 * fails the read rather than returning a partial roster.
 */
const STUDENT_ROSTER_MAX_PAGES = 50;

/**
 * TTL for the student-directory cache. Mirrors the sibling caches in this
 * service (roles, linked students, school name, academic years). A name or
 * grade edit surfacing within five minutes is acceptable; re-fetching the
 * whole roster on every finance list request is not.
 */
const STUDENT_DIRECTORY_CACHE_TTL_MS = 5 * 60 * 1000;

/** Primary roles academics resolves to a school-wide data scope (academics data-scope.service.ts). */
const ACADEMICS_SCHOOL_SCOPE_ROLES = new Set(['Principal', 'VicePrincipal', 'Accountant', 'Counselor', 'Nurse', 'Staff']);

/** A timezone edit in workspace settings reaches ledger dates within five minutes. */
const TENANT_TIMEZONE_CACHE_TTL_MS = 5 * 60 * 1000;

/** One student in `getStudentDirectoryBySchool`; any field may be unknown. */
export interface StudentDirectoryEntry {
  fullName?: string;
  /** `first last` without the middle name, so a search for "ram thapa" finds "Ram Bahadur Thapa". */
  firstLastName?: string;
  gradeLevel?: string;
  studentNumber?: string;
  /** Academics `status`: active, graduated, withdrawn, … */
  status?: string;
}

interface RoleAssignmentView {
  role: string;
  roles?: string[];
  isActive?: boolean;
  expiresAt?: string;
}

interface RoleCacheEntry {
  data: RoleAssignmentView | null;
  cachedAt: number;
}

interface LinkedStudentsCacheEntry {
  studentIds: string[];
  cachedAt: number;
}

/**
 * One row of identity's academic-year list, as finance projects it.
 *
 * `startDate` / `endDate` are optional here even though identity declares
 * them required (`academicYearResponseSchema`): the projection below admits a
 * row on `yearId` + `name` alone, so a row missing the bounds is kept rather
 * than dropped. Consumers must treat absent bounds as "term window unknown".
 */
export interface AcademicYearRow {
  yearId: string;
  name: string;
  shortName?: string;
  startDate?: string;
  endDate?: string;
}

/** #1515 — one of the school's terms (grading periods) in an academic year, as identity stores it. */
export interface SchoolTermRow {
  termId: string;
  name: string;
  shortName?: string;
  sequence: number;
  startDate: string;
  endDate: string;
}

/**
 * Identity-side response for `GET /schools/:schoolId/pdf-templates/:docType/current`.
 *
 * Sprint C.1.4. Mirrors the same-named type in academics' IdentityClient
 * and the source-of-truth `PdfTemplateCurrentResponse` in identity's
 * pdf-templates module. Declared locally because cross-service type
 * imports are forbidden (services communicate via HTTP, not by importing
 * each other's symbols).
 */
export interface PdfTemplateCurrentResponse {
  docType: DocType;
  templateConfig: Record<string, unknown>;
  source: 'persisted' | 'default';
  templateId?: string;
  configVersion?: number;
}

/** Cache entry for `getCurrentTemplate`. Sprint C.1.4. */
interface TemplateCacheEntry {
  response: PdfTemplateCurrentResponse;
  cachedAt: number;
}

/**
 * Branding fields stored on a school's `branding` sub-document. Mirrors
 * `SchoolBrandingDto` in `@aibrains/shared-types` (declared locally
 * because cross-service type imports are forbidden — identity is HTTP).
 *
 * Sprint C.1.5 — consumed by the Invoice PDF render endpoint.
 */
export interface SchoolBrandingResponse {
  formalName?: string;
  addressLines?: string[];
  phone?: string;
  email?: string;
  logoS3Key?: string;
  principalSignatureS3Key?: string;
  letterheadBackgroundS3Key?: string;
  colorPalette?: { primary: string; accent: string };
  panNumber?: string;
  vatNumber?: string;
  tagline?: string;
  formalNameNe?: string;
  addressLinesNe?: string[];
  taglineNe?: string;
  headerLines?: Array<{ text: string; textNe?: string }>;
  sealS3Key?: string;
  signatories?: Array<{
    id: string;
    role: 'principal' | 'vice_principal' | 'exam_controller' | 'class_teacher' | 'accountant' | 'chairperson' | 'other';
    title?: string;
    titleNe?: string;
    name?: string;
    nameNe?: string;
    signatureS3Key?: string;
  }>;
  footerText?: string;
  footerTextNe?: string;
  typeface?: 'sans' | 'serif';
  brandingVersionId?: string;
}

/**
 * Short-lived signed GET URLs for branding S3 assets. Minted by identity
 * on every `GET /schools/:id/branding` response (10-min TTL). Sprint C.1.5
 * render endpoints consume these directly — no second presign hop needed.
 */
export interface BrandingAssetUrls {
  logo?: string;
  principalSignature?: string;
  letterheadBackground?: string;
  seal?: string;
  signatories?: Record<string, string>;
}

/** Identity adds the signature, seal and letterhead images only for our own services. */
function paperAssetHeaders(): Record<string, string> {
  const key = process.env.INTERNAL_API_KEY;
  return key ? { 'x-internal-api-key': key } : {};
}

/** Identity-side response for `GET /schools/:schoolId/branding`. Sprint C.1.5. */
export interface BrandingFetchResponse {
  branding: SchoolBrandingResponse | null;
  urls?: BrandingAssetUrls;
}

@Injectable()
export class IdentityClientService {
  private readonly logger = new Logger(IdentityClientService.name);
  private readonly identityServiceUrl: string;
  private readonly roleCache = new Map<string, RoleCacheEntry>();
  private readonly linkedStudentsCache = new Map<string, LinkedStudentsCacheEntry>();
  /** FB-0.2 — `${tenantId}:${schoolId}` → resolved name. Nulls never cached. */
  private readonly schoolNameCache = new Map<string, { name: string; cachedAt: number }>();
  /**
   * BH-1.4 — `${tenantId}:${schoolId}` → academic years (yearId + label +
   * term bounds). Failures never cached (retry next call).
   */
  private readonly academicYearsCache = new Map<
    string,
    { years: AcademicYearRow[]; cachedAt: number }
  >();
  /** #1515 — `${tenantId}:${schoolId}:${yearId}` → the year's terms. Failures never cached. */
  private readonly termsCache = new Map<string, { terms: SchoolTermRow[]; cachedAt: number }>();
  /**
   * In-memory cache for per-(tenant,school,docType) PDF template lookups
   * (60s TTL, 100-entry LRU). Sprint C.1.4 — see `getCurrentTemplate`.
   */
  private readonly templateCache = new Map<string, TemplateCacheEntry>();
  /** #2673 — last names read with a directory, kept beside it. */
  private readonly directoryLastNames = new WeakMap<Map<string, StudentDirectoryEntry>, Map<string, string>>();
  private readonly studentDirectoryCache = new Map<
    string,
    { directory: Map<string, StudentDirectoryEntry>; cachedAt: number }
  >();
  /**
   * Single-flight dedup for in-flight `getCurrentTemplate` fetches.
   * Sprint C.1.4 (CodeRabbit catch) — see academics-side JSDoc for the
   * full rationale. Lockstep with academics.
   */
  private readonly pendingPdfTemplateRequests = new Map<string, Promise<PdfTemplateCurrentResponse>>();
  private readonly tenantTimezoneCache = new Map<string, { timeZone: string; cachedAt: number }>();
  private readonly tenantCurrencyCache = new Map<string, { currency: string; cachedAt: number }>();
  private readonly REQUEST_TIMEOUT = 5000;
  private readonly MAX_RETRIES = 2;
  /** CORE-3.B07/3.B08 — finance's direct reads of identity and academics rows (see direct-reads.ts). */
  directReads = new DirectReads(tenantDocumentClient);

  constructor(private readonly httpClient: HttpClientService) {
    this.identityServiceUrl = process.env.IDENTITY_SERVICE_URL || 'http://identity-api.default.sc:3010';
  }

  /**
   * Get the current PDF template for `(school, docType)`.
   *
   * **Sprint C.1.4** — finance-side mirror of the same helper in
   * academics' IdentityClient. The two implementations stay in lockstep
   * because the cross-service caching + 5xx-fallback contract is the
   * same regardless of calling service. Wraps
   * `GET /schools/:schoolId/pdf-templates/:docType/current` on identity.
   *
   * See the academics-side JSDoc for the full caching + fallback rationale.
   * In short:
   *   - 60s TTL, 100-entry LRU keyed `{tenantId}:{schoolId}:{docType}`
   *   - 5xx / network failure → `descriptor.defaults(fallbackArchetype, 'en-US')`
   *     so finance Invoice + Receipt render endpoints never 500 due to a
   *     template-fetch failure
   *   - 4xx (404, 403, 400) propagates — real client errors
   *
   * @param options.fallbackArchetype — used only on identity 5xx. Defaults
   *   to `'GENERIC'`. Callers that know the tenant's archetype (e.g. via a
   *   recently-cached Tenant fetch) should pass it to preserve locale on
   *   degraded paths.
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

    // Cache hit within TTL — LRU touch on read.
    const cached = this.templateCache.get(key);
    if (cached && now - cached.cachedAt < TEMPLATE_CACHE_TTL_MS) {
      this.templateCache.delete(key);
      this.templateCache.set(key, cached);
      this.logger.debug(
        `getCurrentTemplate: cache hit schoolId=${schoolId} docType=${docType} age=${now - cached.cachedAt}ms`,
      );
      return cached.response;
    }

    // Single-flight dedup — share an in-flight fetch with concurrent
    // callers on the same key. (CodeRabbit Sprint C.1.4 fix, lockstep with
    // academics.)
    const inFlight = this.pendingPdfTemplateRequests.get(key);
    if (inFlight) {
      this.logger.debug(
        `getCurrentTemplate: in-flight share schoolId=${schoolId} docType=${docType}`,
      );
      return inFlight;
    }

    // encodeURIComponent on each path segment is defensive — schoolId is a
    // UUID and docType is an enum string today, both safe — but encoding
    // fences against future reuse with untrusted input that could otherwise
    // smuggle `..%2F` path traversal. (CodeRabbit Sprint C.1.4 fix.)
    const url =
      `${this.identityServiceUrl}/schools/${encodeURIComponent(schoolId)}` +
      `/pdf-templates/${encodeURIComponent(docType)}/current`;
    const fetchPromise: Promise<PdfTemplateCurrentResponse> = (async () => {
      // Finance's HttpClientService expects the tenant context object
      // explicitly; mirror the same pattern other finance IdentityClient
      // methods use (see validateSchoolExists / getSchoolDetails).
      const response = await this.httpClient.get<PdfTemplateCurrentResponse>(
        url,
        {},
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      // LRU refresh-order fix — Map.set on existing key doesn't reorder
      // insertion-order; delete first to force MRU placement on re-insert.
      // (CodeRabbit Sprint C.1.4 fix, lockstep with academics.)
      this.templateCache.delete(key);
      this.templateCache.set(key, { response: response.data, cachedAt: now });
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
    const cleanup = () => {
      if (this.pendingPdfTemplateRequests.get(key) === fetchPromise) {
        this.pendingPdfTemplateRequests.delete(key);
      }
    };
    void fetchPromise.then(cleanup, cleanup);

    try {
      return await fetchPromise;
    } catch (error: any) {
      const status = error?.response?.status;
      const errorCode = error?.response?.data?.errorCode;

      // Degrade to the descriptor default whenever identity could not RESOLVE
      // a template — not only when it fell over. Three cases, all of which
      // used to surface as a 500 because the rethrown AxiosError is neither a
      // BusinessException nor an HttpException, so the global filter maps it
      // to INTERNAL_SERVER_ERROR:
      //
      //  - 5xx / network: identity is unwell.
      //  - 400 PDF_TEMPLATE_UNKNOWN_DOC_TYPE: identity's bundle predates a
      //    docType this service already knows. Real during the seconds-long
      //    window in which CloudFormation updates the two functions of
      //    tenant-template-stack-basic one after the other.
      //  - 403: the caller lacks `pdf-templates:view`, which only Principal
      //    holds by default. That permission governs template ADMINISTRATION;
      //    it must not decide whether a parent may be handed their own
      //    document. Authorization for the document itself is enforced by
      //    finance's own PermissionGuard and enforceStudentOwnership.
      //
      // In every case the local descriptor is authoritative enough to render
      // a correct, unbranded document, which beats a 500 for every caller.
      const unresolvable =
        status === undefined ||
        status >= 500 ||
        status === 403 ||
        (status === 400 && errorCode === 'PDF_TEMPLATE_UNKNOWN_DOC_TYPE');

      if (unresolvable) {
        this.logger.warn(
          `getCurrentTemplate: identity ${status ?? 'NETWORK'}${errorCode ? ` (${errorCode})` : ''} ` +
            `on schoolId=${schoolId} docType=${docType}; returning descriptor default ` +
            `(fallbackArchetype=${options?.fallbackArchetype ?? 'GENERIC'})`,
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
   * defaults — used by `getCurrentTemplate`'s 5xx fallback. Throws
   * `ServiceUnavailableException` when the requested docType isn't a
   * registered descriptor (unrecoverable — no JSON to synthesize).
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

  /** Test-only escape hatch — clears the template cache. Sprint C.1.4. */
  _clearTemplateCacheForTest(): void {
    this.templateCache.clear();
  }

  async validateSchoolExists(schoolId: string, context: RequestContext): Promise<boolean> {
    try {
      await this.httpClient.get(
        `${this.identityServiceUrl}/schools/${schoolId}`,
        {},
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      return true;
    } catch (error: any) {
      if (error.response?.status === 404) return false;
      this.logger.error(`School validation failed for ${schoolId}: ${error.message}`);
      throw new ServiceUnavailableException(
        'Unable to validate school. The identity service is temporarily unavailable.',
      );
    }
  }

  /**
   * Fetch a school's branding sub-document from identity. Sprint C.1.5 —
   * consumed by the Invoice PDF render endpoint to populate the
   * `<BrandedHeader>` + `<SignatureLine>` primitives.
   *
   * Returns `{ branding, urls }` exactly as identity emits it:
   *   - `branding` is null when the school has not yet configured branding
   *     (the renderer falls back to schoolName-only + no logo in that case)
   *   - `urls` carries short-lived (10-min TTL) presigned GET URLs for
   *     each S3-backed asset that's present; absent or empty when the
   *     school has no S3-backed assets
   *
   * Throws on transport failure (network / 5xx). Callers should catch and
   * degrade — for V1, the render endpoint can render with `branding: null`
   * to produce a logo-less PDF rather than 500ing.
   */
  async getBranding(
    schoolId: string,
    context: RequestContext,
  ): Promise<BrandingFetchResponse> {
    const url =
      `${this.identityServiceUrl}/schools/${encodeURIComponent(schoolId)}/branding`;
    const response = await this.httpClient.get<BrandingFetchResponse>(
      url,
      { headers: paperAssetHeaders() },
      { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
    );
    return response.data;
  }

  /**
   * Get the display name for a school. Returns null if not found.
   * Uses the same endpoint as validateSchoolExists but extracts the name.
   *
   * NB: this swallows ALL errors as `null` — callers cannot distinguish a
   * real 404 from a transport/5xx blip. That's fine for display-name
   * fallback (invoice rendering uses schoolId as fallback either way) but
   * NOT for cache-poisoning-sensitive callers like PermissionGuard's
   * existence check — use `probeSchool` instead, which discriminates.
   */
  async getSchoolName(schoolId: string, context: RequestContext): Promise<string | null> {
    const cacheKey = `${context.tenantId}:${schoolId}`;
    const cached = this.schoolNameCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < SCHOOL_NAME_CACHE_TTL_MS) {
      return cached.name;
    }
    try {
      const response = await this.httpClient.get<{ name?: string; schoolName?: string }>(
        `${this.identityServiceUrl}/schools/${schoolId}`,
        {},
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      const name = response.data?.name || response.data?.schoolName || null;
      if (name) {
        this.schoolNameCache.set(cacheKey, { name, cachedAt: Date.now() });
      }
      return name;
    } catch {
      return null;
    }
  }

  /**
   * EPIC-FB BH-1.4 — list a school's academic years (identity owns them),
   * `{ yearId, name, startDate, endDate }` where `name` is the operator-facing
   * label, e.g. '2082-83'. Used to resolve the generation AY *label* → the
   * rule-pinned `academicYearId` UUID for sibling-discount scoping.
   *
   * Read from the identity table through finance's tenant-tagged session
   * (`direct-reads.ts`, CORE-3.B07): AY resolution for billing is internal
   * logic, so it must not need the operator's `scheduling:view`, which the
   * Accountant role and the enrollment-webhook context lack.
   *
   * Three-state contract (BH-1.4 hardening — the caller MUST distinguish a
   * definitive "no such year" from a transient failure):
   *   - `Array` (possibly empty) → the read SUCCEEDED; the array is the
   *     authoritative list of years. An empty array means the school has no
   *     years configured.
   *   - `null` → the read FAILED. The caller degrades to unscoped sibling
   *     matching and RETRIES next invoice — never a definitive answer.
   *
   * 5-min cache keyed by (tenant, school): only SUCCESS (arrays) are cached; a
   * `null` outcome is NEVER cached so a transient blip can't poison later reads
   * within the cache window.
   */
  async getAcademicYears(
    schoolId: string,
    context: RequestContext,
  ): Promise<AcademicYearRow[] | null> {
    const cacheKey = `${context.tenantId}:${schoolId}`;
    const cached = this.academicYearsCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < ACADEMIC_YEARS_CACHE_TTL_MS) {
      return cached.years;
    }
    try {
      const years = await this.directReads.academicYears(schoolId, context);
      // Cache SUCCESS only — a null/unavailable outcome (catch below) is never
      // reached here, so the cache holds authoritative years exclusively.
      this.academicYearsCache.set(cacheKey, { years, cachedAt: Date.now() });
      return years;
    } catch (error: unknown) {
      // Degrade to unscoped and retry — never throw (generation must not 5xx
      // on an AY-scoping read).
      this.logger.warn(
        `getAcademicYears: failed schoolId=${schoolId}: ` +
          `${error instanceof Error ? error.message : String(error)} — sibling-rule AY scoping will degrade to unscoped`,
      );
      // Return null (NOT []) so the caller distinguishes CALL-FAILED (transient,
      // retry, unscoped degrade) from CALL-SUCCEEDED-EMPTY. Deliberately NOT
      // cached — a transient failure must not poison the 5-min window.
      return null;
    }
  }

  /**
   * #1515 — the school's live terms of one academic year, in order. Null when
   * the read failed (the caller refuses rather than bill a term it cannot
   * place); an empty list when the school has set no terms.
   */
  async getTermsForYear(schoolId: string, yearId: string, context: RequestContext): Promise<SchoolTermRow[] | null> {
    const cacheKey = `${context.tenantId}:${schoolId}:${yearId}`;
    const cached = this.termsCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < ACADEMIC_YEARS_CACHE_TTL_MS) return cached.terms;
    try {
      const terms = await this.directReads.termsForYear(schoolId, yearId, context);
      this.termsCache.set(cacheKey, { terms, cachedAt: Date.now() });
      return terms;
    } catch (error: unknown) {
      this.logger.warn(`getTermsForYear: failed schoolId=${schoolId} yearId=${yearId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * SH.1 (PR #338 review fix-up) — discriminating school-existence probe.
   *
   * Used by `PermissionGuard.assertSchoolExists`. Returns a definitive
   * boolean only when identity gave a definitive answer; THROWS on
   * transport / 5xx / timeout so the caller can fail-closed for *this*
   * request without poisoning a 60s "missing" cache.
   *
   *  - 2xx response → `exists: true`, plus `archived` from the school's
   *    status (R4B-8) (school resolves; we don't require a non-empty
   *    name because a school technically being persisted but missing a
   *    name attribute still means "exists in this tenant")
   *  - HTTP 404 → `exists: false` (identity-confirmed missing — cacheable)
   *  - HTTP 403 → throws (not a "missing" answer — could be a tenancy
   *    mismatch; caller should NOT cache as missing because a future
   *    correctly-scoped request might succeed)
   *  - 5xx / network / timeout / other → throws (transport-class — caller
   *    fails closed but MUST NOT cache)
   *
   * Sibling method to `getSchoolName` rather than a refactor of it because
   * `getSchoolName` has a non-guard caller (invoices.service.ts) that
   * relies on the swallow-to-null behavior for display-name fallback.
   */
  async probeSchool(schoolId: string, context: RequestContext): Promise<{ exists: boolean; archived: boolean }> {
    try {
      const response = await this.httpClient.get<{ status?: string }>(
        `${this.identityServiceUrl}/schools/${schoolId}`,
        {},
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      return { exists: true, archived: response.data?.status === 'archived' };
    } catch (error: any) {
      if (error?.response?.status === 404) return { exists: false, archived: false };
      throw error;
    }
  }

  async checkPermission(
    userId: string,
    resource: string,
    action: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<{ allowed: boolean; reason?: string }> {
    for (let attempt = 0; attempt <= this.MAX_RETRIES; attempt++) {
      try {
        const response = await Promise.race([
          this.httpClient.post<{ allowed: boolean; reason?: string }>(
            `${this.identityServiceUrl}/users/${userId}/roles/permissions/check`,
            { resource, action, schoolId },
            {},
            { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
          ),
          this.timeoutPromise<never>(this.REQUEST_TIMEOUT),
        ]);
        return response.data;
      } catch (error: any) {
        if (attempt === this.MAX_RETRIES) {
          this.logger.error(
            `checkPermission FAILED after ${this.MAX_RETRIES + 1} attempts: ${resource}:${action} at ${schoolId}: ${error.message} (status ${error.response?.status})`,
          );
          return { allowed: false, reason: 'Permission check unavailable' };
        }
        await this.sleep(BACKOFF_BASE * Math.pow(2, attempt));
      }
    }
    return { allowed: false };
  }

  async getUserRole(
    userId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<{ role: string; staffId?: string } | null> {
    const assignment = await this.getRoleAssignment(userId, schoolId, context);
    return assignment ? { role: assignment.role } : null;
  }

  /**
   * Every role the user holds at the school, or [] when the assignment is
   * missing, inactive or expired. `getUserRole` returns only the most senior
   * role and does not check either flag.
   */
  async getSchoolRoles(userId: string, schoolId: string, context: RequestContext): Promise<string[]> {
    const assignment = await this.getRoleAssignment(userId, schoolId, context);
    if (!assignment || assignment.isActive === false) return [];
    if (assignment.expiresAt && new Date(assignment.expiresAt) <= new Date()) return [];
    return effectiveRoles(assignment.role, assignment.roles);
  }

  /** The caller's finance access at the school; see common/auth/finance-access.ts. */
  async getFinanceAccess(schoolId: string, context: RequestContext): Promise<FinanceAccess> {
    if (context.role === 'TenantAdmin') return 'staff';
    return classifyFinanceAccess(await this.getSchoolRoles(context.userId, schoolId, context));
  }

  /**
   * The finance-staff role that admits the caller at the school (TenantAdmin,
   * or the first of FINANCE_STAFF_ROLES they hold there), or null. Recorded
   * on audit rows as the role the change was made under.
   */
  async getFinanceStaffRole(schoolId: string, context: RequestContext): Promise<string | null> {
    if (context.role === 'TenantAdmin') return 'TenantAdmin';
    const roles = await this.getSchoolRoles(context.userId, schoolId, context);
    return FINANCE_STAFF_ROLES.find((role) => roles.includes(role)) ?? null;
  }


  private async getRoleAssignment(
    userId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<RoleAssignmentView | null> {
    const cacheKey = `${userId}:${schoolId}`;
    const cached = this.roleCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < ROLE_CACHE_TTL_MS) {
      return cached.data;
    }

    try {
      const response = await this.httpClient.get<RoleAssignmentView>(
        `${this.identityServiceUrl}/users/${userId}/roles/${schoolId}`,
        {},
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      const { role, roles, isActive, expiresAt } = response.data;
      const result: RoleAssignmentView = { role, roles, isActive, expiresAt };
      this.roleCache.set(cacheKey, { data: result, cachedAt: Date.now() });
      return result;
    } catch (error: any) {
      if (error.response?.status === 404) {
        this.roleCache.set(cacheKey, { data: null, cachedAt: Date.now() });
        return null;
      }
      // Fail closed, but as a retryable 503 rather than a raw 500.
      this.logger.warn({ action: 'identity.role_lookup_failed', status: error.response?.status, reason: error.message });
      throw new ServiceUnavailableException({
        code: FinanceErrors.IDENTITY_UNAVAILABLE,
        message: 'The role check could not be completed; try again',
      });
    }
  }

  /**
   * Resolve a userId to its display name via the identity service's
   * permissive `GET /users/:id/display-name` endpoint. Used by the
   * receipt renderer to replace the recorder UUID with a human name
   * on customer-facing receipts. Best-effort: returns null on any
   * failure (missing user, identity 5xx, network timeout) so the
   * caller can degrade rather than 5xx-ing the receipt.
   */
  async getUserDisplayName(
    userId: string,
    context: RequestContext,
  ): Promise<string | null> {
    try {
      const response = await this.httpClient.get<{ userId: string; displayName: string | null }>(
        `${this.identityServiceUrl}/users/${userId}/display-name`,
        {},
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      return response.data?.displayName ?? null;
    } catch {
      return null;
    }
  }

  /**
   * `strict` is for the F-19 checks: null only when academics answers 404
   * (after FIN-1.15, "not at this school"); any other failure throws 503
   * IDENTITY_UNAVAILABLE so the caller fails retryably instead of reading an
   * outage as "not in school". Without it every failure is null (best-effort
   * callers: receipts, grades, agreements).
   */
  async getStudentInfo(
    studentId: string,
    context: RequestContext,
    options: { strict?: boolean } = {},
  ): Promise<{
    studentId: string;
    /** The student's school (academics `primarySchoolId`). */
    schoolId?: string;
    firstName: string;
    lastName: string;
    gradeLevel: string;
    studentNumber?: string;
    emisStudentId?: string;
    enrollmentDate?: string;
  } | null> {
    try {
      const response = await this.httpClient.get<any>(
        `${process.env.ACADEMICS_SERVICE_URL || 'http://academics-api.default.sc:3010'}/academics/students/${studentId}`,
        { params: { schoolId: context.schoolId } },
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      const d = response.data;
      return {
        studentId: d.studentId,
        schoolId: d.schoolId || undefined,
        firstName: d.firstName,
        lastName: d.lastName,
        gradeLevel: d.currentGradeLevel || d.gradeLevel || '',
        studentNumber: d.studentNumber || undefined,
        emisStudentId: d.emisStudentId || undefined,
        enrollmentDate: d.enrollmentDate || undefined,
      };
    } catch (error: any) {
      if (!options.strict || error?.response?.status === 404) return null;
      this.logger.warn({ action: 'academics.student_lookup_failed', studentId, status: error?.response?.status, reason: error?.message });
      throw new ServiceUnavailableException({
        code: FinanceErrors.IDENTITY_UNAVAILABLE,
        message: 'The student could not be looked up; try again',
      });
    }
  }

  /**
   * EPIC-FB FB-2.3 — resolve a student's family via the academics HTTP API
   * (`GET /academics/students/{id}/family?schoolId=…` — finance NEVER reads
   * the academics table directly, epic §3.0).
   *
   * Contract mirrors the academics endpoint: 200 with `family: null` for an
   * unlinked student. Returns `null` (distinct from `{ family: null }`) on
   * transport/5xx failure so callers can fail CLOSED on membership
   * validation — an unverifiable membership claim is rejected, not assumed.
   *
   * FB-5.1 — the response now also surfaces `siblings` (subject student
   * excluded), each carrying the optional `status` academics projects from
   * its batch-fetched student rows. Pre-FB-5.1 academics builds omit
   * `status`; consumers must treat a missing status as NOT active.
   */
  async getStudentFamily(
    studentId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<{
    family: { id: string; name?: string } | null;
    siblings?: Array<{ studentId: string; studentName?: string; status?: string }>;
  } | null> {
    try {
      const academicsUrl = process.env.ACADEMICS_SERVICE_URL || 'http://academics-api.default.sc:3010';
      const response = await this.httpClient.get<{
        family: { id: string; name?: string } | null;
        siblings?: Array<{ studentId: string; studentName?: string; status?: string }>;
      }>(
        `${academicsUrl}/academics/students/${encodeURIComponent(studentId)}/family`,
        { params: { schoolId } },
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      return response.data ?? null;
    } catch (error: any) {
      this.logger.warn(
        `getStudentFamily: failed studentId=${studentId} schoolId=${schoolId}: ${error?.message ?? error}`,
      );
      return null;
    }
  }

  /**
   * #1948 — a saved academics group's students on `asOf`, through
   * `GET /academics/schools/{sid}/groups/{gid}/members` under the caller's
   * token, so academics applies the caller's role and scope. 404 (no such
   * group, or one the caller may not see) is `not_found`; any other failure
   * throws, so a fee is never applied to a guessed list.
   */
  async getGroupStudentIds(
    groupId: string,
    schoolId: string,
    asOf: string | undefined,
    context: RequestContext,
  ): Promise<{ kind: 'ok'; studentIds: string[] } | { kind: 'not_found' }> {
    const academicsUrl = process.env.ACADEMICS_SERVICE_URL || 'http://academics-api.default.sc:3010';
    try {
      const response = await this.httpClient.get<{ items: Array<{ studentId: string }> }>(
        `${academicsUrl}/academics/schools/${encodeURIComponent(schoolId)}/groups/${encodeURIComponent(groupId)}/members`,
        { params: asOf ? { asOf } : {} },
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      return { kind: 'ok', studentIds: (response.data?.items ?? []).map((m) => m.studentId) };
    } catch (error: any) {
      if (error?.response?.status === 404) return { kind: 'not_found' };
      this.logger.warn({ action: 'academics.group_lookup_failed', groupId, schoolId, status: error?.response?.status, reason: error?.message });
      throw new ServiceUnavailableException({
        code: FinanceErrors.IDENTITY_UNAVAILABLE,
        message: 'The group could not be read; try again',
      });
    }
  }

  /**
   * EPIC-FB FB-4.6 — resolve a family's MEMBERS (family → students; the
   * inverse of `getStudentFamily` above) via the academics HTTP API.
   *
   * Two calls:
   *   1. `GET /academics/schools/{sid}/families/{fid}` — validates the
   *      family exists in this school (also covers the academics
   *      FAMILY_GROUPS feature flag: guard-off surfaces as 404 here) and
   *      supplies the display name. 404 → `{ kind: 'not_found' }`.
   *   2. `GET /academics/schools/{sid}/families/{fid}/members` — the
   *      RESTful GET companion of the existing POST/DELETE member routes.
   *      Shipped by academics in the same release (FB-4.6 companion
   *      commit). If that leg ever fails (mixed-version rollout, flag
   *      off), the result is
   *      `{ kind: 'members_unavailable' }` — the caller surfaces a
   *      distinct 503 rather than lying with an empty family. Tolerates
   *      both a bare array and `{ items: [...] }` response shapes.
   */
  async getFamilyMembers(
    familyId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<
    | { kind: 'ok'; family: { id: string; name: string }; members: Array<{ studentId: string; studentName: string }> }
    | { kind: 'not_found' }
    | { kind: 'members_unavailable'; family: { id: string; name: string } }
  > {
    const academicsUrl = process.env.ACADEMICS_SERVICE_URL || 'http://academics-api.default.sc:3010';
    const headers = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
    const familyPath =
      `${academicsUrl}/academics/schools/${encodeURIComponent(schoolId)}/families/${encodeURIComponent(familyId)}`;

    let family: { id: string; name: string };
    try {
      const response = await this.httpClient.get<{ id: string; name: string }>(familyPath, {}, headers);
      family = { id: response.data.id, name: response.data.name };
    } catch (error: any) {
      if (error?.response?.status === 404) {
        return { kind: 'not_found' };
      }
      this.logger.warn(
        `getFamilyMembers: family fetch failed familyId=${familyId} schoolId=${schoolId}: ${error?.message ?? error}`,
      );
      // Unverifiable family (academics 5xx / network) — treated like the
      // members leg failing: the caller must not guess.
      return { kind: 'members_unavailable', family: { id: familyId, name: '' } };
    }

    try {
      const response = await this.httpClient.get<
        Array<{ studentId: string; studentName: string }> | { items: Array<{ studentId: string; studentName: string }> }
      >(`${familyPath}/members`, {}, headers);
      const raw = response.data;
      const rows = Array.isArray(raw) ? raw : raw?.items ?? [];
      return {
        kind: 'ok',
        family,
        members: rows.map(m => ({ studentId: m.studentId, studentName: m.studentName })),
      };
    } catch (error: any) {
      this.logger.warn(
        `getFamilyMembers: member enumeration failed familyId=${familyId} schoolId=${schoolId}: `
        + `${error?.message ?? error} — academics GET /members route missing or down`,
      );
      return { kind: 'members_unavailable', family };
    }
  }

  /**
   * Get the student IDs linked to a parent/student user at a school: their
   * guardianship records and their own student record, through academics'
   * `GET /academics/students?linked=true`. `linked` matters for a user who
   * is a Parent and also holds another role there (Teacher, Staff, …):
   * without it academics answers with that role's scope (a class, or the
   * whole school) instead of the user's own children.
   * Cache key includes tenantId to prevent cross-tenant leakage.
   */
  async getLinkedStudentIds(
    userId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<string[]> {
    const cacheKey = `${context.tenantId}:${userId}:${schoolId}`;
    const cached = this.linkedStudentsCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < LINKED_STUDENTS_CACHE_TTL_MS) {
      return cached.studentIds;
    }

    try {
      const academicsUrl = process.env.ACADEMICS_SERVICE_URL || 'http://academics-api.default.sc:3010';
      const response = await this.httpClient.get<{ items: Array<{ studentId: string }> }>(
        `${academicsUrl}/academics/students`,
        { params: { schoolId, limit: 500, linked: 'true' } },
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );

      const studentIds = (response.data?.items ?? []).map(s => s.studentId);
      this.linkedStudentsCache.set(cacheKey, { studentIds, cachedAt: Date.now() });
      return studentIds;
    } catch (error: any) {
      this.logger.warn(`Failed to resolve linked students for user ${userId} at school ${schoolId}: ${error.message}`);
      // Fail-closed: return empty array so caller denies access
      return [];
    }
  }

  /**
   * Bulk Ops Sprint C.3 — the ACTIVE students in `gradeLevels` (every grade
   * when undefined) at the named school, for the wizard's "By Grade" tab via
   * InvoicesService.resolveStudentIdsForBulkGenerate.
   *
   * Only `status: 'active'` students are billed: deleting a student only
   * sets `inactive`, new students stay `pending` until enrolled, and a
   * suspended student is not invoiced by a whole-grade run. Academics filters
   * `status` and `currentGradeLevel` together; a row without a status never
   * matches.
   *
   * One grade is filtered by academics. Several grades are one read of the
   * school's active students grouped here by `currentGradeLevel` (the field
   * academics filters on), not one full school scan per grade.
   *
   * Follows the academics cursor to the end: academics filters after
   * DynamoDB's page limit, so one page only covers the school's first 1,000
   * students. A failed read throws 503 STUDENT_ROSTER_UNAVAILABLE, and so
   * does a roster that cannot be read to the end. Returning what was read
   * would drop students from a batch that still looks complete.
   */
  async getStudentIdsByGrade(
    schoolId: string,
    gradeLevels: readonly string[] | undefined,
    context: RequestContext,
  ): Promise<string[]> {
    const single = gradeLevels?.length === 1 ? gradeLevels[0] : undefined;
    const wanted = gradeLevels && !single ? new Set(gradeLevels) : null;
    try {
      const academicsUrl = process.env.ACADEMICS_SERVICE_URL || 'http://academics-api.default.sc:3010';
      const ids = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < STUDENT_ROSTER_MAX_PAGES; page++) {
        const response = await this.httpClient.get<{
          items: Array<{ studentId: string; currentGradeLevel?: string }>;
          hasMore?: boolean;
          lastEvaluatedKey?: string;
        }>(
          `${academicsUrl}/academics/students`,
          {
            params: {
              schoolId,
              limit: 1000,
              status: 'active',
              ...(single && { gradeLevel: single }),
              ...(cursor && { cursor }),
            },
          },
          { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
        );
        for (const s of response.data?.items ?? []) {
          if (!wanted || (s.currentGradeLevel && wanted.has(s.currentGradeLevel))) ids.add(s.studentId);
        }
        if (!response.data?.hasMore) return [...ids];
        cursor = response.data.lastEvaluatedKey;
        if (!cursor) throw new Error('academics reported more students but returned no cursor');
      }
      throw new Error(`roster still unfinished after ${STUDENT_ROSTER_MAX_PAGES} pages`);
    } catch (error: any) {
      const named = gradeLevels?.join(',') ?? 'ALL';
      this.logger.error(
        `getStudentIdsByGrade: failed schoolId=${schoolId} grades=${named}: ${error?.message ?? error}`,
      );
      const which = !gradeLevels
        ? 'this school'
        : single
          ? `grade ${single}`
          : `grades ${gradeLevels.join(', ')}`;
      throw new ServiceUnavailableException({
        code: FinanceErrors.STUDENT_ROSTER_UNAVAILABLE,
        message:
          `Could not load the students in ${which} from the academics service, so the batch ` +
          `cannot be built without leaving them out. Nothing was generated. Retry shortly.`,
        gradeLevel: named,
      });
    }
  }

  /**
   * Every enrollment type recorded for a school year, `studentId → type`, in
   * academics' vocabulary (`new`, `transfer`, `returning`, `re_enrollment`).
   * A student with no enrollment that year is absent.
   *
   * Read from the academics table directly (`direct-reads.ts`, CORE-3.B08):
   * the operator route needs `enrollment:view`, which the Accountant role lacks.
   * Only called when a requested fee is limited to some enrollment types, and
   * any read it cannot finish throws 503 ENROLLMENT_TYPES_UNAVAILABLE: billing
   * on a partial map would charge the fee to students it excludes.
   */
  async getEnrollmentTypesForYear(
    schoolId: string,
    academicYearId: string,
    context: RequestContext,
  ): Promise<Map<string, string>> {
    try {
      return await this.directReads.enrollmentTypesForYear(schoolId, academicYearId, context);
    } catch (error: unknown) {
      this.logger.error(
        `getEnrollmentTypesForYear: failed schoolId=${schoolId} yearId=${academicYearId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw this.enrollmentTypesUnavailable();
    }
  }

  /**
   * One student's enrollment type for a school year, or null when they have
   * no enrollment that year (academics answers 404). Any other failure throws
   * 503 ENROLLMENT_TYPES_UNAVAILABLE, for the reason given above.
   */
  async getStudentEnrollmentType(
    schoolId: string,
    academicYearId: string,
    studentId: string,
    context: RequestContext,
  ): Promise<string | null> {
    try {
      return (await this.studentEnrollmentRecord(schoolId, academicYearId, studentId, context))?.enrollmentType ?? null;
    } catch (error: unknown) {
      this.logger.error(
        `getStudentEnrollmentType: failed schoolId=${schoolId} yearId=${academicYearId} ` +
          `studentId=${studentId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw this.enrollmentTypesUnavailable();
    }
  }

  /**
   * The student's enrollment for a school year, as pro-rating needs it: the
   * type, the entry date and whether a bulk import created the row. Null when
   * the student has no enrollment that year. Any failed read, or an answer
   * without an entry date, throws 503 PRO_RATE_LOOKUP_UNAVAILABLE: billing a
   * mid-year joiner in full is the error this refuses to make.
   */
  async getStudentEnrollmentForYear(
    schoolId: string,
    academicYearId: string,
    studentId: string,
    context: RequestContext,
  ): Promise<{ enrollmentType: string; entryDate: string; entrySource?: string } | null> {
    let data: StudentEnrollmentRecord | undefined;
    try {
      data = await this.studentEnrollmentRecord(schoolId, academicYearId, studentId, context);
    } catch (error: unknown) {
      this.logger.error(
        `getStudentEnrollmentForYear: failed schoolId=${schoolId} yearId=${academicYearId} ` +
          `studentId=${studentId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw proRateLookupUnavailable('the student\'s enrollment for the year');
    }
    if (!data?.enrollmentType) return null;
    if (!data.entryDate) throw proRateLookupUnavailable('the date the student joined');
    return {
      enrollmentType: data.enrollmentType,
      entryDate: data.entryDate.slice(0, 10),
      ...(data.entrySource && { entrySource: data.entrySource }),
    };
  }

  /** One student's enrollment for the year, read from the academics table (CORE-3.B08). */
  private studentEnrollmentRecord(
    schoolId: string,
    academicYearId: string,
    studentId: string,
    context: RequestContext,
  ): Promise<StudentEnrollmentRecord | undefined> {
    return this.directReads.studentEnrollment(schoolId, academicYearId, studentId, context);
  }

  private enrollmentTypesUnavailable(): ServiceUnavailableException {
    return new ServiceUnavailableException({
      code: FinanceErrors.ENROLLMENT_TYPES_UNAVAILABLE,
      message:
        'Could not load the students\' enrollment types from the academics service, so fees ' +
        'limited to some enrollment types (such as a new admission fee) cannot be applied ' +
        'correctly. Nothing was generated. Retry shortly.',
    });
  }

  /**
   * #477 — grade level for every student on a school's roster, in one call.
   *
   * Same academics endpoint `getStudentIdsByGrade` uses, which already
   * returns whole student rows and discards all but the id. Bulk invoice
   * generation needs each student's grade to drop the fees that do not apply
   * to them; asking per student costs one HTTP round trip per student on a
   * path that already runs hundreds.
   *
   * Callers must treat a missing student as "unknown" and resolve it
   * individually rather than assuming no grade — see
   * `InvoicesService.resolveStudentGrade`.
   *
   * Failure returns an empty map: callers degrade to per-student lookups.
   */
  /**
   * One-call student directory for a school: `studentId → { fullName,
   * gradeLevel, studentNumber }`.
   *
   * Finance denormalizes `studentName` onto BillingAccount/Invoice/Payment
   * at write time as `firstName + ' ' + lastName`, which drops middle names
   * and goes stale when the student record is edited. Read paths that need
   * the authoritative name or the CURRENT grade resolve them here instead
   * of trusting the snapshot.
   *
   * Fail-soft by design: a transport failure yields an EMPTY map rather
   * than throwing, so a finance list still renders from its own snapshots
   * when academics is unavailable. Callers MUST treat a miss as "unknown"
   * and fall back, never as "no name" / "no grade".
   */
  async getStudentDirectoryBySchool(
    schoolId: string,
    context: RequestContext,
  ): Promise<Map<string, StudentDirectoryEntry>> {
    // Academics answers with the caller's data scope (a Parent's children, a
    // Teacher's sections), so only a school-wide roster may be cached and
    // shared; anyone else's is fetched for them alone.
    const schoolWide = await this.hasSchoolWideStudentScope(schoolId, context);
    const cacheKey = `${context.tenantId}:${schoolId}`;
    const cached = schoolWide ? this.studentDirectoryCache.get(cacheKey) : undefined;
    if (cached && Date.now() - cached.cachedAt < STUDENT_DIRECTORY_CACHE_TTL_MS) {
      return cached.directory;
    }

    const directory = new Map<string, StudentDirectoryEntry>();
    const lastNames = new Map<string, string>();
    this.directoryLastNames.set(directory, lastNames);
    try {
      const academicsUrl = process.env.ACADEMICS_SERVICE_URL || 'http://academics-api.default.sc:3010';
      let cursor: string | undefined;
      for (let page = 0; ; page++) {
        if (page >= STUDENT_ROSTER_MAX_PAGES) {
          throw new Error(`roster still unfinished after ${STUDENT_ROSTER_MAX_PAGES} pages`);
        }
        const response = await this.httpClient.get<{
          items: Array<{
            studentId: string;
            fullName?: string;
            firstName?: string;
            middleName?: string;
            lastName?: string;
            currentGradeLevel?: string;
            gradeLevel?: string;
            studentNumber?: string;
            status?: string;
          }>;
          hasMore?: boolean;
          lastEvaluatedKey?: string;
        }>(
          `${academicsUrl}/academics/students`,
          { params: { schoolId, limit: DIRECTORY_PAGE_LIMIT, ...(cursor && { cursor }) } },
          { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
        );
        for (const s of response.data?.items ?? []) {
          if (!s.studentId) continue;
          const fullName =
            s.fullName?.trim() ||
            [s.firstName, s.middleName, s.lastName].filter(Boolean).join(' ').trim() ||
            undefined;
          const firstLastName = [s.firstName, s.lastName].filter(Boolean).join(' ').trim() || undefined;
          if (s.lastName?.trim()) lastNames.set(s.studentId, s.lastName.trim());
          directory.set(s.studentId, {
            fullName,
            ...(firstLastName && firstLastName !== fullName ? { firstLastName } : {}),
            gradeLevel: s.currentGradeLevel || s.gradeLevel || undefined,
            studentNumber: s.studentNumber || undefined,
            ...(s.status ? { status: s.status } : {}),
          });
        }
        if (!response.data?.hasMore) break;
        cursor = response.data.lastEvaluatedKey;
        if (!cursor) throw new Error('academics reported more students but returned no cursor');
      }
    } catch (error) {
      this.logger.warn(
        `getStudentDirectoryBySchool: failed schoolId=${schoolId}; callers ` +
          `fall back to their denormalized snapshots. ${error instanceof Error ? error.message : String(error)}`,
      );
      // Deliberately NOT cached — a transport blip must not suppress
      // enrichment for the next five minutes. Empty rather than the pages
      // read so far: a partial roster would make a search miss silently.
      return new Map();
    }
    if (schoolWide) this.studentDirectoryCache.set(cacheKey, { directory, cachedAt: Date.now() });
    return directory;
  }

  /** #2673 — each student's last name, from the same roster read; empty when it cannot be read. */
  async getStudentLastNames(schoolId: string, context: RequestContext): Promise<ReadonlyMap<string, string>> {
    const directory = await this.getStudentDirectoryBySchool(schoolId, context);
    return this.directoryLastNames.get(directory) ?? new Map();
  }

  /**
   * Whether academics gives this caller the whole school's students: a
   * TenantAdmin, or a primary role academics scopes to the school
   * (`SCHOOL_SCOPE_ROLES` in academics' data-scope.service.ts).
   */
  private async hasSchoolWideStudentScope(schoolId: string, context: RequestContext): Promise<boolean> {
    if (context.role === 'TenantAdmin') return true;
    try {
      const assignment = await this.getRoleAssignment(context.userId, schoolId, context);
      return !!assignment && assignment.isActive !== false && ACADEMICS_SCHOOL_SCOPE_ROLES.has(assignment.role);
    } catch (error) {
      // Unknown scope: fetch for this caller alone, never from or into the cache.
      this.logger.warn(
        `getStudentDirectoryBySchool: role lookup failed schoolId=${schoolId}; not caching. ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  /**
   * #2365 — each student's class section letter in one academic year
   * (academics `include=classSection`, flag `acadStudentClassSection` there),
   * for the whole school. Null when it cannot be read in full or the caller's
   * academics scope is not school-wide: a partial roster would place students
   * under "no section" without saying so.
   */
  async getStudentClassSections(
    schoolId: string,
    academicYearId: string,
    context: RequestContext,
  ): Promise<Map<string, string> | null> {
    if (!(await this.hasSchoolWideStudentScope(schoolId, context))) return null;
    const sections = new Map<string, string>();
    try {
      const academicsUrl = process.env.ACADEMICS_SERVICE_URL || 'http://academics-api.default.sc:3010';
      let cursor: string | undefined;
      for (let page = 0; ; page++) {
        if (page >= STUDENT_ROSTER_MAX_PAGES) {
          throw new Error(`roster still unfinished after ${STUDENT_ROSTER_MAX_PAGES} pages`);
        }
        const response = await this.httpClient.get<{
          items: Array<{ studentId: string; classSection?: string }>;
          hasMore?: boolean;
          lastEvaluatedKey?: string;
          partial?: boolean;
        }>(
          `${academicsUrl}/academics/students`,
          {
            params: {
              schoolId, limit: DIRECTORY_PAGE_LIMIT, include: 'classSection', academicYearId,
              ...(cursor && { cursor }),
            },
          },
          { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
        );
        if (response.data?.partial) throw new Error('academics returned a partial roster');
        for (const s of response.data?.items ?? []) {
          const label = s.classSection?.trim();
          if (s.studentId && label) sections.set(s.studentId, label);
        }
        if (!response.data?.hasMore) break;
        cursor = response.data.lastEvaluatedKey;
        if (!cursor) throw new Error('academics reported more students but returned no cursor');
      }
    } catch (error) {
      this.logger.warn(
        `getStudentClassSections: failed schoolId=${schoolId}; the by-section breakdown is left out. ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
    return sections;
  }

  async getStudentGradesBySchool(
    schoolId: string,
    context: RequestContext,
  ): Promise<Map<string, string>> {
    const directory = await this.getStudentDirectoryBySchool(schoolId, context);
    const grades = new Map<string, string>();
    for (const [studentId, entry] of directory) {
      if (entry.gradeLevel) grades.set(studentId, entry.gradeLevel);
    }
    return grades;
  }

  /**
   * The school's active families with their member students, from academics'
   * family list (`includeMembers=true`). Null when the list cannot be read in
   * full, so a caller leaves family figures out instead of reporting them short.
   */
  async listFamilies(
    schoolId: string,
    context: RequestContext,
  ): Promise<Array<{ id: string; name: string; memberStudentIds: string[] }> | null> {
    const academicsUrl = process.env.ACADEMICS_SERVICE_URL || 'http://academics-api.default.sc:3010';
    const headers = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
    const families: Array<{ id: string; name: string; memberStudentIds: string[] }> = [];
    try {
      let cursor: string | undefined;
      for (let page = 0; page < 25; page++) {
        const response = await this.httpClient.get<{
          items: Array<{ id: string; name: string; memberStudentIds?: string[] }>;
          hasMore?: boolean;
          lastEvaluatedKey?: string;
        }>(
          `${academicsUrl}/academics/schools/${encodeURIComponent(schoolId)}/families`,
          { params: { limit: 200, includeMembers: 'true', ...(cursor && { cursor }) } },
          headers,
        );
        for (const f of response.data?.items ?? []) {
          families.push({ id: f.id, name: f.name, memberStudentIds: f.memberStudentIds ?? [] });
        }
        if (!response.data?.hasMore) return families;
        cursor = response.data.lastEvaluatedKey;
        if (!cursor) return null;
      }
      return null;
    } catch (error: any) {
      this.logger.warn(`listFamilies: failed schoolId=${schoolId}: ${error?.message ?? error}`);
      return null;
    }
  }

  /**
   * Enforce that the caller may see this student's finance records: finance
   * staff see every student; a Parent or Student only their linked students;
   * anyone else none (FINANCE_STAFF_REQUIRED). Decided on every role the
   * caller holds at the school.
   */
  async enforceStudentOwnership(
    entityStudentId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<void> {
    const access = await this.getFinanceAccess(schoolId, context);
    if (access === 'staff') return;
    if (access === 'none') {
      throw new ForbiddenException({
        code: FinanceErrors.FINANCE_STAFF_REQUIRED,
        message: 'This needs a finance staff role at this school',
      });
    }
    const linkedStudentIds = await this.getLinkedStudentIds(context.userId, schoolId, context);
    if (!linkedStudentIds.includes(entityStudentId)) {
      throw new ForbiddenException('Access denied to this resource');
    }
  }

  /**
   * Get workspace settings for a tenant. Returns the regional settings
   * including default currency, calendar system, locale, etc.
   */
  async getWorkspaceSettings(
    context: RequestContext,
  ): Promise<{ regional?: { defaultCurrency?: string; defaultCalendarSystem?: string } } | null> {
    try {
      const response = await this.httpClient.get<any>(
        `${this.identityServiceUrl}/tenants/${context.tenantId}/settings`,
        {},
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      return response.data;
    } catch {
      return null;
    }
  }

  /**
   * The tenant's IANA timezone (`regional.defaultTimezone`), seeded from the
   * archetype-first regional defaults at provisioning (PABSON →
   * Asia/Kathmandu) and editable by the tenant admin.
   *
   * Reads `GET /tenants/my/settings`, which any authenticated tenant user may
   * call. `getWorkspaceSettings` above uses the TenantAdmin-only route, which
   * 403s for an accountant recording a payment.
   *
   * Returns null when identity is unreachable, the call has no user JWT, or
   * the stored zone is not a valid IANA name; the caller falls back to the
   * UTC day. Only successes are cached.
   */
  async getTenantTimezone(context: RequestContext): Promise<string | null> {
    const cached = this.tenantTimezoneCache.get(context.tenantId);
    if (cached && Date.now() - cached.cachedAt < TENANT_TIMEZONE_CACHE_TTL_MS) {
      return cached.timeZone;
    }
    try {
      const response = await this.httpClient.get<{ regional?: { defaultTimezone?: string } }>(
        `${this.identityServiceUrl}/tenants/my/settings`,
        {},
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      const timeZone = response.data?.regional?.defaultTimezone;
      if (!isValidTimeZone(timeZone)) {
        this.logger.warn(
          `getTenantTimezone: tenant ${context.tenantId} has no valid regional.defaultTimezone ` +
            `(got ${JSON.stringify(timeZone)}); dating by UTC`,
        );
        return null;
      }
      this.tenantTimezoneCache.set(context.tenantId, { timeZone, cachedAt: Date.now() });
      return timeZone;
    } catch (error) {
      this.logger.warn(
        `getTenantTimezone: identity settings unavailable for tenant ${context.tenantId}; ` +
          `dating by UTC (${error instanceof Error ? error.message : String(error)})`,
      );
      return null;
    }
  }

  /**
   * The tenant's currency (`regional.defaultCurrency`) from
   * `GET /tenants/my/settings`, which any tenant user may read (the
   * TenantAdmin-only route behind `getWorkspaceSettings` answers null for an
   * accountant). Null when identity is unreachable or no currency is set;
   * only successes are cached.
   */
  async getTenantCurrency(context: RequestContext): Promise<string | null> {
    const cached = this.tenantCurrencyCache.get(context.tenantId);
    if (cached && Date.now() - cached.cachedAt < TENANT_TIMEZONE_CACHE_TTL_MS) {
      return cached.currency;
    }
    try {
      const response = await this.httpClient.get<{ regional?: { defaultCurrency?: string } }>(
        `${this.identityServiceUrl}/tenants/my/settings`,
        {},
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      const currency = response.data?.regional?.defaultCurrency;
      if (typeof currency !== 'string' || !currency) {
        this.logger.warn(`getTenantCurrency: tenant ${context.tenantId} has no regional.defaultCurrency`);
        return null;
      }
      this.tenantCurrencyCache.set(context.tenantId, { currency, cachedAt: Date.now() });
      return currency;
    } catch (error) {
      this.logger.warn(
        `getTenantCurrency: identity settings unavailable for tenant ${context.tenantId} ` +
          `(${error instanceof Error ? error.message : String(error)})`,
      );
      return null;
    }
  }

  /**
   * Get school details for grade level validation. Returns the legacy
   * `gradeRange` (start/end pair) and the P1 `enabledGradeLevels` array.
   * Callers should prefer `enabledGradeLevels` when populated and fall back
   * to `gradeRange`-derived options otherwise (mirrors the frontend
   * `useSchoolEnabledGradeOptions` resolution chain).
   */
  async getSchoolDetails(
    schoolId: string,
    context: RequestContext,
  ): Promise<{
    gradeRange?: { start: string; end: string };
    enabledGradeLevels?: string[];
  } | null> {
    try {
      const response = await this.httpClient.get<any>(
        `${this.identityServiceUrl}/schools/${schoolId}`,
        {},
        { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
      );
      return response.data;
    } catch {
      return null;
    }
  }

  private timeoutPromise<T>(ms: number): Promise<T> {
    return new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Timeout after ${ms}ms`)), ms),
    );
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

export function proRateLookupUnavailable(what: string): ServiceUnavailableException {
  return new ServiceUnavailableException({
    code: FinanceErrors.PRO_RATE_LOOKUP_UNAVAILABLE,
    message:
      `Could not read ${what} from the academics service, so a fee that is pro-rated for a mid-year `
      + 'joiner cannot be priced. Nothing was generated. Retry shortly.',
  });
}
