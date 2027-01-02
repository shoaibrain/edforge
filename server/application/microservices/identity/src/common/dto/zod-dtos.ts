/**
 * Zod-based DTOs for Identity Service
 * 
 * This file creates NestJS-compatible DTO classes from Zod schemas.
 * Use these DTOs in controllers for automatic validation.
 * 
 * The schemas are defined in @aibrains/shared-types and are the
 * single source of truth for data validation.
 */

import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  // User schemas
  createUserSchema,
  createParentAccountSchema,
  createStudentAccountSchema,
  updateUserSchema,
  peopleAuditQuerySchema,
  updatePreferencesSchema,
  
  // Auth schemas
  refreshTokenSchema,
  logoutSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  
  // Security schemas
  
  // Tenant schemas
  updateTenantSchema,
  updateWorkspaceSettingsSchema,
  
  // School schemas
  createSchoolSchema,
  updateSchoolSchema,
  updateSchoolGradeLevelsSchema,
  transitionSchoolStatusSchema,
  
  // Role schemas
  assignRoleSchema,
  grantReviewAccessSchema,
  endReviewAccessSchema,
  updateRoleSchema,
  checkPermissionSchema,
  deactivateRoleSchema,
  changeGlobalRoleSchema,
  changeSchoolRoleSchema,
  
  // Session schemas
  revokeSessionSchema,
  revokeAllSessionsSchema,
  
  // Academic Year schemas
  createAcademicYearSchema,
  updateAcademicYearSchema,
  updateAcademicYearStatusSchema,
  rolloverAcademicYearSchema,
  createGradingPeriodSchema,
  updateGradingPeriodSchema,
  createHolidaySchema,
  bulkCreateHolidaysSchema,

  // Calendar schemas (Ed-Fi Calendar Domain)
  createCalendarSchema,
  updateCalendarSchema,
  createCalendarDateSchema,
  updateCalendarDateSchema,
  generateCalendarSchema,
  bulkUpdateCalendarDatesSchema,

  // Academic Session schemas (Ed-Fi Session)
  createAcademicSessionSchema,
  updateAcademicSessionSchema,

  // Department schemas
  createDepartmentSchema,
  updateDepartmentSchema,
  updateSchoolConfigSchema,

  // Staff schemas
  createStaffSchema,
  staffImportSchema,
  updateStaffSchema,
  updateEmploymentStatusSchema,
  staffFilterSchema,
  createStaffWithUserSchema,
  createStaffAccountSchema,
  staffSummaryQuerySchema,
  sendInvitationSchema,
  changeLoginEmailSchema,
  userListQuerySchema,
  userTimelineQuerySchema,

  // Staff Assignment schemas
  createStaffAssignmentSchema,
  updateStaffAssignmentSchema,

  // Education Organization schemas
  createStateEducationAgencySchema,
  updateStateEducationAgencySchema,
  createLocalEducationAgencySchema,
  updateLocalEducationAgencySchema,
  leaFilterSchema,
  createEducationServiceCenterSchema,
  updateEducationServiceCenterSchema,
  escFilterSchema,

  // Network schemas
  createEducationOrgNetworkSchema,
  updateEducationOrgNetworkSchema,
  networkFilterSchema,
  createNetworkAssociationSchema,
  updateNetworkAssociationSchema,

  // Class Period schemas (Ed-Fi Master Schedule)
  createClassPeriodSchema,
  updateClassPeriodSchema,

  // Bell Schedule schemas (Ed-Fi Master Schedule)
  createBellScheduleSchema,
  updateBellScheduleSchema,
  applyBellSchedulePresetSchema,

  // Calendar Block schemas (Sprint C4)
  createCalendarBlockSchema,
  updateCalendarBlockSchema,

  // Location schemas (Ed-Fi Master Schedule)
  createLocationSchema,
  updateLocationSchema,

  // Leave schemas (Sprint C0.b.1 — close the cancel 500 by adding
  // runtime Zod validation on the approve/reject/cancel endpoints)
  approveLeaveSchema,
  rejectLeaveSchema,
  cancelLeaveSchema,
} from '@aibrains/shared-types';

// ============================================
// User DTOs
// ============================================

export class CreateUserDtoZ extends createZodDto(createUserSchema) {}
export class CreateParentAccountDtoZ extends createZodDto(createParentAccountSchema) {}
export class CreateStudentAccountDtoZ extends createZodDto(createStudentAccountSchema) {}
export class UpdateUserDtoZ extends createZodDto(updateUserSchema) {}
export class PeopleAuditQueryDtoZ extends createZodDto(peopleAuditQuerySchema) {}
export class UpdatePreferencesDtoZ extends createZodDto(updatePreferencesSchema) {}

// ============================================
// Auth DTOs
// ============================================

export class RefreshTokenDtoZ extends createZodDto(refreshTokenSchema) {}
export class LogoutDtoZ extends createZodDto(logoutSchema) {}
export class ForgotPasswordDtoZ extends createZodDto(forgotPasswordSchema) {}
export class ResetPasswordDtoZ extends createZodDto(resetPasswordSchema) {}

// ============================================
// Security DTOs
// ============================================


// ============================================
// Tenant DTOs
// ============================================

export class UpdateTenantDtoZ extends createZodDto(updateTenantSchema) {}
export class UpdateWorkspaceSettingsDtoZ extends createZodDto(updateWorkspaceSettingsSchema) {}

// ============================================
// School DTOs
// ============================================

export class CreateSchoolDtoZ extends createZodDto(createSchoolSchema) {}
export class UpdateSchoolDtoZ extends createZodDto(updateSchoolSchema) {}
export class UpdateSchoolGradeLevelsDtoZ extends createZodDto(updateSchoolGradeLevelsSchema) {}
export class TransitionSchoolStatusDtoZ extends createZodDto(transitionSchoolStatusSchema) {}

// ============================================
// Role DTOs
// ============================================

export class AssignRoleDtoZ extends createZodDto(assignRoleSchema) {}
export class GrantReviewAccessDtoZ extends createZodDto(grantReviewAccessSchema) {}
export class EndReviewAccessDtoZ extends createZodDto(endReviewAccessSchema) {}
export class UpdateRoleDtoZ extends createZodDto(updateRoleSchema) {}
export class CheckPermissionDtoZ extends createZodDto(checkPermissionSchema) {}
export class DeactivateRoleDtoZ extends createZodDto(deactivateRoleSchema) {}
export class ChangeGlobalRoleDtoZ extends createZodDto(changeGlobalRoleSchema) {}
export class ChangeSchoolRoleDtoZ extends createZodDto(changeSchoolRoleSchema) {}

// ============================================
// Session DTOs
// ============================================

export class RevokeSessionDtoZ extends createZodDto(revokeSessionSchema) {}
export class RevokeAllSessionsDtoZ extends createZodDto(revokeAllSessionsSchema) {}

// ============================================
// Academic Year DTOs
// ============================================

export class CreateAcademicYearDtoZ extends createZodDto(createAcademicYearSchema) {}
export class UpdateAcademicYearDtoZ extends createZodDto(updateAcademicYearSchema) {}
export class UpdateAcademicYearStatusDtoZ extends createZodDto(updateAcademicYearStatusSchema) {}
export class RolloverAcademicYearDtoZ extends createZodDto(rolloverAcademicYearSchema) {}
export class CreateGradingPeriodDtoZ extends createZodDto(createGradingPeriodSchema) {}
export class UpdateGradingPeriodDtoZ extends createZodDto(updateGradingPeriodSchema) {}
export class CreateHolidayDtoZ extends createZodDto(createHolidaySchema) {}
export class BulkCreateHolidaysDtoZ extends createZodDto(bulkCreateHolidaysSchema) {}

// ============================================
// Calendar DTOs (Ed-Fi Calendar Domain)
// ============================================

export class CreateCalendarDtoZ extends createZodDto(createCalendarSchema) {}
export class UpdateCalendarDtoZ extends createZodDto(updateCalendarSchema) {}
export class CreateCalendarDateDtoZ extends createZodDto(createCalendarDateSchema) {}
export class UpdateCalendarDateDtoZ extends createZodDto(updateCalendarDateSchema) {}
export class GenerateCalendarDtoZ extends createZodDto(generateCalendarSchema) {}
export class BulkUpdateCalendarDatesDtoZ extends createZodDto(bulkUpdateCalendarDatesSchema) {}

// ============================================
// Academic Session DTOs (Ed-Fi Session)
// ============================================

export class CreateAcademicSessionDtoZ extends createZodDto(createAcademicSessionSchema) {}
export class UpdateAcademicSessionDtoZ extends createZodDto(updateAcademicSessionSchema) {}

// ============================================
// Class Period DTOs (Ed-Fi Master Schedule)
// ============================================

export class CreateClassPeriodDtoZ extends createZodDto(createClassPeriodSchema) {}
export class UpdateClassPeriodDtoZ extends createZodDto(updateClassPeriodSchema) {}

// ============================================
// Bell Schedule DTOs (Ed-Fi Master Schedule)
// ============================================

export class CreateBellScheduleDtoZ extends createZodDto(createBellScheduleSchema) {}
export class UpdateBellScheduleDtoZ extends createZodDto(updateBellScheduleSchema) {}
export class ApplyBellSchedulePresetDtoZ extends createZodDto(applyBellSchedulePresetSchema) {}

// ============================================
// Calendar Block DTOs (Sprint C4 — Multi-Day Event Blocks)
// ============================================

export class CreateCalendarBlockDtoZ extends createZodDto(createCalendarBlockSchema) {}
export class UpdateCalendarBlockDtoZ extends createZodDto(updateCalendarBlockSchema) {}

// ============================================
// Location DTOs (Ed-Fi Master Schedule)
// ============================================

export class CreateLocationDtoZ extends createZodDto(createLocationSchema) {}
export class UpdateLocationDtoZ extends createZodDto(updateLocationSchema) {}

// ============================================
// Department DTOs
// ============================================

export class CreateDepartmentDtoZ extends createZodDto(createDepartmentSchema) {}
export class UpdateDepartmentDtoZ extends createZodDto(updateDepartmentSchema) {}
export class UpdateSchoolConfigDtoZ extends createZodDto(updateSchoolConfigSchema) {}

// ============================================
// Staff DTOs
// ============================================

export class CreateStaffDtoZ extends createZodDto(createStaffSchema) {}
export class StaffImportDtoZ extends createZodDto(staffImportSchema) {}
export class UpdateStaffDtoZ extends createZodDto(updateStaffSchema) {}
export class UpdateEmploymentStatusDtoZ extends createZodDto(updateEmploymentStatusSchema) {}
export class StaffFilterDtoZ extends createZodDto(staffFilterSchema) {}
export class CreateStaffWithUserDtoZ extends createZodDto(createStaffWithUserSchema) {}
export class CreateStaffAccountDtoZ extends createZodDto(createStaffAccountSchema) {}
export class StaffSummaryQueryDtoZ extends createZodDto(staffSummaryQuerySchema) {}
export class SendInvitationDtoZ extends createZodDto(sendInvitationSchema) {}
export const rebindStaffLoginSchema = z.object({
  action: z.literal('rebind_user'),
  targetUserId: z.string().min(1),
  reason: z.string().trim().min(1).max(500).optional(),
  confirmUnlinkActive: z.boolean().optional(),
}).strict();
export type RebindStaffLoginDto = z.infer<typeof rebindStaffLoginSchema>;

export const staffAccountPatchSchema = z.object({
  action: z.enum(['change_email', 'rebind_user', 'unlink']),
  email: z.string().email().optional(),
  targetUserId: z.string().min(1).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
  confirmUnlinkActive: z.boolean().optional(),
}).strict().superRefine((val, ctx) => {
  if (val.action === 'change_email') {
    const parsed = changeLoginEmailSchema.safeParse(val);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) ctx.addIssue(issue);
    }
  } else if (val.action === 'unlink') {
    if (val.email || val.targetUserId || val.confirmUnlinkActive !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'unlink takes only a reason' });
    }
  } else {
    const parsed = rebindStaffLoginSchema.safeParse(val);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) ctx.addIssue(issue);
    }
  }
});

export interface UnlinkStaffLoginResultDto {
  staffId: string;
  userId: string;
  outcome: 'unlinked';
  /** False for a join made before joins were audited: its staff grants are removed and nothing else is restored. */
  joinRecorded: boolean;
}

export interface RebindStaffLoginResultDto {
  staffId: string;
  userId: string;
  previousUserId?: string;
  email: string;
  accessStatus: 'active' | 'invited' | 'disabled' | 'none';
  outcome: 'rebound' | 'already_linked';
}

export class ChangeLoginEmailDtoZ extends createZodDto(changeLoginEmailSchema) {}
export class StaffAccountPatchDtoZ extends createZodDto(staffAccountPatchSchema) {}
export class UserListQueryDtoZ extends createZodDto(userListQuerySchema) {}
export class UserTimelineQueryDtoZ extends createZodDto(userTimelineQuerySchema) {}

// ============================================
// Staff Assignment DTOs
// ============================================

export class CreateStaffAssignmentDtoZ extends createZodDto(createStaffAssignmentSchema) {}
export class UpdateStaffAssignmentDtoZ extends createZodDto(updateStaffAssignmentSchema) {}

// ============================================
// Education Organization DTOs
// ============================================

export class CreateSeaDtoZ extends createZodDto(createStateEducationAgencySchema) {}
export class UpdateSeaDtoZ extends createZodDto(updateStateEducationAgencySchema) {}
export class CreateLeaDtoZ extends createZodDto(createLocalEducationAgencySchema) {}
export class UpdateLeaDtoZ extends createZodDto(updateLocalEducationAgencySchema) {}
export class LeaFilterDtoZ extends createZodDto(leaFilterSchema) {}
export class CreateEscDtoZ extends createZodDto(createEducationServiceCenterSchema) {}
export class UpdateEscDtoZ extends createZodDto(updateEducationServiceCenterSchema) {}
export class EscFilterDtoZ extends createZodDto(escFilterSchema) {}

// ============================================
// Network DTOs
// ============================================

export class CreateNetworkDtoZ extends createZodDto(createEducationOrgNetworkSchema) {}
export class UpdateNetworkDtoZ extends createZodDto(updateEducationOrgNetworkSchema) {}
export class NetworkFilterDtoZ extends createZodDto(networkFilterSchema) {}
export class CreateNetworkAssociationDtoZ extends createZodDto(createNetworkAssociationSchema) {}
export class UpdateNetworkAssociationDtoZ extends createZodDto(updateNetworkAssociationSchema) {}

// ============================================
// Leave DTOs (Sprint C0.b.1)
// ============================================
//
// The cancel endpoint previously imported the raw `CancelLeaveDto` *type*
// (not a Zod-validated class), so malformed bodies bypassed validation
// and `cancellationReason: undefined` reached the DDB UpdateItem
// expression, which rejected the undefined value with a 500. Adding the
// `…DtoZ` classes here + switching the controller to import them gives
// us runtime 400s on malformed bodies for all three transition endpoints.

export class ApproveLeaveDtoZ extends createZodDto(approveLeaveSchema) {}
export class RejectLeaveDtoZ extends createZodDto(rejectLeaveSchema) {}
export class CancelLeaveDtoZ extends createZodDto(cancelLeaveSchema) {}

