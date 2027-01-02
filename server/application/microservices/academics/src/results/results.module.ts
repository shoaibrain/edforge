/**
 * Results Module — Sprint A.4
 *
 * Provides per-student per-term ResultCard subsystem:
 *   - Term-aggregation pure function (A.4.1) — consumed by the
 *     result-batch Lambda (Phase 3) and the cross-year regression spec.
 *   - ResultCardsService — operator-facing CRUD + publish state machine.
 *   - ResultCardsController — REST endpoints.
 *
 * **Depends on:**
 *   - DDB single-table client (academics partition)
 *   - AcademicsEventsService (event emission incl. `result.published`)
 *
 * **Does NOT depend on:**
 *   - IdentityClientService (ResultCards are pure-academics; no school
 *     re-validation needed — Lambda generation already validated)
 *   - TenantMetadataReader (archetype-blind per invariant 12)
 *
 * Memory `feedback_module_wiring_invariant`: this module MUST be
 * imported in `academics.module.ts` for DI to wire. Post-deploy ECS log
 * sanity (look for `ResultsModule dependencies initialized`) is the
 * gate per R-A4.3 since academics has no module-wiring.spec.ts yet
 * (Sprint 0.3 scope).
 *
 * @see docs/pilot-greenlight/a4-sprint-plan.md §3 Phase 2
 */

import { Module } from '@nestjs/common';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';
import { ResultCardsController } from './result-cards.controller';
import { ResultCardsService } from './result-cards.service';
import { PortalResultsService } from './portal-results.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { TermAggregationService } from './term-aggregation.service';
import { ResultsScheduleController } from './results-schedule.controller';
import { ResultsScheduleService } from './results-schedule.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
// Sprint D.2.9 — ResultCardsService.publishResultCard fires the cross-year
// handoff via synchronous DI. These two services live in the enrollment/
// directory but are declared here as providers so ResultsModule's DI graph
// is self-contained (root-module exports do NOT propagate to child modules
// per [[feedback-module-wiring-invariant]]).
import { EnrollmentTransitionHandlerService } from '../enrollment/enrollment-transition-handler.service';
import { EnrollmentFlipService } from '../enrollment/enrollment-flip.service';
import { AttendanceModule } from '../attendance/attendance.module';

@Module({
  imports: [AuthModule, HttpClientModule, AttendanceModule],
  controllers: [ResultCardsController, ResultsScheduleController],
  providers: [
    ResultCardsService,
    PortalResultsService,
    DataScopeService,
    TermAggregationService,
    DynamoDBClientService,
    AcademicsEventsService,
    // PermissionGuard depends on IdentityClientService; both must be in
    // the module's providers (root-module exports do NOT propagate to
    // child modules per memory `feedback_module_wiring_invariant`).
    // Same pattern every other academics module that uses PermissionGuard
    // follows (ExamsModule, CoursesModule, GradesModule, etc.).
    // Missing this provider took academics prod down on 2026-05-23 —
    // captured by the academics module-wiring spec to prevent regression.
    IdentityClientService,
    PermissionGuard,
    // Sprint D.2.9 cross-year handoff trigger.
    EnrollmentTransitionHandlerService,
    EnrollmentFlipService,
    // #2381 — scheduled results publish.
    ResultsScheduleService,
    AcademicAuditService,
  ],
  exports: [ResultCardsService, TermAggregationService],
})
export class ResultsModule {}
