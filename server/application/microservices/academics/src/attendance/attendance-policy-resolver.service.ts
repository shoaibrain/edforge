/**
 * Attendance Policy Resolver — Attendance Domain epic (Sprint 2, S2.T4).
 *
 * Resolves the effective attendance mode + counting policy for a school via
 *   school override (inherited tenant default) → archetype default → platform.
 *
 * Read-path only: nothing branches on the result yet (recording starts honoring
 * the mode in Sprint 4). Degrades gracefully — a failure reading the school
 * config or the tenant archetype falls back to the archetype/platform default
 * rather than 5xx-ing the operator.
 */
import { Injectable, Logger } from '@nestjs/common';
import {
  getArchetypeAttendanceDefaults,
  coerceAttendancePolicy,
  applySchoolAttendanceCounting,
  hasSchoolAttendanceCounting,
  type AttendancePolicy,
  type AttendancePolicyResponseDto,
  type AttendancePolicySource,
} from '@aibrains/shared-types';
import { IdentityClientService } from '../common/services/identity-client.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { RequestContext } from '../common/entities';

@Injectable()
export class AttendancePolicyResolverService {
  private readonly logger = new Logger(AttendancePolicyResolverService.name);

  constructor(
    private readonly identityClient: IdentityClientService,
    private readonly tenantMetadataReader: TenantMetadataReaderService,
  ) {}

  /**
   * `strict` (attendance writes): a failed school-config or archetype read
   * throws instead of falling back to the archetype or platform default, so a
   * transient identity error can't count a school's day under the wrong policy
   * or get cached as if it were the school's choice (#1661).
   */
  async resolveEffectivePolicy(
    schoolId: string | undefined,
    context: RequestContext,
    opts: { strict?: boolean } = {},
  ): Promise<AttendancePolicyResponseDto> {
    // 1. School-level override (inherited from the tenant default at create time).
    let schoolPolicy: AttendancePolicy | undefined;
    let schoolCounting: unknown;
    if (schoolId) try {
      const config = await this.identityClient.getSchoolConfiguration(schoolId, context);
      // Coerce any legacy stored value (daily/period/both) to the current enum.
      schoolPolicy = coerceAttendancePolicy(config?.attendancePolicy);
      schoolCounting = (config as { attendanceCounting?: unknown } | null)?.attendanceCounting;
    } catch (err) {
      if (opts.strict) throw err;
      this.logger.warn(`resolveEffectivePolicy: school config read failed for ${schoolId}; ignoring: ${err}`);
    }

    // 2. Archetype fallback — degrade to the platform default on any read failure.
    let archetype: string | undefined;
    try {
      archetype = await this.tenantMetadataReader.getArchetype(context.tenantId);
    } catch (err) {
      if (opts.strict) throw err;
      this.logger.warn(`resolveEffectivePolicy: archetype read failed for tenant ${context.tenantId}; degrading to platform default: ${err}`);
      archetype = undefined;
    }
    const archetypeKnown = !!archetype;
    const defaults = getArchetypeAttendanceDefaults(archetype);

    const effectiveMode = schoolPolicy ?? defaults.mode;
    const modeSource: AttendancePolicySource = schoolPolicy
      ? 'school'
      : archetypeKnown
        ? 'archetype'
        : 'platform';
    // #1791: the school's own counting choices over the archetype default.
    const countingSource: AttendancePolicySource = hasSchoolAttendanceCounting(schoolCounting)
      ? 'school'
      : archetypeKnown ? 'archetype' : 'platform';

    return {
      schoolId: schoolId ?? null,
      effectiveMode,
      modeSource,
      countingPolicy: applySchoolAttendanceCounting(defaults.countingPolicy, schoolCounting),
      countingSource,
      archetype: archetype || undefined,
    };
  }
}
