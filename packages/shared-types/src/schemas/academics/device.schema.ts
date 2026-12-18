/**
 * #1934 follow-up — a school's attendance devices (card readers, biometric
 * terminals, QR stations) and the cards and enrolment numbers they read.
 * Routes `/academics/devices*`, behind `acadDevices`. A device key is shown
 * once, when the device is registered or its key is changed.
 */
import { z } from 'zod';
import { ATTENDANCE_SCAN_MAX } from './section-attendance.schema';

const uuid = z.string().uuid();

export const DEVICE_CREDENTIAL_KINDS = ['rfid_card', 'biometric_id', 'qr'] as const;
export type DeviceCredentialKind = (typeof DEVICE_CREDENTIAL_KINDS)[number];
/** Kinds a school maps by hand; a QR code names its student itself (`edforge:student:<id>`). */
export const DEVICE_MAPPED_KINDS = ['rfid_card', 'biometric_id'] as const;
export type DeviceMappedKind = (typeof DEVICE_MAPPED_KINDS)[number];
export const DEVICE_PERSON_TYPES = ['student', 'staff'] as const;
export type DevicePersonType = (typeof DEVICE_PERSON_TYPES)[number];
export const DEVICE_STATUSES = ['active', 'retired'] as const;

export const deviceSchoolQuerySchema = z.object({ schoolId: uuid });

export const createDeviceSchema = z.object({
  schoolId: uuid,
  label: z.string().trim().min(1).max(60),
  /** Where it stands, e.g. "Main gate" or "Bus 2". */
  location: z.string().trim().min(1).max(80).optional(),
  /** The credential kinds it reads. */
  accepts: z.array(z.enum(DEVICE_CREDENTIAL_KINDS)).min(1).max(DEVICE_CREDENTIAL_KINDS.length),
}).strict();

export const updateDeviceSchema = z.object({
  schoolId: uuid,
  label: z.string().trim().min(1).max(60).optional(),
  location: z.string().trim().min(1).max(80).nullable().optional(),
  accepts: z.array(z.enum(DEVICE_CREDENTIAL_KINDS)).min(1).max(DEVICE_CREDENTIAL_KINDS.length).optional(),
  /** A retired device's events are refused; it can be made active again. */
  status: z.enum(DEVICE_STATUSES).optional(),
  version: z.number().int().min(1),
}).strict();

export const rotateDeviceKeySchema = z.object({ schoolId: uuid, version: z.number().int().min(1) }).strict();

export const deviceCredentialQuerySchema = z.object({
  schoolId: uuid,
  personType: z.enum(DEVICE_PERSON_TYPES),
  personId: uuid,
});

export const setDeviceCredentialSchema = z.object({
  schoolId: uuid,
  kind: z.enum(DEVICE_MAPPED_KINDS),
  /** A card UID or a terminal's enrolment number, never biometric data. */
  value: z.string().trim().min(1).max(80),
  personType: z.enum(DEVICE_PERSON_TYPES),
  personId: uuid,
}).strict();

export const removeDeviceCredentialQuerySchema = z.object({
  schoolId: uuid,
  kind: z.enum(DEVICE_MAPPED_KINDS),
  value: z.string().trim().min(1).max(80),
});

/** The scan path's own batch cap, so a full cold batch stays inside API Gateway's 29 s. */
export const DEVICE_EVENT_MAX = ATTENDANCE_SCAN_MAX;

export const deviceEventSchema = z.object({
  /** The device's own id for the read, unique per device and sent again on every retry. */
  eventId: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/),
  kind: z.enum(DEVICE_CREDENTIAL_KINDS),
  /** The card UID, the enrolment number, or the QR text as read. */
  value: z.string().trim().min(1).max(200),
  occurredAt: z.string().datetime({ offset: true }),
  /** Readers at an exit say `out`; only arrivals are marked today. */
  direction: z.enum(['in', 'out']).optional(),
}).strict();

/** A bridge relays a device's queued reads with that device's key. */
export const deviceEventBatchSchema = z.object({
  schoolId: uuid,
  deviceId: uuid,
  deviceKey: z.string().min(10).max(100),
  events: z.array(deviceEventSchema).min(1).max(DEVICE_EVENT_MAX),
}).strict();

export const punchQuerySchema = z.object({
  schoolId: uuid,
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD'),
  personType: z.enum(DEVICE_PERSON_TYPES),
});

export type DeviceEventBatchDto = z.infer<typeof deviceEventBatchSchema>;
export type CreateDeviceDto = z.infer<typeof createDeviceSchema>;
export type UpdateDeviceDto = z.infer<typeof updateDeviceSchema>;
export type SetDeviceCredentialDto = z.infer<typeof setDeviceCredentialSchema>;

export const deviceResponseSchema = z.object({
  schoolId: z.string(),
  deviceId: z.string(),
  label: z.string(),
  location: z.string().optional(),
  accepts: z.array(z.enum(DEVICE_CREDENTIAL_KINDS)),
  status: z.enum(DEVICE_STATUSES),
  /** The last characters of the key, to tell keys apart; the key itself is never returned again. */
  keyHint: z.string(),
  keyIssuedAt: z.string(),
  lastSeenAt: z.string().optional(),
  createdAt: z.string(),
  createdBy: z.string(),
  updatedAt: z.string(),
  updatedBy: z.string(),
  /** Send it back as `version` on the next update or key change. */
  version: z.number().int(),
});
export type DeviceResponseDto = z.infer<typeof deviceResponseSchema>;

export const deviceListResponseSchema = z.object({ items: z.array(deviceResponseSchema) });

/** Register and change-key responses: the only time the device key is shown. */
export const deviceWithKeyResponseSchema = z.object({
  device: deviceResponseSchema,
  deviceKey: z.string(),
});
export type DeviceWithKeyResponseDto = z.infer<typeof deviceWithKeyResponseSchema>;

export const deviceCredentialResponseSchema = z.object({
  kind: z.enum(DEVICE_MAPPED_KINDS),
  value: z.string(),
  personType: z.enum(DEVICE_PERSON_TYPES),
  personId: z.string(),
  createdAt: z.string(),
  createdBy: z.string(),
});
export type DeviceCredentialResponseDto = z.infer<typeof deviceCredentialResponseSchema>;

export const deviceCredentialListResponseSchema = z.object({ items: z.array(deviceCredentialResponseSchema) });
