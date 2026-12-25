/**
 * Finance Service Root Module
 *
 * Financial domain service: fee structures, invoicing, payments,
 * student billing accounts, payment gateway configuration, receipts.
 */

import { Module } from '@nestjs/common';
import { OpaqueCursorInterceptor } from '@app/common-utils';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { RevokedSessionGuard } from './common/guards/revoked-session.guard';
import { ReadOnlyAccessGuard } from './common/guards/read-only-access.guard';
import { PlanGuard } from './common/guards/plan.guard';
import { ConfigModule } from '@nestjs/config';
import { HttpClientModule } from '@app/http-client';
import { HealthModule } from '@app/health';
import { AnalyticsEventsModule, FeatureUsageInterceptor } from '@app/analytics-events';
import { DynamoDBClientService } from './common/services/dynamodb-client.service';
import { IdentityClientService } from './common/services/identity-client.service';
import { TenantSettingsService } from './common/services/tenant-settings.service';
import { FinanceEventsService } from './common/services/finance-events.service';
import { S3Service } from './common/services/s3.service';
import { AgreementsModule } from './agreements/agreements.module';
import { FeeStructuresModule } from './fee-structures/fee-structures.module';
import { FeeAssignmentsModule } from './fee-assignments/fee-assignments.module';
import { StudentAccountsModule } from './student-accounts/student-accounts.module';
import { InvoicesModule } from './invoices/invoices.module';
import { PaymentsModule } from './payments/payments.module';
import { PaymentGatewaysModule } from './payment-gateways/payment-gateways.module';
import { EnrollmentWebhookModule } from './webhooks/enrollment-webhook.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { DiscountRulesModule } from './discount-rules/discount-rules.module';
import { CreditNotesModule } from './credit-notes/credit-notes.module';
import { RefundsModule } from './refunds/refunds.module';
import { CollectionNotesModule } from './collection-notes/collection-notes.module';
import { BillingMessagesModule } from './billing-messages/billing-messages.module';
import { InstalmentPlansModule } from './instalment-plans/instalment-plans.module';
import { FinanceAuditModule } from './audit/audit.module';
import { BulkOperationsModule } from './bulk-ops/bulk-ops.module';
import { ApprovalsModule } from './approvals/approvals.module';
import { FinanceSwitchesModule } from './flags/finance-switches.module';
import { BilledTwiceModule } from './billed-twice/billed-twice.module';
import { MoneyRequestsModule } from './money-requests/money-requests.module';
import { IdempotentInterceptor } from './common/interceptors/idempotent.interceptor';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
    }),
    AnalyticsEventsModule, // C0b — global FeatureUsage emit on non-GET requests
    HealthModule,
    HttpClientModule,
    AgreementsModule,
    FeeStructuresModule,
    FeeAssignmentsModule,
    StudentAccountsModule,
    InvoicesModule,
    PaymentsModule,
    PaymentGatewaysModule,
    EnrollmentWebhookModule,
    DashboardModule,
    DiscountRulesModule,
    CreditNotesModule,
    RefundsModule,
    CollectionNotesModule,
    BillingMessagesModule,
    InstalmentPlansModule,
    FinanceAuditModule,
    BulkOperationsModule,
    ApprovalsModule,
    FinanceSwitchesModule,
    BilledTwiceModule,
    MoneyRequestsModule,
  ],
  providers: [
    DynamoDBClientService,
    IdentityClientService,
    TenantSettingsService,
    FinanceEventsService,
    S3Service,
    // C0b (2026-04-16) — register the FeatureUsage interceptor so non-GET
    // finance actions (POST /payments/initiate, POST /invoices, PATCH /fee-
    // structures, etc.) emit `feature.usage` events tagged with the caller's
    // role. This is the primary signal source for parentPortalReach since the
    // parent portal's writes are all fee-payment flows on this service.
    // CORE-13.B09 (SEC-18) — first, so it is the outermost: cursors are opened
    // before anything reads them and sealed after everything else.
    { provide: APP_INTERCEPTOR, useClass: OpaqueCursorInterceptor },
    { provide: APP_INTERCEPTOR, useClass: FeatureUsageInterceptor },
    // CORE-9.B02 — a revoked identity session is refused here too.
    { provide: APP_GUARD, useClass: RevokedSessionGuard },
    // #2395 — 403 READ_ONLY_ACCESS on any write by a read-only (review) account; audits its reads.
    { provide: APP_GUARD, useClass: ReadOnlyAccessGuard },
    // #1958 — 403 PLAN_READ_ONLY / PLAN_SUSPENDED by the tenant's plan row.
    { provide: APP_GUARD, useClass: PlanGuard },
    // Sprint 0.2 — IdempotentInterceptor is registered as a global
    // APP_INTERCEPTOR so the @Idempotent() decorator on opt-in routes
    // actually fires in production. The interceptor itself is opt-in
    // via Reflector metadata, so routes WITHOUT @Idempotent() pay only
    // a single Reflector.get cost (no DDB calls, no header reads).
    { provide: APP_INTERCEPTOR, useClass: IdempotentInterceptor },
  ],
  exports: [DynamoDBClientService, IdentityClientService, TenantSettingsService, FinanceEventsService, S3Service],
})
export class FinanceModule {}
