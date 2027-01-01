import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { PaymentsController } from './payments.controller';
import { FinanceSearchController } from '../common/search/finance-search.controller';
import { PaymentsService } from './payments.service';
import { PaymentsSummaryService } from './payments-summary.service';
import { DrawerClosesController } from './drawer-closes.controller';
import { DrawerClosesService } from './drawer-closes.service';
import { DaySheetPdfService } from './day-sheet-pdf.service';
import { SchoolPaperService } from '../common/pdf/school-paper.service';
import { FamilyBillingController } from '../family-billing/family-billing.controller';
import { FamilyBillingService } from '../family-billing/family-billing.service';
import { PaymentGatewaysModule } from '../payment-gateways/payment-gateways.module';
import { BulkOperationsModule } from '../bulk-ops/bulk-ops.module';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { TenantSettingsService } from '../common/services/tenant-settings.service';
import { FinanceAuditService } from '../common/services/finance-audit.service';
import { SequenceService } from '../common/services/sequence.service';
import { FinanceMetricsService } from '../common/services/finance-metrics.service';
import { InvoicesService } from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import { FeeStructuresService } from '../fee-structures/fee-structures.service';
import { AgreementResolverService } from '../agreements/agreement-resolver.service';
import { SiblingCountResolver } from '../discount-rules/sibling-count.resolver';
import { FeeAssignmentResolver } from '../fee-assignments/fee-assignment.resolver';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { FamilyPayerGuard } from './family-payer.guard';
import { PaymentSweepService } from '../common/services/payment-sweep.service';
import { PdfLogoOptimizerService } from '../common/services/pdf-logo-optimizer.service';
import { PaperCheckService } from '../common/services/paper-check.service';

@Module({
  // Sprint G.3 — import BulkOperationsModule so PaymentsController can
  // inject FinanceJobsService + BulkReceiptPdfExportWorker for the new
  // bulk-pdf-export/payments endpoint. Both are exported by
  // BulkOperationsModule; keeping the receipt endpoint next to the
  // single-receipt endpoint (in PaymentsController) rather than moving
  // to BulkOpsController mirrors the F.4 invoice-side layout where
  // bulkPdfExport lives in InvoicesController.
  imports: [AuthModule, HttpClientModule, PaymentGatewaysModule, BulkOperationsModule],
  // EPIC-FB FB-4.6 — FamilyBillingController/Service live here rather than
  // in a standalone module: their dep set (IdentityClientService +
  // InvoicesService) is a strict subset of this module's providers, and
  // the endpoint is a payments-flow read (mirrors the bulk-receipt
  // endpoint's placement beside the single-receipt endpoint).
  controllers: [PaymentsController, FamilyBillingController, DrawerClosesController, FinanceSearchController],
  providers: [
    PaymentsService,
    PaymentsSummaryService,
    DrawerClosesService,
    DaySheetPdfService,
    SchoolPaperService,
    FamilyBillingService,
    InvoicesService,
    PaperCheckService,
    // EPIC-FB FB-3.3 — ctor dep of the locally-provided InvoicesService
    // (agreement generation hook). Pinned by module-wiring.spec.ts.
    // FB-5.3 also injects the resolver into FamilyBillingService for the
    // family-summary agreement pointer.
    AgreementResolverService,
    // EPIC-FB FB-5.2 — ctor dep of the locally-provided InvoicesService
    // (sibling discount evaluator). Pinned by module-wiring.spec.ts.
    SiblingCountResolver,
    // #1589 — trailing ctor dep of the locally-provided InvoicesService.
    FeeAssignmentResolver,
    StudentAccountsService,
    FeeStructuresService,
    SequenceService,
    FinanceMetricsService,
    DynamoDBClientService,
    FinanceEventsService,
    IdentityClientService,
    TenantSettingsService,
    // Pilot Onboarding Hardening PD.1.4 + Phase E hotfix — same pattern
    // as InvoicesModule above. PaymentsModule locally provides
    // StudentAccountsService, which now injects FinanceAuditService at
    // constructor index [2]. Required to satisfy Nest DI; without this
    // the finance container crash-loops on Nest bootstrap.
    FinanceAuditService,
    PermissionGuard,
    FinanceStaffGuard,
    FamilyPayerGuard,
    PaymentSweepService,
    // Plan §5d — PdfLogoOptimizerService is injected by
    // PaymentsService.getReceiptPdf. Also injected by both bulk workers
    // (provided in bulk-ops.module.ts). Providing it here too keeps the
    // module-DI graph correct without an import cycle.
    PdfLogoOptimizerService,
  ],
  exports: [PaymentsService],
})
export class PaymentsModule {}
