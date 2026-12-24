import {
  DOCUMENT_TYPE_CATALOG, DOCUMENT_TYPE_IDS, canReadDocument, canUploadDocument, documentTypesFor, guardianVisibleTypes,
  STUDENT_DOCUMENT_TYPES, PAPER_KIND_LABELS, SCHOOL_DOCUMENT_TYPES, STAFF_DOCUMENT_TYPES, VEHICLE_DOCUMENT_TYPES, type DocumentActorRole, type DocumentTypeId,
} from '../..';

const ROLES: DocumentActorRole[] = ['TenantAdmin', 'Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Counselor', 'Nurse', 'Staff', 'Student', 'Parent'];

describe('document type catalog (#1841)', () => {
  it('keeps every existing student document type id', () => {
    for (const t of STUDENT_DOCUMENT_TYPES) {
      if (t === 'other') expect(DOCUMENT_TYPE_IDS).toContain('student_other');
      else expect(DOCUMENT_TYPE_IDS).toContain(t);
    }
  });

  it('nobody but staff roles can upload; guardians and students never can', () => {
    for (const id of DOCUMENT_TYPE_IDS) {
      expect(canUploadDocument(id, ['Parent'])).toBe(false);
      expect(canUploadDocument(id, ['Student'])).toBe(false);
    }
  });

  it('issued documents are system-written: no role uploads them', () => {
    for (const r of ROLES) expect(canUploadDocument('issued_document', [r])).toBe(false);
  });

  it('medical is nurse and principal only; teachers, accountants and counselors cannot read it', () => {
    expect(canReadDocument('medical', ['Nurse'])).toBe(true);
    expect(canReadDocument('medical', ['Principal'])).toBe(true);
    for (const r of ['Teacher', 'Accountant', 'Counselor', 'Staff', 'VicePrincipal'] as DocumentActorRole[]) {
      expect(canReadDocument('medical', [r])).toBe(false);
    }
    expect(canReadDocument('medical', ['Parent'], 'own_child')).toBe(true);
    expect(canReadDocument('medical', ['Parent'], 'none')).toBe(false);
  });

  it('counselor notes reach no guardian, student or teacher', () => {
    for (const rel of ['none', 'own_child', 'self', 'class_teacher'] as const) {
      expect(canReadDocument('counselor_note', ['Parent'], rel)).toBe(false);
      expect(canReadDocument('counselor_note', ['Teacher'], rel)).toBe(false);
    }
    expect(canReadDocument('counselor_note', ['Counselor'])).toBe(true);
  });

  it('a class teacher sees the photo only, no other student document', () => {
    expect(canReadDocument('photo', ['Teacher'], 'class_teacher')).toBe(true);
    for (const id of documentTypesFor('student').filter((t) => t !== 'photo')) {
      expect(canReadDocument(id, ['Teacher'], 'class_teacher')).toBe(false);
    }
  });

  it('role-wide photo access is for school leadership; teachers rely on the class relation and office staff get none', () => {
    expect(canReadDocument('photo', ['Teacher'])).toBe(false);
    expect(canReadDocument('photo', ['Staff'])).toBe(false);
    expect(canReadDocument('photo', ['VicePrincipal'])).toBe(true);
  });

  it('the vice principal does not read appointment letters, other staff files or agreements; the tenant admin cannot read medical or counselor notes', () => {
    for (const id of ['appointment_letter', 'staff_other', 'agreement'] as const) {
      expect(canReadDocument(id, ['VicePrincipal'])).toBe(false);
      expect(canUploadDocument(id, ['VicePrincipal'])).toBe(false);
      expect(canReadDocument(id, ['Principal'])).toBe(true);
    }
    expect(canReadDocument('medical', ['TenantAdmin'])).toBe(false);
    expect(canReadDocument('counselor_note', ['TenantAdmin'])).toBe(false);
  });

  it('a guardian ID copy is never visible to a guardian', () => {
    expect(canReadDocument('guardian_id', ['Parent'], 'own_child')).toBe(false);
    expect(guardianVisibleTypes()).not.toContain('guardian_id');
    expect(guardianVisibleTypes()).not.toContain('counselor_note');
  });

  it('staff files are readable by the person and school admins; the accountant sees only tax papers', () => {
    expect(canReadDocument('appointment_letter', ['Teacher'], 'self')).toBe(true);
    expect(canReadDocument('appointment_letter', ['Teacher'], 'none')).toBe(false);
    expect(canReadDocument('appointment_letter', ['Accountant'])).toBe(false);
    expect(canReadDocument('tax_registration', ['Accountant'])).toBe(true);
    expect(canReadDocument('agreement', ['Accountant'])).toBe(false);
  });

  it('sensitive types carry no read access beyond the listed roles and relations', () => {
    for (const id of DOCUMENT_TYPE_IDS) {
      const r = DOCUMENT_TYPE_CATALOG[id] as { sensitive: boolean; read: readonly string[] };
      if (r.sensitive) expect(r.read).not.toContain('Staff');
    }
  });

  it('every type names its owner type and photos are images only', () => {
    expect(documentTypesFor('school').length).toBeGreaterThan(0);
    expect(DOCUMENT_TYPE_CATALOG.photo.imageOnly).toBe(true);
    expect(DOCUMENT_TYPE_CATALOG.staff_photo.imageOnly).toBe(true);
    const id: DocumentTypeId = 'licence';
    expect(DOCUMENT_TYPE_CATALOG[id].expires).toBe(true);
  });

  it('the exported kind lists hold exactly each owner\'s kinds, and every school and vehicle kind has a label', () => {
    for (const [owner, list] of [['staff', STAFF_DOCUMENT_TYPES], ['school', SCHOOL_DOCUMENT_TYPES], ['vehicle', VEHICLE_DOCUMENT_TYPES]] as const) {
      expect([...list].sort()).toEqual([...documentTypesFor(owner)].sort());
    }
    expect(Object.keys(PAPER_KIND_LABELS).sort()).toEqual([...SCHOOL_DOCUMENT_TYPES, ...VEHICLE_DOCUMENT_TYPES].sort());
  });

  it('vehicle papers are the school leadership\'s, and expire except the other kind', () => {
    for (const id of VEHICLE_DOCUMENT_TYPES) {
      expect(canUploadDocument(id, ['VicePrincipal'])).toBe(true);
      for (const role of ['Teacher', 'Staff', 'Accountant', 'Parent'] as const) expect(canReadDocument(id, [role])).toBe(false);
      expect(DOCUMENT_TYPE_CATALOG[id].expires).toBe(id !== 'vehicle_other');
    }
  });
});
