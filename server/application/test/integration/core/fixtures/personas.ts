/**
 * Platform Core persona fixtures (CORE-0.B03): the Test Matrix §2 identities
 * as real entity rows, plus the JWT claims each one signs in with.
 *
 * `buildPersonaWorld()` is pure — it returns the identity rows (USER,
 * ROLE_ASSIGNMENT, STAFF), the academics STUDENT rows and, per persona, the
 * claims and the school roles the persona is meant to hold.
 * `seedPersonaWorld()` writes the rows to DynamoDB Local tables from
 * `../tables.ts`. Rows come from the services' own entity factories, so they
 * have the stored shape, keys and GSI attributes production writes.
 *
 * Tenants: T1 (schools S1, S2) and T2 (school S3). Ids are fixed synthetic
 * UUIDs and emails are `@example.test`, so specs can assert on them.
 */
import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createUserEntity } from '../../../../microservices/identity/src/common/entities/user.entity';
import {
  createRoleAssignment,
  effectiveSchoolRoles,
  type RoleAssignment,
} from '../../../../microservices/identity/src/common/entities/role-assignment.entity';
import { createStaffEntity } from '../../../../microservices/identity/src/common/entities/staff.entity';
import { createStudentEntity } from '../../../../microservices/academics/src/common/entities/student.entity';
import type { SchoolRole } from '../../../../microservices/identity/src/common/entities/base.entity';

export const T1 = 'c0de0000-0000-4000-8000-0000000000a1';
export const T2 = 'c0de0000-0000-4000-8000-0000000000a2';
export const S1 = 'c0de0000-0000-4000-8000-0000000000b1';
export const S2 = 'c0de0000-0000-4000-8000-0000000000b2';
export const S3 = 'c0de0000-0000-4000-8000-0000000000b3';

export const KIDS = {
  kidA: { id: 'c0de0000-0000-4000-8000-0000000000c1', school: S1 },
  kidB: { id: 'c0de0000-0000-4000-8000-0000000000c2', school: S1 },
  kidC: { id: 'c0de0000-0000-4000-8000-0000000000c3', school: S2 },
} as const;
export type Kid = keyof typeof KIDS;

export type PersonaKey =
  | 'adminT1'
  | 'prinS1'
  | 'prinS1b'
  | 'vpS1'
  | 'teachS1'
  | 'teachS1S2'
  | 'acctS1'
  | 'staffS1'
  | 'counselorS1'
  | 'nurseS1'
  | 'teachParentS1'
  | 'parentP'
  | 'parentQ'
  | 'parentUnlinked'
  | 'studentA'
  | 'noRole'
  | 'inactiveRoleS1'
  | 'expiredRoleS1'
  | 'otherSchoolS2'
  | 'staffTerminated'
  | 'userT2';

interface RoleSpec {
  school: string;
  roles: SchoolRole[];
  isActive?: boolean;
  expiresAt?: string;
}

interface PersonaSpec {
  tenant: string;
  globalRole: 'TenantAdmin' | 'TenantUser';
  roles: RoleSpec[];
  /** Kids this persona is a portal-linked guardian of. */
  guardianOf?: Kid[];
  /** Kids whose guardian copy carries this persona's email but no userId (GP-01). */
  unlinkedGuardianOf?: Kid[];
  /** A STAFF row at this school, with the given employment status. */
  staff?: { school: string; role: string; employmentStatus: 'active' | 'terminated' };
  /** The student this persona's account is for. */
  studentOf?: Kid;
}

const PAST = '2020-01-01T00:00:00.000Z';

const SPECS: Record<PersonaKey, PersonaSpec> = {
  adminT1: { tenant: T1, globalRole: 'TenantAdmin', roles: [] },
  prinS1: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Principal'] }], staff: { school: S1, role: 'principal', employmentStatus: 'active' } },
  prinS1b: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Principal'] }] },
  vpS1: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['VicePrincipal'] }], staff: { school: S1, role: 'vice_principal', employmentStatus: 'active' } },
  teachS1: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Teacher'] }], staff: { school: S1, role: 'teacher', employmentStatus: 'active' } },
  teachS1S2: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Teacher'] }, { school: S2, roles: ['Teacher'] }] },
  acctS1: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Accountant'] }] },
  staffS1: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Staff'] }] },
  counselorS1: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Counselor'] }] },
  nurseS1: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Nurse'] }] },
  teachParentS1: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Teacher', 'Parent'] }], guardianOf: ['kidA'] },
  parentP: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Parent'] }, { school: S2, roles: ['Parent'] }], guardianOf: ['kidA', 'kidB', 'kidC'] },
  parentQ: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Parent'] }], guardianOf: ['kidA'] },
  parentUnlinked: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Parent'] }], unlinkedGuardianOf: ['kidB'] },
  studentA: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Student'] }], studentOf: 'kidA' },
  noRole: { tenant: T1, globalRole: 'TenantUser', roles: [] },
  inactiveRoleS1: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Teacher'], isActive: false }] },
  expiredRoleS1: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S1, roles: ['Teacher'], expiresAt: PAST }] },
  otherSchoolS2: { tenant: T1, globalRole: 'TenantUser', roles: [{ school: S2, roles: ['Teacher'] }] },
  staffTerminated: {
    tenant: T1,
    globalRole: 'TenantUser',
    roles: [{ school: S1, roles: ['Teacher'], isActive: false }],
    staff: { school: S1, role: 'teacher', employmentStatus: 'terminated' },
  },
  userT2: { tenant: T2, globalRole: 'TenantUser', roles: [{ school: S3, roles: ['Teacher'] }] },
};

export const PERSONA_KEYS = Object.keys(SPECS) as PersonaKey[];

export interface JwtClaims {
  sub: string;
  email: string;
  'custom:tenantId': string;
  'custom:tenantTier': 'BASIC';
  'custom:tenantName': string;
  'custom:userRole': 'TenantAdmin' | 'TenantUser';
  'cognito:groups': string[];
  token_use: 'id';
}

export interface Persona {
  key: PersonaKey;
  userId: string;
  tenantId: string;
  email: string;
  globalRole: 'TenantAdmin' | 'TenantUser';
  staffId?: string;
  claims: JwtClaims;
  /** The school roles this persona should resolve to, per school; empty when it should hold none. */
  expectedRoles: Record<string, SchoolRole[]>;
}

export interface PersonaWorld {
  personas: Record<PersonaKey, Persona>;
  identityRows: Array<Record<string, unknown>>;
  academicsRows: Array<Record<string, unknown>>;
}

const pad = (n: number) => String(n).padStart(12, '0');
const AUDIT = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdBy: 'fixture', updatedBy: 'fixture', version: 1 };
const SENIORITY: SchoolRole[] = ['Principal', 'VicePrincipal', 'Accountant', 'Counselor', 'Nurse', 'Teacher', 'Staff', 'Parent', 'Student'];

/** The JWT claims a persona's ID token carries (the fields `@app/auth` jwt.strategy reads). */
export function claimsFor(p: Pick<Persona, 'userId' | 'tenantId' | 'email' | 'globalRole'>): JwtClaims {
  return {
    sub: p.userId,
    email: p.email,
    'custom:tenantId': p.tenantId,
    'custom:tenantTier': 'BASIC',
    'custom:tenantName': p.tenantId === T1 ? 'Fixture Tenant One' : 'Fixture Tenant Two',
    'custom:userRole': p.globalRole,
    'cognito:groups': [p.tenantId],
    token_use: 'id',
  };
}

/** Active, unexpired roles per school, as the role rows grant them. Mirrors RolesService.getUserRoles. */
export function resolvedSchoolRoles(rows: RoleAssignment[], userId: string, now = new Date()): Record<string, SchoolRole[]> {
  const out: Record<string, SchoolRole[]> = {};
  for (const r of rows) {
    if (r.userId !== userId || r.isActive !== true) continue;
    if (r.expiresAt && new Date(r.expiresAt) <= now) continue;
    out[r.schoolId] = [...effectiveSchoolRoles(r)].sort();
  }
  return out;
}

export function buildPersonaWorld(): PersonaWorld {
  const personas = {} as Record<PersonaKey, Persona>;
  const identityRows: Array<Record<string, unknown>> = [];
  const guardians: Record<Kid, Array<Record<string, unknown>>> = { kidA: [], kidB: [], kidC: [] };

  PERSONA_KEYS.forEach((key, i) => {
    const spec = SPECS[key];
    const userId = `c0de0000-0000-4000-8000-1${pad(i).slice(1)}`;
    const email = `${key.toLowerCase()}@example.test`;
    const persona: Persona = {
      key,
      userId,
      tenantId: spec.tenant,
      email,
      globalRole: spec.globalRole,
      claims: claimsFor({ userId, tenantId: spec.tenant, email, globalRole: spec.globalRole }),
      expectedRoles: {},
    };

    identityRows.push(
      createUserEntity(spec.tenant, userId, {
        email,
        cognitoUsername: email,
        cognitoSub: userId,
        firstName: 'Fixture',
        lastName: key,
        globalRole: spec.globalRole,
        status: 'active',
        ...AUDIT,
      } as never) as never,
    );

    for (const r of spec.roles) {
      const primary = [...r.roles].sort((a, b) => SENIORITY.indexOf(a) - SENIORITY.indexOf(b))[0];
      const row = createRoleAssignment(spec.tenant, userId, r.school, primary, 'fixture', r.expiresAt ? { expiresAt: r.expiresAt } : undefined);
      row.roles = r.roles;
      row.isActive = r.isActive ?? true;
      identityRows.push(row as never);
      if (row.isActive && !r.expiresAt) persona.expectedRoles[r.school] = [...r.roles].sort();
    }

    if (spec.staff) {
      const staffId = `c0de0000-0000-4000-8000-2${pad(i).slice(1)}`;
      persona.staffId = staffId;
      identityRows.push(
        createStaffEntity(spec.tenant, staffId, {
          userId,
          staffUniqueId: `FIX-${i}`,
          firstName: 'Fixture',
          lastSurname: key,
          email,
          primarySchoolId: spec.staff.school,
          schoolAssignments: [{ schoolId: spec.staff.school, role: spec.staff.role, isPrimary: true, beginDate: '2024-01-01' }],
          role: spec.staff.role,
          employmentType: 'full_time',
          employmentStatus: spec.staff.employmentStatus,
          hireDate: '2024-01-01',
          status: spec.staff.employmentStatus === 'active' ? 'active' : 'inactive',
          ...AUDIT,
        } as never) as never,
      );
    }

    for (const kid of spec.guardianOf ?? []) {
      guardians[kid].push({ guardianId: `c0de0000-0000-4000-8000-3${pad(i).slice(1)}`, userId, email, relationship: 'guardian', firstName: 'Fixture', lastName: key, isPrimary: guardians[kid].length === 0, hasPortalAccess: true, canPickup: true });
    }
    for (const kid of spec.unlinkedGuardianOf ?? []) {
      guardians[kid].push({ guardianId: `c0de0000-0000-4000-8000-4${pad(i).slice(1)}`, email, relationship: 'guardian', firstName: 'Fixture', lastName: key, isPrimary: guardians[kid].length === 0, hasPortalAccess: true, canPickup: true });
    }

    personas[key] = persona;
  });

  const studentOf = (kid: Kid) => PERSONA_KEYS.find((k) => SPECS[k].studentOf === kid);
  const academicsRows = (Object.keys(KIDS) as Kid[]).map((kid) => {
    const { id, school } = KIDS[kid];
    const studentPersona = studentOf(kid);
    return createStudentEntity(T1, id, school, {
      schoolId: school,
      primarySchoolId: school,
      firstName: 'Fixture',
      lastName: kid === 'kidB' ? 'Zz-Late' : `Kid-${kid}`,
      studentNumber: `FIX-${kid}`,
      status: 'active',
      currentGradeLevel: '5',
      dateOfBirth: '2015-01-01',
      gender: 'other',
      guardians: guardians[kid],
      ...(studentPersona ? { portalUserId: personas[studentPersona].userId } : {}),
      ...AUDIT,
    } as never) as never;
  });

  return { personas, identityRows, academicsRows };
}

export async function seedPersonaWorld(
  doc: DynamoDBDocumentClient,
  tables: { identity: string; academics: string },
  world: PersonaWorld = buildPersonaWorld(),
): Promise<PersonaWorld> {
  for (const Item of world.identityRows) await doc.send(new PutCommand({ TableName: tables.identity, Item }));
  for (const Item of world.academicsRows) await doc.send(new PutCommand({ TableName: tables.academics, Item }));
  return world;
}
