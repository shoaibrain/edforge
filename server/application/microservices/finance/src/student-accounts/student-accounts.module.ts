import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { StudentAccountsController } from './student-accounts.controller';
import { StudentAccountsService } from './student-accounts.service';
import { StatementsService } from '../statements/statements.service';
import { PdfLogoOptimizerService } from '../common/services/pdf-logo-optimizer.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { FinanceAuditService } from '../common/services/finance-audit.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';

@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [StudentAccountsController],
  providers: [
    StudentAccountsService,
    // Statement of account — reads the ledger via GSI2 and the account via
    // StudentAccountsService. Declared here (not a module of its own) because
    // the routes hang off the student-accounts controller and the deps are
    // already in this module's provider list.
    StatementsService,
    // Injected by StatementsService.getStatementPdf — an unoptimized school
    // logo turns a ~200 KB statement into ~1.8 MB.
    PdfLogoOptimizerService,
    DynamoDBClientService,
    FinanceEventsService,
    IdentityClientService,
    // Pilot Onboarding Hardening Sprint PD.1.4 — StudentAccountsService.setOpeningBalance
    // emits `finance.opening_balance.set` + `finance.opening_balance.revised`.
    // Declared locally (NOT relying on FinanceAuditModule's export) because
    // root-module exports do not propagate to child modules per the
    // CLAUDE.md `feedback_module_wiring_invariant`.
    FinanceAuditService,
    PermissionGuard,
    FinanceStaffGuard,
  ],
  exports: [StudentAccountsService, StatementsService],
})
export class StudentAccountsModule {}
