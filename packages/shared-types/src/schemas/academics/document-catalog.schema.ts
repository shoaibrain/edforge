/**
 * Document storage (#1840, story D0): which papers a school keeps in
 * EdForge, who may upload and read each, and what a guardian or the
 * student sees. One table, so access is reviewed in one place; services
 * ask these functions and never branch on a role name themselves.
 *
 * Uploads are staff-only (owner, 2026-12-15): no type lists Parent or
 * Student as an uploader. Retention is the school's setting; the
 * default here is to keep.
 */
import { z } from 'zod';

export const DOCUMENT_OWNER_TYPES = ['student', 'staff', 'school', 'vehicle'] as const;
export const documentOwnerTypeSchema = z.enum(DOCUMENT_OWNER_TYPES);
export type DocumentOwnerType = z.infer<typeof documentOwnerTypeSchema>;

export const DOCUMENT_ACTOR_ROLES = [
  'TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Counselor', 'Nurse', 'Staff', 'Student', 'Parent',
] as const;
export type DocumentActorRole = (typeof DOCUMENT_ACTOR_ROLES)[number];

/** How the caller relates to the record the document belongs to. */
export type DocumentRelation = 'none' | 'class_teacher' | 'own_child' | 'self';

export const DOCUMENT_CONTENT_TYPES = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_MAX_PAGES = 20;

export interface DocumentTypeRule {
  ownerType: DocumentOwnerType;
  /** Roles that may add, replace or remove a document of this type. */
  upload: readonly DocumentActorRole[];
  /** Roles that may read any document of this type on a record in their scope. */
  read: readonly DocumentActorRole[];
  /** Read allowed by relation to the record: class teacher, own child, the person themselves. */
  readByRelation: readonly DocumentRelation[];
  /** Only the listed roles and relations; nothing is inherited from record access. */
  sensitive: boolean;
  /** An expiry date may be recorded and reminded. */
  expires: boolean;
  /** An image only (a photo). */
  imageOnly: boolean;
  /** The document can carry a number (birth certificate number, TC number, licence number). */
  hasNumber: boolean;
  /** Written by the system (an issued report card or certificate); no upload. */
  systemIssued: boolean;
}

const ADMIN: readonly DocumentActorRole[] = ['TenantAdmin', 'Principal', 'VicePrincipal'];
/** HR and contract papers: the vice principal does not hold these by default. */
const OWNERS: readonly DocumentActorRole[] = ['TenantAdmin', 'Principal'];

const rule = (r: Partial<DocumentTypeRule> & Pick<DocumentTypeRule, 'ownerType' | 'upload' | 'read'>): DocumentTypeRule => ({
  readByRelation: [],
  sensitive: false,
  expires: false,
  imageOnly: false,
  hasNumber: false,
  systemIssued: false,
  ...r,
});

export const DOCUMENT_TYPE_CATALOG = {
  photo: rule({ ownerType: 'student', upload: ADMIN, read: ADMIN, readByRelation: ['class_teacher', 'own_child', 'self'], imageOnly: true }),
  birth_certificate: rule({ ownerType: 'student', upload: ADMIN, read: ADMIN, readByRelation: ['own_child'], hasNumber: true }),
  transfer_certificate: rule({ ownerType: 'student', upload: ADMIN, read: ADMIN, readByRelation: ['own_child'], hasNumber: true }),
  guardian_id: rule({ ownerType: 'student', upload: ADMIN, read: ADMIN, readByRelation: [], sensitive: true, hasNumber: true }),
  admission_form: rule({ ownerType: 'student', upload: ADMIN, read: ADMIN, readByRelation: ['own_child'] }),
  medical: rule({ ownerType: 'student', upload: ['Nurse'], read: ['Nurse', 'Principal'], readByRelation: ['own_child'], sensitive: true }),
  counselor_note: rule({ ownerType: 'student', upload: ['Counselor'], read: ['Counselor', 'Principal'], readByRelation: [], sensitive: true }),
  issued_document: rule({ ownerType: 'student', upload: [], read: ADMIN, readByRelation: ['own_child', 'self'], hasNumber: true, systemIssued: true }),
  student_other: rule({ ownerType: 'student', upload: ADMIN, read: ADMIN }),
  staff_photo: rule({ ownerType: 'staff', upload: ADMIN, read: [...ADMIN, 'Teacher', 'Staff'], readByRelation: ['self'], imageOnly: true }),
  appointment_letter: rule({ ownerType: 'staff', upload: OWNERS, read: OWNERS, readByRelation: ['self'], sensitive: true }),
  staff_id_copy: rule({ ownerType: 'staff', upload: ADMIN, read: ADMIN, readByRelation: ['self'], sensitive: true, hasNumber: true, expires: true }),
  qualification: rule({ ownerType: 'staff', upload: ADMIN, read: ADMIN, readByRelation: ['self'], sensitive: true }),
  licence: rule({ ownerType: 'staff', upload: ADMIN, read: ADMIN, readByRelation: ['self'], sensitive: true, hasNumber: true, expires: true }),
  staff_other: rule({ ownerType: 'staff', upload: OWNERS, read: OWNERS, readByRelation: ['self'], sensitive: true }),
  operating_licence: rule({ ownerType: 'school', upload: ADMIN, read: ADMIN, hasNumber: true, expires: true }),
  affiliation: rule({ ownerType: 'school', upload: ADMIN, read: ADMIN, hasNumber: true, expires: true }),
  fire_safety: rule({ ownerType: 'school', upload: ADMIN, read: ADMIN, hasNumber: true, expires: true }),
  building_permit: rule({ ownerType: 'school', upload: ADMIN, read: ADMIN, hasNumber: true, expires: true }),
  school_registration: rule({ ownerType: 'school', upload: ADMIN, read: ADMIN, hasNumber: true, expires: true }),
  tax_registration: rule({ ownerType: 'school', upload: ADMIN, read: [...ADMIN, 'Accountant'], hasNumber: true }),
  agreement: rule({ ownerType: 'school', upload: OWNERS, read: OWNERS, expires: true, sensitive: true }),
  school_other: rule({ ownerType: 'school', upload: ADMIN, read: ADMIN }),
  vehicle_inspection: rule({ ownerType: 'vehicle', upload: ADMIN, read: ADMIN, hasNumber: true, expires: true }),
  vehicle_insurance: rule({ ownerType: 'vehicle', upload: ADMIN, read: ADMIN, hasNumber: true, expires: true }),
  vehicle_permit: rule({ ownerType: 'vehicle', upload: ADMIN, read: ADMIN, hasNumber: true, expires: true }),
  vehicle_registration: rule({ ownerType: 'vehicle', upload: ADMIN, read: ADMIN, hasNumber: true, expires: true }),
  vehicle_other: rule({ ownerType: 'vehicle', upload: ADMIN, read: ADMIN }),
} as const satisfies Record<string, DocumentTypeRule>;

export type DocumentTypeId = keyof typeof DOCUMENT_TYPE_CATALOG;
export const DOCUMENT_TYPE_IDS = Object.keys(DOCUMENT_TYPE_CATALOG) as [DocumentTypeId, ...DocumentTypeId[]];
export const documentTypeIdSchema = z.enum(DOCUMENT_TYPE_IDS);

export const documentTypesFor = (ownerType: DocumentOwnerType): DocumentTypeId[] =>
  DOCUMENT_TYPE_IDS.filter((id) => DOCUMENT_TYPE_CATALOG[id].ownerType === ownerType);

export const STAFF_DOCUMENT_TYPES = [
  'staff_photo', 'appointment_letter', 'staff_id_copy', 'qualification', 'licence', 'staff_other',
] as const satisfies readonly DocumentTypeId[];
/** The school's own papers, in the order the paper settings list them. */
export const SCHOOL_DOCUMENT_TYPES = [
  'school_registration', 'operating_licence', 'affiliation', 'tax_registration', 'fire_safety', 'building_permit', 'agreement', 'school_other',
] as const satisfies readonly DocumentTypeId[];
export const VEHICLE_DOCUMENT_TYPES = [
  'vehicle_registration', 'vehicle_inspection', 'vehicle_insurance', 'vehicle_permit', 'vehicle_other',
] as const satisfies readonly DocumentTypeId[];

/** Default English names of the school and vehicle paper kinds. */
export const PAPER_KIND_LABELS: Readonly<Record<(typeof SCHOOL_DOCUMENT_TYPES)[number] | (typeof VEHICLE_DOCUMENT_TYPES)[number], string>> = {
  school_registration: 'School registration',
  operating_licence: 'Operating licence',
  affiliation: 'Affiliation',
  tax_registration: 'Tax registration',
  fire_safety: 'Fire safety certificate',
  building_permit: 'Building permit',
  agreement: 'Agreement',
  school_other: 'Other school paper',
  vehicle_registration: 'Vehicle registration',
  vehicle_inspection: 'Vehicle inspection',
  vehicle_insurance: 'Vehicle insurance',
  vehicle_permit: 'Route permit',
  vehicle_other: 'Other vehicle paper',
};

const roleSet = (roles: readonly DocumentActorRole[]) => (r: DocumentActorRole) => roles.includes(r);

/** True when any of the caller's school roles may add, replace or remove this type. */
export function canUploadDocument(type: DocumentTypeId, roles: readonly DocumentActorRole[]): boolean {
  const r: DocumentTypeRule = DOCUMENT_TYPE_CATALOG[type];
  return !r.systemIssued && roles.some(roleSet(r.upload));
}

/**
 * True when any of the caller's roles may read this type, or their relation
 * to the record does. A relation never opens a type that has none listed,
 * so guardians and students cannot reach a sensitive type through it.
 */
export function canReadDocument(type: DocumentTypeId, roles: readonly DocumentActorRole[], relation: DocumentRelation = 'none'): boolean {
  const r: DocumentTypeRule = DOCUMENT_TYPE_CATALOG[type];
  if (roles.some(roleSet(r.read))) return true;
  return relation !== 'none' && r.readByRelation.includes(relation);
}

/** Types a guardian may see for their own child (the school may narrow this per document). */
export const guardianVisibleTypes = (): DocumentTypeId[] =>
  DOCUMENT_TYPE_IDS.filter((id) => (DOCUMENT_TYPE_CATALOG[id] as DocumentTypeRule).readByRelation.includes('own_child'));

/**
 * A stored document's display name: no path separators, control characters or
 * bidirectional overrides (they spoof an extension or break a header), and not
 * only dots. The storage key never uses the name; this keeps it honest on screen.
 */
export const documentFileNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  // eslint-disable-next-line no-control-regex
  .refine((n) => !/[\u0000-\u001F\u007F/\\‪-‮⁦-⁩]/.test(n) && !/^\.+$/.test(n), { message: 'File name has characters that are not allowed' });
