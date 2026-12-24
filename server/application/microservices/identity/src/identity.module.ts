/**
 * Identity Service Root Module
 * 
 * Provides authentication, user management, ABAC role assignment, session management,
 * school management, tenant management, and security features.
 */

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { HealthModule } from '@app/health';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { RolesModule } from './roles/roles.module';
import { SessionsModule } from './sessions/sessions.module';
import { SchoolsModule } from './schools/schools.module';
import { TenantsModule } from './tenants/tenants.module';
import { DocVerifyModule } from './doc-verify/doc-verify.module';
import { AcademicYearsModule } from './academic-years/academic-years.module';
import { SchoolYearsModule } from './school-years/school-years.module';
import { SecurityModule } from './security/security.module';
import { EducationOrganizationsModule } from './education-organizations/education-organizations.module';
import { StaffModule } from './staff/staff.module';
import { CredentialsModule } from './credentials/credentials.module';
import { StaffTrainingsModule } from './staff-trainings/staff-trainings.module';
import { LeaveModule } from './leave/leave.module';
import { StaffAttendanceModule } from './staff-attendance/staff-attendance.module';
import { AdminModule } from './admin/admin.module';
import { CalendarModule } from './schools/calendar.module';
import { MasterScheduleModule } from './schools/master-schedule.module';
import { IemisModule } from './iemis/iemis.module';
import { HolidaySeedModule } from './holiday-seeds/holiday-seed.module';
import { CalendarBlockModule } from './calendar-blocks/calendar-block.module';
import { CalendarEventDetailModule } from './calendar-events/calendar-event-detail.module';
import { RolloverRunsModule } from './academic-years/rollover-runs/rollover-runs.module';
import { ArchetypeDefaultsModule } from './archetype-defaults/archetype-defaults.module';
import { ReportingSnapshotModule } from './external-reporting/reporting-snapshot.module';
import { DataExportsModule } from './data-exports/data-exports.module';
import { BrandingModule } from './branding/branding.module';
import { PdfTemplatesModule } from './pdf-templates/pdf-templates.module';
import { CalendarFeedsModule } from './calendar-feeds/calendar-feeds.module';
import { ProfilePhotosModule } from './profile-photos/profile-photos.module';
import { DynamoDBClientService } from './common/services/dynamodb-client.service';
import { IdentityEventsService } from './common/services/identity-events.service';
import { AuditedWriteService } from './common/services/audited-write.service';
import { IdempotencyService } from './common/services/idempotency.service';
import { AnalyticsEventsModule, FeatureUsageInterceptor } from '@app/analytics-events';
import { OpaqueCursorInterceptor, setAllOnTagReader } from '@app/common-utils';
import { EntityKeyBuilder } from './common/entities/base.entity';
import { APP_INTERCEPTOR, APP_GUARD } from '@nestjs/core';
import { SessionRevokedGuard } from './common/guards/session-revoked.guard';
import { ReadOnlyAccessGuard } from './common/guards/read-only-access.guard';
import { PlanGuard } from './common/guards/plan.guard';
import { SchoolArchivedInterceptor } from './common/guards/school-archived';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
    }),
    AnalyticsEventsModule, // Layer 4 — global analytics publisher
    HealthModule,
    AuthModule,
    UsersModule,
    RolesModule,
    SessionsModule,
    SchoolsModule,
    EducationOrganizationsModule, // EdOrg hierarchy: SEA, LEA, ESC
    DocVerifyModule,    // #1858 B4: public paper verify; before TenantsModule so its route registers first
    TenantsModule,
    AcademicYearsModule,
    SchoolYearsModule,  // Tenant-wide school year aggregation for Shell context
    SecurityModule,     // User security management (password, MFA, sessions, login history)
    StaffModule,           // Staff management with Ed-Fi alignment (NEW)
    CredentialsModule,     // Staff credential/certification management (NEW)
    StaffTrainingsModule,  // Staff professional development / training (Sprint B)
    LeaveModule,           // Staff leave request management (NEW)
    StaffAttendanceModule, // Staff attendance (hajiri), behind features.staffAttendance
    AdminModule,        // Admin operations (cleanup, maintenance)
    CalendarModule,         // Ed-Fi Calendar Domain: Calendar, CalendarDate, AcademicSession
    MasterScheduleModule,   // Ed-Fi Master Schedule: ClassPeriod, Location
    IemisModule,            // Nepal IEMIS (CEHRD) integration — Sprint 1+
    HolidaySeedModule,      // C3.3 — GET /holiday-seeds archetype-aware lookup
    CalendarBlockModule,    // C4 — Multi-day event block CRUD + cascade delete
    CalendarEventDetailModule, // #2425 — day events with place, staff, headcount and unseen changes
    RolloverRunsModule,     // #1944 — year rollover plan, runs and undo
    ArchetypeDefaultsModule, // Sprint 0.4 — GET /archetype-defaults; foundation for EPIC-D
    ReportingSnapshotModule, // Sprint E.1 — CEHRD IEMIS Flash I/II submission lifecycle
    BrandingModule,          // Sprint C.0.7 — Per-school PDF branding read/update/upload-url
    PdfTemplatesModule,      // Sprint C.1.3 — Per-school per-docType PDF template (read-only + lazy-default)
    CalendarFeedsModule,     // R4B-9 — read-only ICS subscription feeds
    DataExportsModule,       // #1981 — a school downloads all of its data
    ProfilePhotosModule,     // R4B-6 — user and staff profile photos
  ],
  providers: [
    DynamoDBClientService,
    IdentityEventsService,
    AuditedWriteService, // S0.8 — uniform audit-row emission
    IdempotencyService,  // S0.10 — Idempotency-Key foundation (rollout deferred per endpoint)
    // Layer 4.7 — global FeatureUsage interceptor. Non-GET HTTP requests
    // emit a FeatureUsage analytics event via @app/analytics-events.
    // No-op when ANALYTICS_ENABLED=false.
    // CORE-13.B09 (SEC-18) — first, so it is the outermost: cursors are opened
    // before anything reads them and sealed after everything else.
    { provide: APP_INTERCEPTOR, useClass: OpaqueCursorInterceptor },
    { provide: APP_INTERCEPTOR, useClass: FeatureUsageInterceptor },
    // R4B-8 — 409 SCHOOL_ARCHIVED on any write naming an archived school.
    { provide: APP_INTERCEPTOR, useClass: SchoolArchivedInterceptor },
    // SR.2 — 401 a request whose tracked session was revoked. Deny-only-when-
    // explicitly-revoked + fail-open, so it never locks out live traffic.
    { provide: APP_GUARD, useClass: SessionRevokedGuard },
    // #2395 — 403 READ_ONLY_ACCESS on any write by a read-only (review) account; audits its reads.
    { provide: APP_GUARD, useClass: ReadOnlyAccessGuard },
    // #1958 — 403 PLAN_READ_ONLY / PLAN_SUSPENDED by the tenant's plan row.
    { provide: APP_GUARD, useClass: PlanGuard },
  ],
  exports: [
    DynamoDBClientService,
    IdentityEventsService,
    AuditedWriteService,
    IdempotencyService,
  ],
})
export class IdentityModule {
  /** #2394 — the test-tenant all-on list applies only to a tenant whose tag reads internal-*. */
  constructor(ddb: DynamoDBClientService) {
    setAllOnTagReader(async (tenantId) =>
      (await ddb.getItem<{ tenantTag?: string }>(ddb.getSystemClient(), tenantId, EntityKeyBuilder.tenantMetadata()))?.tenantTag);
  }
}

