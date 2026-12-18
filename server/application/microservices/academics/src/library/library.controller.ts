import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import type { RequestContext } from '../common/entities';
import { LibraryService } from './library.service';
import {
  AddLibraryCopyDto, BillLibraryFineDto, CreateLibraryTitleDto, IssueLibraryLoanDto, LibraryFinesQueryDto,
  LibraryLoansQueryDto, LibrarySchoolQueryDto, LibrarySettingsDto, LibraryTitleQueryDto, ReturnLibraryLoanDto,
  SetLibraryCopyStatusDto, UpdateLibraryTitleDto, WaiveLibraryFineDto,
} from './library.dto';

/** #1936 (C5.1–C5.3) — the school library; every route answers 409 LIBRARY_DISABLED until `acadLibrary` is on. */
@Controller('academics/library')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class LibraryController {
  constructor(private readonly library: LibraryService) {}

  @Get('settings')
  @RequirePermission({ resource: 'library', action: 'view' })
  settings(@Query() q: LibrarySchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.settings(q.schoolId, contextOf(t, req));
  }

  @Put('settings')
  @RequirePermission({ resource: 'library', action: 'manage' })
  saveSettings(@Query() q: LibrarySchoolQueryDto, @Body() dto: LibrarySettingsDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.saveSettings(q.schoolId, dto, contextOf(t, req));
  }

  @Get('titles')
  @RequirePermission({ resource: 'library', action: 'view' })
  titles(@Query() q: LibraryTitleQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.listTitles(q.schoolId, q.q, contextOf(t, req));
  }

  @Post('titles')
  @RequirePermission({ resource: 'library', action: 'manage' })
  createTitle(@Body() dto: CreateLibraryTitleDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.createTitle(dto, contextOf(t, req));
  }

  @Get('titles/:titleId')
  @RequirePermission({ resource: 'library', action: 'view' })
  title(@Param('titleId', ParseUUIDPipe) titleId: string, @Query() q: LibrarySchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.getTitle(q.schoolId, titleId, contextOf(t, req));
  }

  @Patch('titles/:titleId')
  @RequirePermission({ resource: 'library', action: 'manage' })
  updateTitle(@Param('titleId', ParseUUIDPipe) titleId: string, @Query() q: LibrarySchoolQueryDto, @Body() dto: UpdateLibraryTitleDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.updateTitle(q.schoolId, titleId, dto, contextOf(t, req));
  }

  @Post('titles/:titleId/copies')
  @RequirePermission({ resource: 'library', action: 'manage' })
  addCopy(@Param('titleId', ParseUUIDPipe) titleId: string, @Body() dto: AddLibraryCopyDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.addCopy(titleId, dto, contextOf(t, req));
  }

  @Post('titles/:titleId/copies/:copyId/status')
  @HttpCode(200)
  @RequirePermission({ resource: 'library', action: 'manage' })
  setCopyStatus(@Param('titleId', ParseUUIDPipe) titleId: string, @Param('copyId', ParseUUIDPipe) copyId: string, @Body() dto: SetLibraryCopyStatusDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.setCopyStatus(titleId, copyId, dto, contextOf(t, req));
  }

  /** GET /academics/library/copies/:barcode?schoolId= — what a scanned barcode is, and its open loan. */
  @Get('copies/:barcode')
  @RequirePermission({ resource: 'library', action: 'view' })
  lookup(@Param('barcode') barcode: string, @Query() q: LibrarySchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.lookupBarcode(q.schoolId, barcode, contextOf(t, req));
  }

  @Post('loans')
  @RequirePermission({ resource: 'library', action: 'edit' })
  issue(@Body() dto: IssueLibraryLoanDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.issue(dto, contextOf(t, req));
  }

  @Get('loans')
  @RequirePermission({ resource: 'library', action: 'view' })
  borrowerLoans(@Query() q: LibraryLoansQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.borrowerLoans(q.schoolId, q.borrowerId, contextOf(t, req));
  }

  @Get('loans/overdue')
  @RequirePermission({ resource: 'library', action: 'view' })
  overdue(@Query() q: LibrarySchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.overdue(q.schoolId, contextOf(t, req));
  }

  @Post('returns')
  @HttpCode(200)
  @RequirePermission({ resource: 'library', action: 'edit' })
  returnCopy(@Body() dto: ReturnLibraryLoanDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.returnCopy(dto.schoolId, dto.barcode, contextOf(t, req), dto.lost ? { replacementNpr: dto.replacementNpr ?? 0 } : undefined);
  }

  @Get('fines')
  @RequirePermission({ resource: 'library', action: 'view' })
  fines(@Query() q: LibraryFinesQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.fines(q.schoolId, q.status, contextOf(t, req));
  }

  @Post('fines/:loanId/waive')
  @HttpCode(200)
  @RequirePermission({ resource: 'library', action: 'approve' })
  waive(@Param('loanId', ParseUUIDPipe) loanId: string, @Body() dto: WaiveLibraryFineDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.waiveFine(dto.schoolId, loanId, dto.reason, contextOf(t, req));
  }

  /** Marks the fine billed once the office has put its `invoiceLine` on the student's finance invoice. */
  @Post('fines/:loanId/billed')
  @HttpCode(200)
  @RequirePermission({ resource: 'library', action: 'approve' })
  billed(@Param('loanId', ParseUUIDPipe) loanId: string, @Body() dto: BillLibraryFineDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.library.billFine(dto.schoolId, loanId, dto.invoiceId, contextOf(t, req));
  }
}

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
