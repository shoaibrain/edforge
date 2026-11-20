/**
 * ACAD-S9 (#1251) — messaging. A send names its recipients through current
 * associations (StaffSectionAssociation for a classroom's teachers) and
 * keeps one outcome per recipient and channel, including the ones not
 * delivered and why (POL-A2 recommended default). Recipients carry ids
 * only: never a name, phone number or email address.
 */
import { z } from 'zod';
import { isoDateSchema } from '../common';

export const MESSAGE_CHANNELS = ['in_app', 'email'] as const;
export const messageChannelSchema = z.enum(MESSAGE_CHANNELS);
export type MessageChannel = z.infer<typeof messageChannelSchema>;

/** `delivered`: in the recipient's inbox. `suppressed`: a rule held it back. `not_sent`: no delivery service for the channel yet. */
export const messageRecipientStatusSchema = z.enum(['delivered', 'suppressed', 'not_sent']);
export type MessageRecipientStatus = z.infer<typeof messageRecipientStatusSchema>;

export const MESSAGE_OUTCOME_REASONS = ['email_not_enabled', 'channel_unavailable'] as const;
export const messageOutcomeReasonSchema = z.enum(MESSAGE_OUTCOME_REASONS);
export type MessageOutcomeReason = z.infer<typeof messageOutcomeReasonSchema>;

export const messagingSchoolQuerySchema = z.object({ schoolId: z.string().uuid() });
export type MessagingSchoolQueryDto = z.infer<typeof messagingSchoolQuerySchema>;

export const sendStaffMessageSchema = z.object({
  schoolId: z.string().uuid(),
  sectionIds: z.array(z.string().uuid()).min(1).max(50),
  subject: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(5000),
  /** Defaults to in-app only. */
  channels: z.array(messageChannelSchema).min(1).max(MESSAGE_CHANNELS.length).optional(),
  /** Retrying with the same id returns the first send instead of sending again. */
  requestId: z.string().uuid().optional(),
  /** Work out the recipients and outcomes without sending or recording anything. */
  dryRun: z.boolean().optional(),
});
export type SendStaffMessageDto = z.infer<typeof sendStaffMessageSchema>;

export const staffMessageRecipientSchema = z.object({
  staffId: z.string(),
  /** The classrooms on which this person is staff today, with the Ed-Fi classroom position. */
  sections: z.array(z.object({ sectionId: z.string(), classroomPosition: z.string() })),
  channel: messageChannelSchema,
  status: messageRecipientStatusSchema,
  reason: messageOutcomeReasonSchema.optional(),
});
export type StaffMessageRecipientDto = z.infer<typeof staffMessageRecipientSchema>;

export const messageCountsSchema = z.object({
  delivered: z.number().int(),
  suppressed: z.number().int(),
  notSent: z.number().int(),
});
export type MessageCountsDto = z.infer<typeof messageCountsSchema>;

export const staffMessageSendSchema = z.object({
  sendId: z.string(),
  schoolId: z.string().uuid(),
  subject: z.string(),
  body: z.string(),
  sectionIds: z.array(z.string()),
  /** Requested classrooms that have no staff today. */
  sectionsWithoutStaff: z.array(z.string()),
  channels: z.array(messageChannelSchema),
  recipients: z.array(staffMessageRecipientSchema),
  counts: messageCountsSchema,
  dryRun: z.boolean(),
  sentAt: isoDateSchema.optional(),
  sentBy: z.string().optional(),
});
export type StaffMessageSendDto = z.infer<typeof staffMessageSendSchema>;

export const messageInboxQuerySchema = z.object({
  schoolId: z.string().uuid(),
  cursor: z.string().optional(),
});
export type MessageInboxQueryDto = z.infer<typeof messageInboxQuerySchema>;

export const messageInboxItemSchema = z.object({
  sendId: z.string(),
  schoolId: z.string().uuid(),
  subject: z.string(),
  body: z.string(),
  sectionIds: z.array(z.string()),
  sentAt: isoDateSchema,
  sentBy: z.string(),
});
export type MessageInboxItemDto = z.infer<typeof messageInboxItemSchema>;

export const messageInboxSchema = z.object({
  items: z.array(messageInboxItemSchema),
  lastEvaluatedKey: z.string().optional(),
});
export type MessageInboxDto = z.infer<typeof messageInboxSchema>;

export const updateMessagingSettingsSchema = z.object({
  /** The school's choice to email its staff as well as the in-app message. */
  staffEmailEnabled: z.boolean(),
});
export type UpdateMessagingSettingsDto = z.infer<typeof updateMessagingSettingsSchema>;

export const messagingSettingsSchema = z.object({
  schoolId: z.string().uuid(),
  staffEmailEnabled: z.boolean(),
  updatedAt: isoDateSchema.optional(),
  updatedBy: z.string().optional(),
});
export type MessagingSettingsDto = z.infer<typeof messagingSettingsSchema>;
