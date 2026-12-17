import { Module } from '@nestjs/common';
import { AuthModule } from '@app/auth';
import { HttpClientModule } from '@app/http-client';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { DataScopeService } from '../../common/services/data-scope.service';
import { IdentityClientService } from '../../common/services/identity-client.service';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { ExamSetupPreviewController } from './exam-setup-preview.controller';
import { ExamSetupPreviewService } from './exam-setup-preview.service';

/** #1865 — exam setup preview. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [ExamSetupPreviewController],
  providers: [ExamSetupPreviewService, DynamoDBClientService, DataScopeService, IdentityClientService, PermissionGuard],
})
export class ExamSetupPreviewModule {}
