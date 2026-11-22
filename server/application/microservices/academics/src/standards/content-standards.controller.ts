import { Body, Controller, Get, Logger, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  createContentStandardSchema,
  updateContentStandardSchema,
  type ContentStandardListDto,
  type ContentStandardResponseDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { CreateContentStandardDtoZ, StandardsSchoolQueryDtoZ, UpdateContentStandardDtoZ } from '../common/dto/zod-dtos';
import { ContentStandardsService } from './content-standards.service';
import { contextOf } from './standards-common';

/** ACAD-8.B01 (#1255.1) — a school's curriculum frameworks (Ed-Fi ContentStandard). */
@Controller('academics/content-standards')
@UseGuards(JwtAuthGuard)
export class ContentStandardsController {
  private readonly logger = new Logger(ContentStandardsController.name);

  constructor(private readonly standards: ContentStandardsService) {}

  /** GET /academics/content-standards?schoolId= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'view' })
  async list(@Query() query: StandardsSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ContentStandardListDto> {
    this.logger.log(`GET /academics/content-standards — schoolId=${query.schoolId}`);
    return this.standards.list(query.schoolId, contextOf(tenant, req));
  }

  /** POST /academics/content-standards?schoolId= */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'create' })
  @StrictBody(createContentStandardSchema, 'content-standards.create')
  async create(@Query() query: StandardsSchoolQueryDtoZ, @Body() dto: CreateContentStandardDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ContentStandardResponseDto> {
    this.logger.log(`POST /academics/content-standards — schoolId=${query.schoolId}`);
    return this.standards.create(query.schoolId, dto, contextOf(tenant, req));
  }

  /** GET /academics/content-standards/:contentStandardId?schoolId= */
  @Get(':contentStandardId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'view' })
  async get(
    @Param('contentStandardId') contentStandardId: string,
    @Query() query: StandardsSchoolQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ContentStandardResponseDto> {
    return this.standards.get(query.schoolId, contentStandardId, contextOf(tenant, req));
  }

  /** PATCH /academics/content-standards/:contentStandardId?schoolId= */
  @Patch(':contentStandardId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'edit' })
  @StrictBody(updateContentStandardSchema, 'content-standards.update')
  async update(
    @Param('contentStandardId') contentStandardId: string,
    @Query() query: StandardsSchoolQueryDtoZ,
    @Body() dto: UpdateContentStandardDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ContentStandardResponseDto> {
    this.logger.log(`PATCH /academics/content-standards/${contentStandardId} — schoolId=${query.schoolId}`);
    return this.standards.update(query.schoolId, contentStandardId, dto, contextOf(tenant, req));
  }
}
