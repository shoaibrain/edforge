import { BadRequestException, Controller, ForbiddenException, Get, NotFoundException, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { TEST_SINK_PREFIX, testSinkActive, testSinkMessages, type TestSinkMessage, type TestSinkRow } from '@app/common-utils';
import { DynamoDBClientService } from '../../common/services/dynamodb-client.service';
import { TenantMetadataReaderService } from '../../common/services/tenant-metadata-reader.service';

/** #2398 — the pushes the test sink holds for this test tenant (newest first, last 72 hours). 404 on any other tenant. */
@Controller('messages/test-sink')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TestSinkController {
  constructor(private readonly ddb: DynamoDBClientService, private readonly metadata: TenantMetadataReaderService) {}

  @Get()
  @RequirePermission({ resource: 'students', action: 'edit' })
  async list(
    @Query('since') since: string | undefined,
    @Query('to') to: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{ items: TestSinkMessage[] }> {
    if (tenant.globalRole !== 'TenantAdmin') throw new ForbiddenException('Requires one of: TenantAdmin');
    const active = await testSinkActive('acadTestSinkPush', tenant.tenantId, async () => (await this.metadata.getTenantMetadata(tenant.tenantId)).tenantTag);
    if (!active) throw new NotFoundException();
    if (since !== undefined && Number.isNaN(Date.parse(since))) throw new BadRequestException({ code: 'INVALID_SINCE', message: 'since must be an ISO date-time' });
    const client = await this.ddb.getClient(tenant.tenantId, req.headers.authorization?.replace('Bearer ', '') || '');
    const rows: TestSinkRow[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.ddb.query<TestSinkRow>(client, tenant.tenantId, TEST_SINK_PREFIX, undefined, undefined, undefined, 500, start);
      rows.push(...page.items);
      start = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString('utf8')) : undefined;
    } while (start && rows.length < 2000);
    return { items: testSinkMessages(rows, { since: since && new Date(since).toISOString(), to }) };
  }
}
