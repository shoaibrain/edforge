import { Module } from '@nestjs/common';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';
import { ClassroomStreamController } from './stream.controller';
import { ClassroomStreamService } from './stream.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';

/** #2379 — the classroom stream and its comments. See __tests__/module-wiring.spec.ts. */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [ClassroomStreamController],
  providers: [ClassroomStreamService, DynamoDBClientService, IdentityClientService, PermissionGuard, DataScopeService, AcademicAuditService],
})
export class ClassroomStreamModule {}
