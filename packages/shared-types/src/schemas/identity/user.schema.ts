/**
 * User Schemas - Identity Service
 * 
 * Zod schemas for user management DTOs.
 * Single source of truth for user data shapes used by both frontend and backend.
 */

import { z } from 'zod';
import {
  emailSchema,
  phoneSchema,
  urlSchema,
  isoDateSchema,
  addressLandmarkSchema,
  createPaginatedResponseSchema
} from '../common';
import { staffRoleSchema } from './staff.schema';
import { samePersonAnswerSchema, samePersonLinkSchema } from './same-person.schema';

// ============================================
// Enums
// ============================================

export const globalRoleSchema = z.enum(['TenantAdmin', 'TenantUser']);
export type GlobalRole = z.infer<typeof globalRoleSchema>;

export const userStatusSchema = z.enum(['active', 'inactive', 'pending', 'suspended', 'locked']);
export type UserStatus = z.infer<typeof userStatusSchema>;

export const userStatusUpdateSchema = z.enum(['active', 'inactive', 'suspended']);
export type UserStatusUpdate = z.infer<typeof userStatusUpdateSchema>;

/**
 * CORE-8.B01 (LC-10) — whether the account can be used: invited (the
 * invitation is still valid), expired (invited, never signed in, and the
 * temporary password has lapsed), active (has signed in) or disabled.
 */
export const accountStatusSchema = z.enum(['invited', 'expired', 'active', 'disabled']);
export type AccountStatus = z.infer<typeof accountStatusSchema>;

// ============================================
// Address Schema
// ============================================

export const userAddressSchema = z.object({
  street: z.string().max(100).optional(),
  street2: z.string().max(100).optional(),
  city: z.string().max(50).optional(),
  state: z.string().max(50).optional(),
  postalCode: z.string().max(20).optional(),
  country: z.string().max(50).optional(),
  // Same shapes and limits as the student/staff Nepal extension fields.
  province: z.string().max(100).optional(),
  district: z.string().max(100).optional(),
  municipality: z.string().max(100).optional(),
  wardNumber: z.string().max(10).optional(),
  landmark: addressLandmarkSchema.optional(),
});

export type UserAddressDto = z.infer<typeof userAddressSchema>;

// ============================================
// Create User Schema
// ============================================

export const createUserSchema = z.object({
  samePerson: samePersonAnswerSchema.optional(),
  email: emailSchema,
  firstName: z.string().min(2).max(50),
  lastName: z.string().min(2).max(50),
  middleName: z.string().max(50).optional(),
  phone: z.string().max(30).optional(),
  globalRole: globalRoleSchema.default('TenantUser').optional(),
  temporaryPassword: z.string().min(8).optional(),

  // Staff bridge fields — when present, auto-creates a linked Staff record
  schoolId: z.string().uuid().optional(),
  staffRole: staffRoleSchema.optional(),
  departmentId: z.string().uuid().optional(),
});

export type CreateUserDto = z.infer<typeof createUserSchema>;

// ============================================
// Update User Schema
// ============================================

export const updateUserSchema = z.object({
  firstName: z.string().min(2).max(50).optional(),
  lastName: z.string().min(2).max(50).optional(),
  middleName: z.string().max(50).optional(),
  displayName: z.string().max(100).optional(),
  phone: z.string().max(30).optional(),
  avatarUrl: urlSchema.optional(),
  address: userAddressSchema.optional(),
  status: userStatusUpdateSchema.optional(),
});

export type UpdateUserDto = z.infer<typeof updateUserSchema>;

// ============================================
// User Response Schema
// ============================================

export const userResponseSchema = z.object({
  userId: z.string(),
  staffId: z.string().uuid().optional(),
  email: z.string().email(),
  firstName: z.string(),
  lastName: z.string(),
  middleName: z.string().optional(),
  displayName: z.string().optional(),
  phone: z.string().optional(),
  avatarUrl: z.string().optional(),
  address: userAddressSchema.optional(),
  globalRole: globalRoleSchema,
  status: userStatusSchema,
  /** CORE-8.B01 — projected from the USER row and Cognito. */
  accountStatus: accountStatusSchema.optional(),
  /** CORE-8.B03 — when the latest invitation was sent. */
  lastInvitedAt: isoDateSchema.optional(),
  lastLoginAt: isoDateSchema.optional(),
  mfaEnabled: z.boolean().optional(),
  /** R4B-6 — present when the user has a photo; `photoUrl` changes with it. */
  photoVersion: z.string().optional(),
  photoUrl: z.string().optional(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
});

export type UserResponseDto = z.infer<typeof userResponseSchema>;

// ============================================
// User List Response Schema
// ============================================

export const userListResponseSchema = createPaginatedResponseSchema(userResponseSchema);
export type UserListResponseDto = z.infer<typeof userListResponseSchema>;

// ============================================
// Notification Schemas
// ============================================

export const digestFrequencySchema = z.enum(['immediate', 'daily', 'weekly', 'never']);
export type DigestFrequency = z.infer<typeof digestFrequencySchema>;

export const emailChannelSchema = z.object({
  enabled: z.boolean().default(true).optional(),
  digest: digestFrequencySchema.default('immediate').optional(),
});

export type EmailChannelDto = z.infer<typeof emailChannelSchema>;

export const pushChannelSchema = z.object({
  enabled: z.boolean().default(true).optional(),
});

export type PushChannelDto = z.infer<typeof pushChannelSchema>;

export const smsChannelSchema = z.object({
  enabled: z.boolean().default(false).optional(),
  phone: z.string().optional(),
});

export type SmsChannelDto = z.infer<typeof smsChannelSchema>;

export const notificationChannelsSchema = z.object({
  email: emailChannelSchema.optional(),
  push: pushChannelSchema.optional(),
  sms: smsChannelSchema.optional(),
});

export type NotificationChannelsDto = z.infer<typeof notificationChannelsSchema>;

export const notificationCategoriesSchema = z.object({
  announcements: z.boolean().default(true).optional(),
  attendance: z.boolean().default(true).optional(),
  grades: z.boolean().default(true).optional(),
  messages: z.boolean().default(true).optional(),
  calendar: z.boolean().default(true).optional(),
  billing: z.boolean().default(true).optional(),
  security: z.boolean().default(true).optional(), // Cannot be disabled
});

export type NotificationCategoriesDto = z.infer<typeof notificationCategoriesSchema>;

export const notificationPreferencesSchema = z.object({
  channels: notificationChannelsSchema.optional(),
  categories: notificationCategoriesSchema.optional(),
});

export type NotificationPreferencesDto = z.infer<typeof notificationPreferencesSchema>;

// Flat notification structure for updates (frontend-aligned)
export const flatNotificationsSchema = z.object({
  email: z.boolean().optional(),
  push: z.boolean().optional(),
  sms: z.boolean().optional(),
  digest: digestFrequencySchema.optional(),
});

export type FlatNotificationsDto = z.infer<typeof flatNotificationsSchema>;

// ============================================
// User Preferences Schemas
// ============================================

export const themeSchema = z.enum(['light', 'dark', 'system']);
export type Theme = z.infer<typeof themeSchema>;

export const timeFormatSchema = z.enum(['12h', '24h']);
export type TimeFormat = z.infer<typeof timeFormatSchema>;

export const weekStartSchema = z.enum(['sunday', 'monday']);
export type WeekStart = z.infer<typeof weekStartSchema>;

/**
 * The languages the app is written in: English and Nepali. A region tag
 * (en-US, ne-NP) is accepted and stored as the bare language.
 */
export const preferredLanguageSchema = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/_/g, '-').replace(/^(en|ne)-[a-z]{2}$/, '$1') : v),
  z.enum(['en', 'ne']),
);

export const updatePreferencesSchema = z.object({
  theme: themeSchema.default('system').optional(),
  language: preferredLanguageSchema.optional(),
  timezone: z.string().default('America/New_York').optional(),
  dateFormat: z.string().default('MM/DD/YYYY').optional(),
  timeFormat: timeFormatSchema.default('12h').optional(),
  weekStartsOn: weekStartSchema.default('sunday').optional(),
  notifications: z.union([notificationPreferencesSchema.strict(), flatNotificationsSchema.strict()]).optional(),
  defaultSchoolId: z.string().optional(),
});

export type UpdatePreferencesDto = z.infer<typeof updatePreferencesSchema>;

export const userPreferencesResponseSchema = z.object({
  tenantId: z.string(),
  userId: z.string(),
  theme: themeSchema,
  language: z.string(),
  timezone: z.string(),
  dateFormat: z.string(),
  timeFormat: timeFormatSchema,
  weekStartsOn: weekStartSchema,
  notifications: notificationPreferencesSchema,
  defaultSchoolId: z.string().optional(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  version: z.number().int().min(0),
});

export type UserPreferencesResponseDto = z.infer<typeof userPreferencesResponseSchema>;

// ============================================
// Create Parent Account Schema
// ============================================

export const createParentAccountSchema = z.object({
  samePerson: samePersonLinkSchema.optional(),
  email: emailSchema,
  firstName: z.string().min(2).max(50),
  lastName: z.string().min(2).max(50),
  phone: z.string().max(30).optional(),
  temporaryPassword: z.string().min(8).optional(),
  schoolId: z.string().uuid(),
  studentId: z.string().uuid(),
  guardianId: z.string().optional(),
});

export type CreateParentAccountDto = z.infer<typeof createParentAccountSchema>;

export const parentAccountResponseSchema = userResponseSchema.extend({
  schoolId: z.string(),
  studentId: z.string(),
  schoolRole: z.literal('Parent'),
  /** An account with this email already existed and was reused (CORE-5.B12; always set from then on). */
  reused: z.boolean().optional(),
  /** A Cognito invitation was sent (false when an existing account was reused). */
  inviteSent: z.boolean().optional(),
});

export type ParentAccountResponseDto = z.infer<typeof parentAccountResponseSchema>;

// ============================================
// Create Student Account Schema
// ============================================

export const createStudentAccountSchema = z.object({
  samePerson: samePersonAnswerSchema.optional(),
  email: emailSchema,
  firstName: z.string().min(2).max(50),
  lastName: z.string().min(2).max(50),
  temporaryPassword: z.string().min(8).optional(),
  schoolId: z.string().uuid(),
  studentId: z.string().uuid(),
});

export type CreateStudentAccountDto = z.infer<typeof createStudentAccountSchema>;

export const studentAccountResponseSchema = userResponseSchema.extend({
  schoolId: z.string(),
  studentId: z.string(),
  schoolRole: z.literal('Student'),
});

export type StudentAccountResponseDto = z.infer<typeof studentAccountResponseSchema>;

// ============================================
// School Assignment Schemas
// ============================================

export const schoolRoleSchema = z.enum([
  'Principal',
  'VicePrincipal',
  'Teacher',
  'Accountant',
  'Staff',
  'Counselor',
  'Nurse',
  'TransportCrew',
  'Librarian',
  'Support',
  'Student',
  'Parent',
]);

export type SchoolRole = z.infer<typeof schoolRoleSchema>;

export const schoolAssignmentSchema = z.object({
  schoolId: z.string(),
  schoolName: z.string(),
  role: z.string(), // Allow any string to support custom roles
  /** Every role held at the school; `role` is the most senior of them. */
  roles: z.array(z.string()).optional(),
  /**
   * The staff jobs recorded for the signed-in person at the school, such as
   * `librarian`. Only on their own `/users/me`. It grants nothing.
   */
  staffKinds: z.array(z.string()).optional(),
  /** The school's lifecycle status (#1628 R4B-1). */
  schoolStatus: z.string().optional(),
});

export type SchoolAssignmentDto = z.infer<typeof schoolAssignmentSchema>;

export const userAssignmentsResponseSchema = z.object({
  userId: z.string(),
  assignments: z.array(schoolAssignmentSchema),
});

export type UserAssignmentsResponseDto = z.infer<typeof userAssignmentsResponseSchema>;

// ============================================
// Current User Profile Schema (GET /users/me)
// ============================================

export const currentUserProfileSchema = z.object({
  userId: z.string(),
  email: z.string().email(),
  firstName: z.string(),
  lastName: z.string(),
  middleName: z.string().optional(),
  displayName: z.string().optional(),
  phone: z.string().optional(),
  avatarUrl: z.string().optional(),
  address: userAddressSchema.optional(),
  globalRole: globalRoleSchema,
  status: userStatusSchema,
  tenantId: z.string(),
  tenantName: z.string().optional(),
  /** The tenant's archetype (e.g. PABSON, GENERIC), readable by every member (#1628 R4B-1). */
  archetype: z.string().optional(),
  /** Schools the user can work in: `inactive`, `closed` and `archived` schools are left out. */
  assignments: z.array(schoolAssignmentSchema),
  defaultSchoolId: z.string().optional(),
  lastLoginAt: isoDateSchema.optional(),
  mfaEnabled: z.boolean().optional(),
  photoVersion: z.string().optional(),
  photoUrl: z.string().optional(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
});

export type CurrentUserProfileDto = z.infer<typeof currentUserProfileSchema>;


// ============================================
// School-scoped user lookup (CORE-5.B10)
// ============================================

/** GET /schools/:schoolId/users/lookup?email= — whether an account exists, without exposing more of it. */
export const schoolUserLookupResponseSchema = z.object({
  userId: z.string(),
  accountStatus: userStatusSchema,
});
export type SchoolUserLookupResponseDto = z.infer<typeof schoolUserLookupResponseSchema>;

// ============================================
// Profile photo (R4B-6) — users and staff
// ============================================

export const PROFILE_PHOTO_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const PROFILE_PHOTO_MAX_BYTES = 2 * 1024 * 1024;

/** POST /users/:id/photo, POST /staff/:staffId/photo */
export const profilePhotoUploadRequestSchema = z.object({
  contentType: z.enum(PROFILE_PHOTO_CONTENT_TYPES),
  size: z.number().int().positive().max(PROFILE_PHOTO_MAX_BYTES),
}).strict();
export type ProfilePhotoUploadRequestDto = z.infer<typeof profilePhotoUploadRequestSchema>;

export const profilePhotoUploadResponseSchema = z.object({
  uploadUrl: z.string(),
  key: z.string(),
  /** Headers the PUT must carry; they are signed into the URL. */
  headers: z.record(z.string()).optional(),
  expiresIn: z.number().int(),
});
export type ProfilePhotoUploadResponseDto = z.infer<typeof profilePhotoUploadResponseSchema>;

/** PATCH /users/:id/photo, PATCH /staff/:staffId/photo */
export const profilePhotoCompleteRequestSchema = z.object({
  key: z.string().min(1).max(512),
}).strict();
export type ProfilePhotoCompleteRequestDto = z.infer<typeof profilePhotoCompleteRequestSchema>;

export const profilePhotoResponseSchema = z.object({
  photoVersion: z.string(),
  photoUrl: z.string(),
});
export type ProfilePhotoResponseDto = z.infer<typeof profilePhotoResponseSchema>;

/** GET /users/:id/photo?v=&size=96, GET /staff/:staffId/photo?v=&size=96 */
export const PROFILE_PHOTO_SIZES = ['96'] as const;
export const profilePhotoQuerySchema = z.object({
  v: z.string().max(64).optional(),
  /** `96`: the 96px square copy made at upload; the full photo when there is none. */
  size: z.enum(PROFILE_PHOTO_SIZES).optional(),
});
export type ProfilePhotoQueryDto = z.infer<typeof profilePhotoQuerySchema>;
