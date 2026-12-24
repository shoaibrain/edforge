import { Module } from '@nestjs/common';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';
import { NoticesController } from './notices.controller';
import { NoticesService } from './notices.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import { NoticeAnnouncerService } from './notice-announcer.service';
import { NoticeReadersService } from './notice-readers.service';
import { PeopleTagsModule } from '../people-tags/people-tags.module';

/** #1779 — the school notice board; tag and group audiences come from PeopleTagsModule. See __tests__/module-wiring.spec.ts. */
@Module({
  imports: [AuthModule, HttpClientModule, PeopleTagsModule],
  controllers: [NoticesController],
  providers: [NoticesService, NoticeAnnouncerService, NoticeReadersService, SystemMessagesService, DynamoDBClientService, IdentityClientService, PermissionGuard, DataScopeService, AcademicAuditService],
})
export class NoticesModule {}
