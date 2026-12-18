import { BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import {
  createPeopleGroupSchema,
  createPeopleTagSchema,
  dateSchema,
  previewPeopleGroupSchema,
  updatePeopleGroupSchema,
  updatePeopleTagMembersSchema,
  updatePeopleTagSchema,
  taggedPersonTypeSchema,
  type PeopleGroupListDto,
  type PeopleGroupMembersDto,
  type PeopleGroupResponseDto,
  type PeopleTagListDto,
  type PeopleTagMemberListDto,
  type PeopleTagMembersResultDto,
  type PeopleTagResponseDto,
  type StudentTagListDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import {
  CreatePeopleGroupDtoZ,
  CreatePeopleTagDtoZ,
  PreviewPeopleGroupDtoZ,
  UpdatePeopleGroupDtoZ,
  UpdatePeopleTagDtoZ,
  UpdatePeopleTagMembersDtoZ,
} from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { PeopleTagsService } from './people-tags.service';
import { PeopleGroupsService } from './people-groups.service';

function contextOf(tenant: TenantContext, req: Request): RequestContext {
  return {
    userId: tenant.userId,
    tenantId: tenant.tenantId,
    email: tenant.email,
    emailVerified: tenant.emailVerified,
    role: tenant.globalRole,
    jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
    username: tenant.username,
  };
}

function asOfParam(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!dateSchema.safeParse(raw).success) {
    throw new BadRequestException({ code: 'INVALID_AS_OF', message: 'asOf must be a YYYY-MM-DD date', meta: { asOf: raw } });
  }
  return raw;
}

/**
 * #1948 — a school's tags. Reads need `students:view`, writes `students:edit`;
 * the service then narrows by school role (staff only, writes for leaders and
 * office staff) and by the caller's student scope.
 */
@Controller('academics/schools/:schoolId/tags')
@UseGuards(JwtAuthGuard)
export class PeopleTagsController {
  constructor(private readonly tags: PeopleTagsService) {}

  /** GET /academics/schools/:schoolId/tags?includeArchived=true */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async list(
    @Param('schoolId') schoolId: string,
    @Query('includeArchived') includeArchived: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PeopleTagListDto> {
    return this.tags.listTags(schoolId, { includeArchived: includeArchived === 'true' }, contextOf(tenant, req));
  }

  /** POST /academics/schools/:schoolId/tags */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(createPeopleTagSchema, 'peopleTags.create')
  async create(
    @Param('schoolId') schoolId: string,
    @Body() dto: CreatePeopleTagDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PeopleTagResponseDto> {
    return this.tags.createTag(schoolId, dto, contextOf(tenant, req));
  }

  /** PATCH /academics/schools/:schoolId/tags/:tagId — rename, recolour, archive or restore. */
  @Patch(':tagId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(updatePeopleTagSchema, 'peopleTags.update')
  async update(
    @Param('schoolId') schoolId: string,
    @Param('tagId') tagId: string,
    @Body() dto: UpdatePeopleTagDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PeopleTagResponseDto> {
    return this.tags.updateTag(schoolId, tagId, dto, contextOf(tenant, req));
  }

  /** GET /academics/schools/:schoolId/tags/:tagId/members */
  @Get(':tagId/members')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async members(
    @Param('schoolId') schoolId: string,
    @Param('tagId') tagId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PeopleTagMemberListDto> {
    return this.tags.listTagMembers(schoolId, tagId, contextOf(tenant, req));
  }

  /** POST /academics/schools/:schoolId/tags/:tagId/members — bulk add and remove, with `dryRun`. */
  @Post(':tagId/members')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(updatePeopleTagMembersSchema, 'peopleTags.members')
  async updateMembers(
    @Param('schoolId') schoolId: string,
    @Param('tagId') tagId: string,
    @Body() dto: UpdatePeopleTagMembersDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PeopleTagMembersResultDto> {
    return this.tags.updateTagMembers(schoolId, tagId, dto, contextOf(tenant, req));
  }
}

/** #1948 — one student's current tags. */
@Controller('academics/schools/:schoolId/students')
@UseGuards(JwtAuthGuard)
export class StudentTagsController {
  constructor(private readonly tags: PeopleTagsService) {}

  /** GET /academics/schools/:schoolId/students/:studentId/tags */
  @Get(':studentId/tags')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async studentTags(
    @Param('schoolId') schoolId: string,
    @Param('studentId') studentId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StudentTagListDto> {
    return this.tags.studentTags(schoolId, studentId, contextOf(tenant, req));
  }
}

/** #1948 — a guardian's or staff member's current tags (students too, by the same path). */
@Controller('academics/schools/:schoolId/people')
@UseGuards(JwtAuthGuard)
export class PersonTagsController {
  constructor(private readonly tags: PeopleTagsService) {}

  /** GET /academics/schools/:schoolId/people/:personType/:personId/tags */
  @Get(':personType/:personId/tags')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async personTags(
    @Param('schoolId') schoolId: string,
    @Param('personType') personTypeRaw: string,
    @Param('personId') personId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StudentTagListDto> {
    const personType = taggedPersonTypeSchema.safeParse(personTypeRaw);
    if (!personType.success) {
      throw new BadRequestException({ code: 'INVALID_PERSON_TYPE', message: `personType must be one of: ${taggedPersonTypeSchema.options.join(', ')}`, meta: { personType: personTypeRaw } });
    }
    return this.tags.personTags(schoolId, personType.data, personId, contextOf(tenant, req));
  }
}

/** #1948 — saved groups and their members. */
@Controller('academics/schools/:schoolId/groups')
@UseGuards(JwtAuthGuard)
export class PeopleGroupsController {
  constructor(private readonly groups: PeopleGroupsService) {}

  /** GET /academics/schools/:schoolId/groups */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async list(@Param('schoolId') schoolId: string, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<PeopleGroupListDto> {
    return this.groups.listGroups(schoolId, contextOf(tenant, req));
  }

  /** POST /academics/schools/:schoolId/groups */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(createPeopleGroupSchema, 'peopleGroups.create')
  async create(
    @Param('schoolId') schoolId: string,
    @Body() dto: CreatePeopleGroupDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PeopleGroupResponseDto> {
    return this.groups.createGroup(schoolId, dto, contextOf(tenant, req));
  }

  /** POST /academics/schools/:schoolId/groups/preview — a rule's live count and first members, before saving. */
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(previewPeopleGroupSchema, 'peopleGroups.preview')
  async preview(
    @Param('schoolId') schoolId: string,
    @Body() dto: PreviewPeopleGroupDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PeopleGroupMembersDto> {
    return this.groups.previewRule(schoolId, dto, contextOf(tenant, req));
  }

  /** GET /academics/schools/:schoolId/groups/:groupId */
  @Get(':groupId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async get(
    @Param('schoolId') schoolId: string,
    @Param('groupId') groupId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PeopleGroupResponseDto> {
    return this.groups.getGroup(schoolId, groupId, contextOf(tenant, req));
  }

  /** PATCH /academics/schools/:schoolId/groups/:groupId */
  @Patch(':groupId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(updatePeopleGroupSchema, 'peopleGroups.update')
  async update(
    @Param('schoolId') schoolId: string,
    @Param('groupId') groupId: string,
    @Body() dto: UpdatePeopleGroupDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PeopleGroupResponseDto> {
    return this.groups.updateGroup(schoolId, groupId, dto, contextOf(tenant, req));
  }

  /** DELETE /academics/schools/:schoolId/groups/:groupId */
  @Delete(':groupId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  async remove(
    @Param('schoolId') schoolId: string,
    @Param('groupId') groupId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    await this.groups.deleteGroup(schoolId, groupId, contextOf(tenant, req));
  }

  /** GET /academics/schools/:schoolId/groups/:groupId/members?asOf=YYYY-MM-DD */
  @Get(':groupId/members')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async members(
    @Param('schoolId') schoolId: string,
    @Param('groupId') groupId: string,
    @Query('asOf') asOf: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PeopleGroupMembersDto> {
    return this.groups.groupMembers(schoolId, groupId, { asOf: asOfParam(asOf) }, contextOf(tenant, req));
  }
}
