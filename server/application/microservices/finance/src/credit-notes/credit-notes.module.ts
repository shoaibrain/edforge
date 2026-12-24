import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { CreditNotesController } from './credit-notes.controller';
import { CreditNotesService } from './credit-notes.service';
import { CreditNoteReasonsController } from './credit-note-reasons.controller';
import { CreditNoteReasonsService } from './credit-note-reasons.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { FinanceEventsService } from '../common/services/finance-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { InvoicesModule } from '../invoices/invoices.module';

@Module({
  // FIN-5.11 — apply lowers the invoice's charge through InvoicesService.
  imports: [AuthModule, HttpClientModule, InvoicesModule],
  controllers: [CreditNotesController, CreditNoteReasonsController],
  providers: [
    CreditNotesService,
    CreditNoteReasonsService,
    DynamoDBClientService,
    FinanceEventsService,
    IdentityClientService,
    PermissionGuard,
    FinanceStaffGuard,
  ],
  exports: [CreditNotesService],
})
export class CreditNotesModule {}
