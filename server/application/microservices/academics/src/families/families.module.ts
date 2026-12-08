/**
 * FamiliesModule — EPIC-FB Sprint FB-1.6
 *
 * **Module-wiring discipline (per [[feedback_module_wiring_invariant]]):**
 * Every academics module that uses `PermissionGuard` MUST also declare
 * `IdentityClientService` in providers (root-module exports do NOT
 * propagate). The academics module-wiring spec
 * (`__tests__/module-wiring.spec.ts`) is extended in the SAME PR to
 * register this module.
 *
 * No AcademicsEventsService: family EventBridge events were dropped as
 * consumer-less by the epic's adversarial review (Appendix B #9). Family
 * writes are audited through AcademicAuditService (#1625).
 */

import { Module } from '@nestjs/common';
import { FamiliesController, StudentFamilyController } from './families.controller';
import { FamiliesService } from './families.service';
import { FamilyGroupsFlagGuard } from './family-groups-flag.guard';
import { FamiliesStaffOnlyGuard } from './families-staff-only.guard';
import { FamilySearchService } from './family-search';
import { SiblingDismissalsService } from './sibling-dismissals';
import { SiblingDismissalsController } from './sibling-dismissals.controller';
import { GuardianDirectoryService } from '../students/guardian-directory';
import { ContactsService } from '../students/contacts/contacts.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';

@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [FamiliesController, StudentFamilyController, SiblingDismissalsController],
  providers: [
    FamiliesService,
    FamilyGroupsFlagGuard,
    DynamoDBClientService,
    // PermissionGuard injects IdentityClientService — must be declared here
    // (not inherited from root). See module-wiring.spec.ts.
    IdentityClientService,
    PermissionGuard,
    // FamiliesStaffOnlyGuard (CORE-1.B03) needs DataScopeService for the
    // in-scope Teacher/Counselor/Nurse path.
    DataScopeService,
    FamiliesStaffOnlyGuard,
    // ACAD-6.B03 — family search over the CORE-11.B05 directory's roster and gathering.
    FamilySearchService,
    GuardianDirectoryService,
    // ACAD-6.B05 — "not a family" for sibling suggestions.
    SiblingDismissalsService,
    // #1625 — payer Contacts, family guardians and audited family writes.
    ContactsService,
    AcademicAuditService,
  ],
  exports: [FamiliesService],
})
export class FamiliesModule {}
