import { Module } from '@nestjs/common';
import { HttpClientModule } from '@app/http-client';
import { AuthModule } from '@app/auth';
import { PeopleGroupsController, PeopleTagsController, PersonTagsController, StudentTagsController } from './people-tags.controller';
import { PeopleTagsService } from './people-tags.service';
import { PeopleGroupsService } from './people-groups.service';
import { PeopleViewerService } from './people-viewer';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PermissionGuard } from '../common/guards/permission.guard';

/**
 * #1948 — tags and saved groups. Audited writes, no domain events (no consumer
 * yet). PermissionGuard needs IdentityClientService declared here; see
 * __tests__/module-wiring.spec.ts.
 */
@Module({
  imports: [AuthModule, HttpClientModule],
  controllers: [PeopleTagsController, StudentTagsController, PersonTagsController, PeopleGroupsController],
  providers: [
    PeopleTagsService,
    PeopleGroupsService,
    PeopleViewerService,
    DynamoDBClientService,
    IdentityClientService,
    PermissionGuard,
    DataScopeService,
    AcademicAuditService,
  ],
  exports: [PeopleGroupsService, PeopleTagsService],
})
export class PeopleTagsModule {}
