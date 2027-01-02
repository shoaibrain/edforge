import { staffGenderSchema, staffRoleSchema, type CreateStaffDto, type StaffImportReasonCode, type StaffImportResultDto, type StaffImportRowResultDto } from '@aibrains/shared-types';
import type { Staff } from '../common/entities/staff.entity';

type Reason = StaffImportRowResultDto['reasons'][number];

/** One staff import row as the classifier leaves it, with the staff member to create for a `new` row. */
export interface ClassifiedStaffRow extends StaffImportRowResultDto {
  dto?: CreateStaffDto;
}

const ROLE_ALIASES: Record<string, string> = {
  head_teacher: 'principal',
  headteacher: 'principal',
  headmaster: 'principal',
  headmistress: 'principal',
  vice_principal: 'vice_principal',
  assistant_head_teacher: 'vice_principal',
  admin: 'admin_staff',
  administration: 'admin_staff',
  office: 'admin_staff',
  office_staff: 'admin_staff',
  accountant: 'admin_staff',
  support: 'support_staff',
  it: 'it_staff',
  bus_aide: 'transport_crew',
  transport_crew: 'transport_crew',
};

const GENDER_ALIASES: Record<string, string> = { m: 'male', f: 'female' };

const text = (v: unknown) => String(v ?? '').trim();
const slug = (v: string) => v.toLowerCase().replace(/[\s-]+/g, '_');
const reason = (code: StaffImportReasonCode, message: string, extra: Partial<Reason> = {}): Reason => ({ code, message, ...extra });
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A role as a sheet writes it (`Teacher`, `Head teacher`, `Accountant`), or undefined when none fits. */
export function importStaffRole(value: string): CreateStaffDto['role'] | undefined {
  const s = slug(value);
  const parsed = staffRoleSchema.safeParse(ROLE_ALIASES[s] ?? s);
  return parsed.success ? parsed.data : undefined;
}

export function importStaffGender(value: string): CreateStaffDto['gender'] | undefined {
  const s = slug(value);
  const parsed = staffGenderSchema.safeParse(GENDER_ALIASES[s] ?? s);
  return parsed.success ? parsed.data : undefined;
}

/** Initials and four digits, as the add-staff form suggests, avoiding every id in `taken`. */
export function generatedStaffId(firstName: string, lastName: string, taken: Set<string>, random: () => number = Math.random): string {
  const initials = `${firstName.charAt(0)}${lastName.charAt(0)}`.toUpperCase();
  for (let attempt = 0; ; attempt++) {
    // Four digits first; a wider number once many tries collide.
    const id = attempt < 20 ? `${initials}${Math.floor(1000 + random() * 9000)}` : `${initials}${Math.floor(100000 + random() * 900000)}${attempt}`;
    if (!taken.has(id.toLowerCase())) return id;
  }
}

/**
 * Classify staff import rows against the tenant's staff (archived included):
 * `skip` an empty row or an email already on a staff record; `fix` a row
 * missing a name or a valid email, with an unknown role or gender, a bad hire
 * date, an email repeated from an earlier row, or a staff id already used;
 * otherwise `new`. A row without a staff id gets one from its initials.
 */
export function classifyStaffRows(
  rows: Array<Record<string, unknown>>,
  schoolId: string,
  existing: Array<Pick<Staff, 'staffId' | 'email' | 'staffUniqueId'>>,
  today: string,
  random?: () => number,
): ClassifiedStaffRow[] {
  const byEmail = new Map(existing.filter((s) => s.email).map((s) => [s.email.toLowerCase(), s.staffId]));
  const takenIds = new Set(existing.map((s) => s.staffUniqueId?.toLowerCase()).filter((x): x is string => !!x));
  const fileEmails = new Map<string, number>();
  const fileIds = new Map<string, number>();
  const classified = rows.map((raw, i): ClassifiedStaffRow => {
    const row = i + 1;
    const fix = (code: StaffImportReasonCode, field: string, message: string, extra: Partial<Reason> = {}): ClassifiedStaffRow => ({ row, outcome: 'fix', reasons: [reason(code, message, { field, ...extra })] });
    if (Object.values(raw).every((v) => text(v) === '')) return { row, outcome: 'skip', reasons: [reason('empty_row', 'The row is empty')] };
    const firstName = text(raw.firstName);
    const lastName = text(raw.lastName || raw.lastSurname);
    const email = text(raw.email).toLowerCase();
    if (!firstName) return fix('first_name_required', 'firstName', 'First name is required');
    if (!lastName) return fix('last_name_required', 'lastName', 'Last name is required');
    if (!EMAIL.test(email)) return fix('email_invalid', 'email', 'A valid email is required');
    const here = byEmail.get(email);
    if (here) return { row, outcome: 'skip', staffId: here, reasons: [reason('already_here', 'A staff member with this email is already here', { field: 'email' })] };
    const earlier = fileEmails.get(email);
    if (earlier !== undefined) return fix('repeated_in_file', 'email', `The same email as row ${earlier}`, { otherRow: earlier });
    fileEmails.set(email, row);

    const roleText = text(raw.role);
    const role = roleText ? importStaffRole(roleText) : 'teacher';
    if (!role) return fix('role_unknown', 'role', `Unknown role: "${roleText}". Accepted: ${staffRoleSchema.options.join(', ')}.`);
    const genderText = text(raw.gender);
    const gender = genderText ? importStaffGender(genderText) : undefined;
    if (genderText && !gender) return fix('gender_unknown', 'gender', `Unknown gender: "${genderText}". Accepted: M, F, ${staffGenderSchema.options.join(', ')}.`);
    const hireText = text(raw.hireDate);
    if (hireText && !/^\d{4}-\d{2}-\d{2}$/.test(hireText)) return fix('hire_date_invalid', 'hireDate', 'Hire date must be YYYY-MM-DD');

    const ownId = text(raw.staffUniqueId);
    if (ownId) {
      const key = ownId.toLowerCase();
      const other = fileIds.get(key);
      if (takenIds.has(key) || other !== undefined) {
        return fix('staff_id_taken', 'staffUniqueId', other !== undefined ? `The same staff id as row ${other}` : `Staff id ${ownId} is already used`, other !== undefined ? { otherRow: other } : {});
      }
      fileIds.set(key, row);
    }
    const phone = text(raw.phone);
    const title = text(raw.title);
    return {
      row,
      outcome: 'new',
      reasons: [],
      ...(ownId && { staffUniqueId: ownId }),
      dto: {
        firstName,
        lastSurname: lastName,
        email,
        primarySchoolId: schoolId,
        role,
        employmentType: 'full_time',
        hireDate: hireText || today,
        ...(phone && { phone }),
        ...(title && { title }),
        ...(gender && { gender }),
        // The admin's answer for a row that matched someone here.
        ...(Array.isArray(raw.differentFrom) && { samePerson: { differentFrom: raw.differentFrom.map(String) } }),
      } as CreateStaffDto,
    };
  });
  // Generated ids avoid every id the file names, whatever its row.
  const allIds = new Set([...takenIds, ...fileIds.keys()]);
  for (const r of classified) {
    if (r.outcome !== 'new' || !r.dto) continue;
    if (!r.staffUniqueId) {
      r.staffUniqueId = generatedStaffId(r.dto.firstName, r.dto.lastSurname, allIds, random);
      allIds.add(r.staffUniqueId.toLowerCase());
    }
    r.dto.staffUniqueId = r.staffUniqueId;
  }
  return classified;
}

export function staffImportResult(rows: ClassifiedStaffRow[], dryRun: boolean): StaffImportResultDto {
  const counts = { new: 0, fix: 0, skip: 0 };
  for (const r of rows) counts[r.outcome]++;
  return {
    dryRun,
    imported: dryRun ? 0 : rows.filter((r) => r.outcome === 'new' && r.staffId).length,
    rows: rows.map((r) => ({
      row: r.row,
      outcome: r.outcome,
      reasons: r.reasons,
      ...(r.staffId && { staffId: r.staffId }),
      ...(r.staffUniqueId && { staffUniqueId: r.staffUniqueId }),
    })),
    counts,
  };
}
