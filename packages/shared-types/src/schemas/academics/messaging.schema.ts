/**
 * ACAD-S9 (#1251) — messaging. A send names its recipients through current
 * associations (StaffSectionAssociation for a classroom's teachers,
 * StudentParentAssociation for an absent student's guardian) and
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

export const MESSAGE_OUTCOME_REASONS = [
  'email_not_enabled', 'channel_unavailable',
  'not_absent', 'no_primary_guardian', 'contact_restricted', 'no_phone', 'no_consent', 'consent_withdrawn', 'consent_phone_changed',
  /** #2373: the student's register for the day is not final yet, so a late arrival is never reported absent. */
  'register_not_final',
] as const;
export const messageOutcomeReasonSchema = z.enum(MESSAGE_OUTCOME_REASONS);
export type MessageOutcomeReason = z.infer<typeof messageOutcomeReasonSchema>;

export const messagingSchoolQuerySchema = z.object({ schoolId: z.string().uuid() });
export type MessagingSchoolQueryDto = z.infer<typeof messagingSchoolQuerySchema>;

/** #1601 — what a reminder is about; the system knows the reason, so the message is a nudge, not free mail. */
export const STAFF_REMINDER_REASONS = ['attendance_not_marked'] as const;
export const staffReminderSchema = z.object({
  reason: z.enum(STAFF_REMINDER_REASONS),
  /** The class day the reminder is about. */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD'),
});
export type StaffReminderDto = z.infer<typeof staffReminderSchema>;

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
  /** Makes the message a reminder: school-lead senders only, once per classroom, reason and day. */
  reminder: staffReminderSchema.optional(),
}).refine((v) => !v.reminder || v.sectionIds.length <= 25, { message: 'A reminder names at most 25 classrooms', path: ['sectionIds'] });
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
  /** `reminder` reads only the reminders sent to the caller. */
  kind: z.enum(['all', 'reminder']).optional(),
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
  reminder: staffReminderSchema.optional(),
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
  /** The school's choice to let students write to the school office. Left out: unchanged. A school that never chose allows it. */
  studentOfficeMessagesEnabled: z.boolean().optional(),
});
export type UpdateMessagingSettingsDto = z.infer<typeof updateMessagingSettingsSchema>;

export const messagingSettingsSchema = z.object({
  schoolId: z.string().uuid(),
  staffEmailEnabled: z.boolean(),
  /** Present only while students writing to the office is turned on for the tenant. */
  studentOfficeMessagesEnabled: z.boolean().optional(),
  updatedAt: isoDateSchema.optional(),
  updatedBy: z.string().optional(),
});
export type MessagingSettingsDto = z.infer<typeof messagingSettingsSchema>;

const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

/** The placeholders an absence template may use; the text is rendered per student at delivery. */
export const ABSENCE_TEMPLATE_PLACEHOLDERS = ['studentFirstName', 'date'] as const;

export const updateAbsenceTemplateSchema = z.object({
  /** BCP 47, e.g. ne-NP: the school's language for the text. */
  language: z.string().trim().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, 'A BCP 47 language tag'),
  body: z.string().trim().min(1).max(480),
}).refine(
  (v) => [...v.body.matchAll(/\{([^}]*)\}/g)].every((m) => (ABSENCE_TEMPLATE_PLACEHOLDERS as readonly string[]).includes(m[1])),
  { message: `Placeholders are ${ABSENCE_TEMPLATE_PLACEHOLDERS.map((p) => `{${p}}`).join(' and ')}`, path: ['body'] },
);
export type UpdateAbsenceTemplateDto = z.infer<typeof updateAbsenceTemplateSchema>;

/** Saving the template is its approval: only leaders can save it, and the approver is whoever saved this version. */
export const absenceTemplateSchema = z.object({
  schoolId: z.string().uuid(),
  language: z.string(),
  body: z.string(),
  templateVersion: z.number().int(),
  approvedBy: z.string(),
  approvedAt: isoDateSchema,
});
export type AbsenceTemplateDto = z.infer<typeof absenceTemplateSchema>;

export const CONSENT_EVIDENCE_METHODS = ['signed_form', 'in_person', 'phone_call', 'portal'] as const;

export const recordMessageConsentSchema = z.object({
  schoolId: z.string().uuid(),
  studentId: z.string().uuid(),
  guardianId: z.string().min(1),
  channel: z.enum(['sms', 'whatsapp']),
  status: z.enum(['granted', 'withdrawn']),
  evidence: z.object({
    method: z.enum(CONSENT_EVIDENCE_METHODS),
    /** Where the evidence is kept, e.g. a form number. */
    reference: z.string().trim().min(1).max(120).optional(),
  }),
});
export type RecordMessageConsentDto = z.infer<typeof recordMessageConsentSchema>;

export const messageConsentQuerySchema = z.object({ schoolId: z.string().uuid(), studentId: z.string().uuid() });
export type MessageConsentQueryDto = z.infer<typeof messageConsentQuerySchema>;

export const messageConsentSchema = z.object({
  studentId: z.string(),
  guardianId: z.string(),
  channel: z.enum(['sms', 'whatsapp']),
  status: z.enum(['granted', 'withdrawn']),
  /** Whether the guardian's number today is the one the consent was given for. */
  coversCurrentPhone: z.boolean(),
  evidence: recordMessageConsentSchema.shape.evidence,
  recordedAt: isoDateSchema,
  recordedBy: z.string(),
});
export type MessageConsentDto = z.infer<typeof messageConsentSchema>;

export const messageConsentListSchema = z.object({ items: z.array(messageConsentSchema) });
export type MessageConsentListDto = z.infer<typeof messageConsentListSchema>;

export const sendAbsenceTextSchema = z.object({
  schoolId: z.string().uuid(),
  date: dateOnly,
  studentIds: z.array(z.string().uuid()).min(1).max(200),
  requestId: z.string().uuid().optional(),
  dryRun: z.boolean().optional(),
  /** Also put each absent student's family on the school's WhatsApp tap queue (needs `acadWhatsappQueue`). */
  whatsapp: z.boolean().optional(),
});
export type SendAbsenceTextDto = z.infer<typeof sendAbsenceTextSchema>;

export const guardianMessageRecipientSchema = z.object({
  studentId: z.string(),
  /** The primary guardian, when the student has one. */
  guardianId: z.string().optional(),
  channel: z.literal('sms'),
  status: messageRecipientStatusSchema,
  reason: messageOutcomeReasonSchema.optional(),
});
export type GuardianMessageRecipientDto = z.infer<typeof guardianMessageRecipientSchema>;

export const absenceTextSendSchema = z.object({
  sendId: z.string(),
  schoolId: z.string().uuid(),
  date: z.string(),
  template: z.object({ language: z.string(), templateVersion: z.number().int() }),
  recipients: z.array(guardianMessageRecipientSchema),
  counts: messageCountsSchema,
  dryRun: z.boolean(),
  sentAt: isoDateSchema.optional(),
  sentBy: z.string().optional(),
});
export type AbsenceTextSendDto = z.infer<typeof absenceTextSendSchema>;

/** #1798 — the caller's in-app system messages (nudges, alerts, reminders). One-way: nobody replies to them. */
export const SYSTEM_MESSAGE_CATEGORY_VALUES = ['attendance', 'transport', 'reminder', 'notice', 'billing', 'general'] as const;
export const systemMessageCategorySchema = z.enum(SYSTEM_MESSAGE_CATEGORY_VALUES);
export type SystemMessageCategoryDto = z.infer<typeof systemMessageCategorySchema>;

export const systemInboxQuerySchema = z.object({
  schoolId: z.string().uuid(),
  cursor: z.string().optional(),
});
export type SystemInboxQueryDto = z.infer<typeof systemInboxQuerySchema>;

export const systemInboxItemSchema = z.object({
  sendId: z.string().regex(/^[0-9a-f]{32}$/),
  category: systemMessageCategorySchema,
  title: z.string(),
  body: z.string(),
  /** An in-app path such as `/transport/routes/{id}`. */
  link: z.string().optional(),
  /** The student the message is about, when it is about one and the reader is linked to them (acadInboxStudent). */
  studentId: z.string().optional(),
  /** That student's first name, with `studentId`. */
  studentFirstName: z.string().optional(),
  deliveredAt: isoDateSchema,
  readAt: isoDateSchema.optional(),
});
export type SystemInboxItemDto = z.infer<typeof systemInboxItemSchema>;

export const systemInboxSchema = z.object({
  items: z.array(systemInboxItemSchema),
  /** Pass back as `cursor` for the next page; absent on the last page. */
  cursor: z.string().optional(),
});
export type SystemInboxDto = z.infer<typeof systemInboxSchema>;

/** A message is named by its `sendId` and the `deliveredAt` the inbox returned for it. */
export const markSystemMessageReadSchema = z.object({
  schoolId: z.string().uuid(),
  sendId: z.string().regex(/^[0-9a-f]{32}$/),
  deliveredAt: isoDateSchema,
});
export type MarkSystemMessageReadDto = z.infer<typeof markSystemMessageReadSchema>;

/** #1798 — one person's message preferences (per user, not per school). */
const quietTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM, 24 hour');
export const messagePrefsSchema = z.object({
  /** Whether this person's devices get push notifications at all. */
  push: z.boolean(),
  /** No pushes in this window (school time zone); the message still lands in the inbox. Null = always allowed. */
  quietHours: z.object({ start: quietTimeSchema, end: quietTimeSchema }).nullable(),
  /** System message categories this person does not want pushed. */
  mutedCategories: z.array(systemMessageCategorySchema).max(SYSTEM_MESSAGE_CATEGORY_VALUES.length),
});
export type MessagePrefsDto = z.infer<typeof messagePrefsSchema>;

/**
 * Preferences and push devices belong to the person in the role the request acts in at the
 * school (a parent, a student or a staff member), so the school names which role that is.
 */
export const messagePrefsQuerySchema = z.object({ schoolId: z.string().uuid() });
export type MessagePrefsQueryDto = z.infer<typeof messagePrefsQuerySchema>;
export const updateMessagePrefsSchema = messagePrefsSchema.extend({ schoolId: z.string().uuid() });
export type UpdateMessagePrefsDto = z.infer<typeof updateMessagePrefsSchema>;

/** A browser's push subscription (RFC 8030/8291): the endpoint plus the two keys it hands out. */
export const pushSubscribeSchema = z.object({
  schoolId: z.string().uuid(),
  endpoint: z.string().url().max(600).startsWith('https://'),
  keys: z.object({
    p256dh: z.string().regex(/^[A-Za-z0-9_-]{80,100}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{20,30}$/),
  }),
});
export type PushSubscribeDto = z.infer<typeof pushSubscribeSchema>;

export const pushUnsubscribeSchema = z.object({
  schoolId: z.string().uuid(),
  endpoint: z.string().url().max(600),
});
export type PushUnsubscribeDto = z.infer<typeof pushUnsubscribeSchema>;

export const pushKeySchema = z.object({ publicKey: z.string() });
export type PushKeyDto = z.infer<typeof pushKeySchema>;

/**
 * #1798 — conversations: direct and group messages at a school. A person in a
 * conversation is a party: `staff` (a staff id), `guardian` (the guardian's
 * user id), `student` (a student id) or `office` (the school id). The server
 * decides who may message whom from live school records, never from the request.
 */
export const CONVERSATION_PARTY_KINDS = ['staff', 'guardian', 'student', 'office'] as const;
export const conversationPartySchema = z.object({
  kind: z.enum(CONVERSATION_PARTY_KINDS),
  id: z.string().uuid(),
});
export type ConversationPartyDto = z.infer<typeof conversationPartySchema>;

export const CONVERSATION_KINDS = ['direct', 'group'] as const;
export const MAX_GROUP_PARTIES = 50;
export const MAX_CONVERSATION_MESSAGE_LENGTH = 4000;
const conversationTextSchema = z.string().trim().min(1).max(MAX_CONVERSATION_MESSAGE_LENGTH);

export const conversationListQuerySchema = z.object({
  schoolId: z.string().uuid(),
  cursor: z.string().optional(),
});
export type ConversationListQueryDto = z.infer<typeof conversationListQuerySchema>;

/** #2200 — who the caller may start a conversation with (acadConversationRecipients). */
export const CONVERSATION_RECIPIENTS_MAX_LIMIT = 100;
export const conversationRecipientsQuerySchema = z.object({
  schoolId: z.string().uuid(),
  /** Matches the start of any word of the name, case ignored. */
  q: z.string().trim().max(60).optional(),
  cursor: z.string().max(1000).optional(),
  limit: z.coerce.number().int().min(1).max(CONVERSATION_RECIPIENTS_MAX_LIMIT).optional(),
});
export type ConversationRecipientsQueryDto = z.infer<typeof conversationRecipientsQuerySchema>;

export const conversationRecipientSchema = z.object({
  /** Pass as one of `parties` to POST /messages/conversations. */
  party: conversationPartySchema,
  kind: z.enum(CONVERSATION_PARTY_KINDS),
  name: z.string(),
  /** The staff member's role, e.g. `teacher`; absent for families and students. */
  role: z.string().optional(),
  /** The child the conversation would be about: pass `about.studentId` as `studentId` when starting. Absent between staff. */
  about: z.object({ studentId: z.string().uuid(), name: z.string() }).optional(),
  photoUrl: z.string().optional(),
});
export type ConversationRecipientDto = z.infer<typeof conversationRecipientSchema>;

export const conversationRecipientsSchema = z.object({
  items: z.array(conversationRecipientSchema),
  /** Pass back as `cursor` (with the same `q`) for the next page; absent on the last page. */
  cursor: z.string().optional(),
  /** Some people could not be read right now and are missing. */
  partial: z.literal(true).optional(),
});
export type ConversationRecipientsDto = z.infer<typeof conversationRecipientsSchema>;

/** #1798 M6 — files on one message. */
export const MESSAGE_MAX_ATTACHMENTS = 3;

export const startConversationSchema = z.object({
  schoolId: z.string().uuid(),
  kind: z.enum(CONVERSATION_KINDS),
  /** Everyone except the caller. A direct conversation names exactly one. */
  parties: z.array(conversationPartySchema).min(1).max(MAX_GROUP_PARTIES - 1),
  /** A group's name; a direct conversation has none. */
  title: z.string().trim().min(1).max(120).optional(),
  /** Sent with the start, so a conversation is never empty. */
  text: conversationTextSchema,
  /** The child a family conversation is about: required when a guardian or student is on either side. */
  studentId: z.string().uuid().optional(),
  /** Retrying with the same id returns the first result instead of sending again. */
  clientMessageId: z.string().uuid(),
  /** #2372 — files announced with the draft-attachments route and uploaded by the caller. */
  attachmentIds: z.array(z.string().uuid()).max(MESSAGE_MAX_ATTACHMENTS).optional(),
}).superRefine((v, ctx) => {
  if (v.kind === 'group' && v.parties.some((p) => p.kind !== 'staff')) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['parties'], message: 'A group is for school staff' });
  if (v.kind === 'group' && v.studentId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['studentId'], message: 'A group is not about a child' });
  if (v.kind === 'direct' && v.parties.length !== 1) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['parties'], message: 'A direct conversation names exactly one other party' });
  if (v.kind === 'direct' && v.title) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['title'], message: 'A direct conversation has no title' });
  if (v.kind === 'group' && !v.title) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['title'], message: 'A group needs a title' });
  const keys = v.parties.map((p) => `${p.kind}:${p.id}`);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['parties'], message: 'A party is named twice' });
});
export type StartConversationDto = z.infer<typeof startConversationSchema>;

/** #1798 M6 — a file on a conversation message: PDF or image, up to 5 MB, three to a message. */
export const MESSAGE_ATTACHMENT_TYPES = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export const MESSAGE_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
export const messageAttachmentSchema = z.object({
  attachmentId: z.string().uuid(),
  fileName: z.string(),
  fileType: z.enum(MESSAGE_ATTACHMENT_TYPES),
  fileSize: z.number().int(),
  /** #2372 — a 96px copy is made after the safety scan: fetch it with the thumbnail route. */
  thumbnail: z.boolean().optional(),
});
export type MessageAttachmentDto = z.infer<typeof messageAttachmentSchema>;

/** Announce a file before uploading it; then send a message naming its `attachmentId`. */
export const createConversationAttachmentSchema = z.object({
  schoolId: z.string().uuid(),
  fileName: z.string().trim().min(1).max(200).refine((n) => ![...n].some((c) => c === '/' || c === '\\' || c.charCodeAt(0) < 32), 'A file name has no slashes or control characters'),
  fileType: z.enum(MESSAGE_ATTACHMENT_TYPES),
  fileSize: z.number().int().min(1).max(MESSAGE_ATTACHMENT_MAX_BYTES),
});
export type CreateConversationAttachmentDto = z.infer<typeof createConversationAttachmentSchema>;

export const conversationAttachmentUploadSchema = z.object({
  attachmentId: z.string().uuid(),
  uploadUrl: z.string(),
  uploadExpiresIn: z.number().int(),
});
export type ConversationAttachmentUploadDto = z.infer<typeof conversationAttachmentUploadSchema>;

export const conversationAttachmentQuerySchema = z.object({ schoolId: z.string().uuid() });
export type ConversationAttachmentQueryDto = z.infer<typeof conversationAttachmentQuerySchema>;

/** `scan` is where the file stands with the malware scanner; a link is given only when it is clean. */
export const conversationAttachmentDownloadSchema = messageAttachmentSchema.extend({
  scan: z.enum(['pending', 'clean', 'rejected']),
  downloadUrl: z.string().optional(),
});
export type ConversationAttachmentDownloadDto = z.infer<typeof conversationAttachmentDownloadSchema>;

/** #2372 — an image's 96px JPEG, readable once the scan passed and the copy is written. */
export const conversationAttachmentThumbnailSchema = z.object({
  attachmentId: z.string().uuid(),
  scan: z.enum(['pending', 'clean', 'rejected']),
  thumbnailUrl: z.string().optional(),
});
export type ConversationAttachmentThumbnailDto = z.infer<typeof conversationAttachmentThumbnailSchema>;

export const sendConversationMessageSchema = z.object({
  schoolId: z.string().uuid(),
  text: conversationTextSchema,
  clientMessageId: z.string().uuid(),
  /** Files announced with the attachments route and uploaded by the sender. */
  attachmentIds: z.array(z.string().uuid()).max(MESSAGE_MAX_ATTACHMENTS).optional(),
  /** Quote an earlier message by its number. */
  replyToSeq: z.number().int().min(1).optional(),
});
export type SendConversationMessageDto = z.infer<typeof sendConversationMessageSchema>;

export const markConversationReadSchema = z.object({
  schoolId: z.string().uuid(),
  /** The newest message number the reader has seen. */
  seq: z.number().int().min(1),
});
export type MarkConversationReadDto = z.infer<typeof markConversationReadSchema>;

export const conversationMessagesQuerySchema = z.object({
  schoolId: z.string().uuid(),
  /** Messages numbered below this one; omitted, the newest page. */
  before: z.coerce.number().int().min(2).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type ConversationMessagesQueryDto = z.infer<typeof conversationMessagesQuerySchema>;

/** #2424 — mute or unmute one conversation for the caller. Setting the value it already has is a no-op. */
export const muteConversationSchema = z.object({
  schoolId: z.string().uuid(),
  muted: z.boolean(),
});
export type MuteConversationDto = z.infer<typeof muteConversationSchema>;

/** #2424 — leave a staff-only group conversation. */
export const leaveConversationSchema = z.object({
  schoolId: z.string().uuid(),
});
export type LeaveConversationDto = z.infer<typeof leaveConversationSchema>;

export const leaveConversationResultSchema = z.object({
  left: z.literal(true),
  conversationId: z.string().uuid(),
});
export type LeaveConversationResultDto = z.infer<typeof leaveConversationResultSchema>;

export const conversationMemberSchema = z.object({
  party: conversationPartySchema,
  /** A display name captured when the party joined. */
  label: z.string().optional(),
  /** A guardian watching a child's conversation with a teacher: reads, never writes. */
  readOnly: z.boolean().optional(),
});
export type ConversationMemberDto = z.infer<typeof conversationMemberSchema>;

/**
 * #2371 — who in the school office has a family conversation, and whether it
 * is closed. Shown to office staff only, never to families. `version` is
 * passed back on assign and close so two people cannot both take it.
 */
export const CONVERSATION_OFFICE_STATES = ['open', 'closed'] as const;
export const conversationOfficeSchema = z.object({
  state: z.enum(CONVERSATION_OFFICE_STATES),
  assignee: conversationMemberSchema.pick({ party: true, label: true }).optional(),
  assignedBy: conversationPartySchema.optional(),
  assignedAt: isoDateSchema.optional(),
  closedAt: isoDateSchema.optional(),
  closedBy: conversationPartySchema.optional(),
  version: z.number().int(),
});
export type ConversationOfficeDto = z.infer<typeof conversationOfficeSchema>;

export const assignConversationSchema = z.object({
  schoolId: z.string().uuid(),
  /** Omitted: the caller takes it. */
  staffId: z.string().uuid().optional(),
  /** `office.version` as last read. */
  version: z.number().int().min(0),
});
export type AssignConversationDto = z.infer<typeof assignConversationSchema>;

export const closeConversationSchema = z.object({
  schoolId: z.string().uuid(),
  version: z.number().int().min(0),
});
export type CloseConversationDto = z.infer<typeof closeConversationSchema>;

export const conversationSummarySchema = z.object({
  conversationId: z.string().uuid(),
  schoolId: z.string().uuid(),
  kind: z.enum(CONVERSATION_KINDS),
  title: z.string().optional(),
  members: z.array(conversationMemberSchema),
  /** Set on a conversation about a child (student or family with a teacher). */
  studentId: z.string().uuid().optional(),
  /** The caller may read but not write (a guardian watching a child's conversation). */
  readOnly: z.boolean().optional(),
  lastSeq: z.number().int(),
  lastMessageAt: isoDateSchema,
  lastMessagePreview: z.string(),
  /** Who sent the last message: the caller, the school office, or another member (by the name already in `members`). Absent on a system line and on conversations last written before it was recorded. */
  lastSender: z.object({ kind: z.enum(['you', 'office', 'member']), name: z.string().optional() }).optional(),
  /** Messages the caller has not read. */
  unread: z.number().int(),
  createdAt: isoDateSchema,
  /** #2424 — the caller muted this conversation: no push, still counted unread. Absent when not muted. */
  muted: z.boolean().optional(),
  /** A family conversation with the school office, for office staff (#2371). */
  office: conversationOfficeSchema.optional(),
  /** For office staff: the school has stopped contact with this guardian about this child. Show it before they reply. */
  guardianContactRestricted: z.literal(true).optional(),
});
export type ConversationSummaryDto = z.infer<typeof conversationSummarySchema>;

export const conversationListSchema = z.object({
  items: z.array(conversationSummarySchema),
  /** Pass back as `cursor` for the next page; absent on the last page. */
  cursor: z.string().optional(),
});
export type ConversationListDto = z.infer<typeof conversationListSchema>;

export const conversationMessageSchema = z.object({
  seq: z.number().int(),
  sender: conversationPartySchema,
  text: z.string(),
  replyToSeq: z.number().int().optional(),
  /** For a reply sent as the school office: the staff member who wrote it. Shown to staff only, never to families. */
  sentBy: conversationPartySchema.optional(),
  attachments: z.array(messageAttachmentSchema).optional(),
  /** #2424 — a system line rather than something a person wrote: `left` is "<name> left", sent as the one who left. */
  event: z.enum(['left']).optional(),
  sentAt: isoDateSchema,
});
export type ConversationMessageDto = z.infer<typeof conversationMessageSchema>;

export const conversationMessagesSchema = z.object({
  items: z.array(conversationMessageSchema),
  /** The newest message number each member has read: read receipts. */
  reads: z.array(z.object({ party: conversationPartySchema, lastReadSeq: z.number().int() })),
  /** Pass as `before` for older messages; absent at the first message. */
  nextBefore: z.number().int().optional(),
  /** A family conversation with the school office, for office staff (#2371). */
  office: conversationOfficeSchema.optional(),
  /** For office staff: the school has stopped contact with this guardian about this child. Show it before they reply. */
  guardianContactRestricted: z.literal(true).optional(),
});
export type ConversationMessagesDto = z.infer<typeof conversationMessagesSchema>;

export const startConversationResultSchema = z.object({
  conversation: conversationSummarySchema,
  message: conversationMessageSchema,
});
export type StartConversationResultDto = z.infer<typeof startConversationResultSchema>;


/** #1798 — the WhatsApp tap queue: staff open one family's chat with the message ready, the guardian's own phone does the rest. */
export const whatsappQueueQuerySchema = z.object({ schoolId: z.string().uuid(), limit: z.coerce.number().int().min(1).max(25).optional() });
export type WhatsappQueueQueryDto = z.infer<typeof whatsappQueueQuerySchema>;

export const WHATSAPP_BLOCK_REASONS = ['no_phone', 'phone_needs_country_code', 'contact_restricted', 'no_consent', 'consent_withdrawn', 'consent_phone_changed', 'guardian_not_found'] as const;

export const whatsappQueueItemSchema = z.object({
  sendId: z.string(),
  party: z.string(),
  queuedAt: isoDateSchema,
  title: z.string(),
  guardianName: z.string().optional(),
  studentName: z.string().optional(),
  /** The wa.me address with the message filled in. Absent when the family cannot be messaged: see `blockedReason`. */
  link: z.string().optional(),
  blockedReason: z.enum(WHATSAPP_BLOCK_REASONS).optional(),
});
export type WhatsappQueueItemDto = z.infer<typeof whatsappQueueItemSchema>;

export const whatsappQueueSchema = z.object({
  items: z.array(whatsappQueueItemSchema),
  pending: z.number().int().optional(),
  /** #2373: the caller may read the queue but not open or mark a family; items carry no `link`. */
  readOnly: z.boolean().optional(),
});
export type WhatsappQueueDto = z.infer<typeof whatsappQueueSchema>;

export const markWhatsappSchema = z.object({
  schoolId: z.string().uuid(),
  sendId: z.string().regex(/^[0-9a-f]{32}$/),
  party: z.string().regex(/^(guardian|family):[0-9a-f-]{36}$/i),
  /** The `queuedAt` the queue item came with. */
  queuedAt: isoDateSchema,
  /** `opened`: staff opened the chat. `skipped`: staff chose not to message this family. Never "delivered". */
  status: z.enum(['opened', 'skipped']),
});
export type MarkWhatsappDto = z.infer<typeof markWhatsappSchema>;

/**
 * #2498 — the school's choice to tell families of an absence automatically
 * once the register is saved: an in-app message and a push (never a text), at
 * `sendAt` on the school day, re-read at that time so a mark corrected before
 * then sends nothing. One notice per student per day, and one correction when
 * the student then arrives.
 */
export const ABSENCE_AUTO_NOTICE_DEFAULT_SEND_AT = '11:00';
const wallClockSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM, 24-hour');

export const updateAbsenceAutoNoticeSchema = z.object({
  enabled: z.boolean(),
  /** The school's local time on the day, HH:MM (24-hour). */
  sendAt: wallClockSchema,
});
export type UpdateAbsenceAutoNoticeDto = z.infer<typeof updateAbsenceAutoNoticeSchema>;

export const absenceAutoNoticeSchema = z.object({
  schoolId: z.string().uuid(),
  /** The feature is switched on for the tenant; false means the school cannot turn it on yet. */
  available: z.boolean(),
  /** Families are told: the feature is available and the school turned it on. */
  enabled: z.boolean(),
  sendAt: wallClockSchema,
  updatedAt: isoDateSchema.optional(),
  updatedBy: z.string().optional(),
});
export type AbsenceAutoNoticeDto = z.infer<typeof absenceAutoNoticeSchema>;
