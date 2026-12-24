import { ForbiddenException, Injectable } from '@nestjs/common';
import { DataScopeService } from '../common/services/data-scope.service';
import type { RequestContext } from '../common/entities/base.entity';
import { reviewLocked } from '../common/guards/read-only-access.guard';

/** Roles that may create tags and groups and change who holds a tag. */
export const PEOPLE_TAG_MANAGE_ROLES: ReadonlySet<string> = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Staff']);
/** Roles that may read tags and resolve groups; a Teacher sees only the students in their classrooms. */
export const PEOPLE_TAG_READ_ROLES: ReadonlySet<string> = new Set([...PEOPLE_TAG_MANAGE_ROLES, 'Teacher', 'Accountant', 'Counselor', 'Nurse']);
/** Roles that see tags marked sensitive (welfare and the like), and groups built on them. */
export const PEOPLE_TAG_SENSITIVE_ROLES: ReadonlySet<string> = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Counselor']);

/** What one caller may see of a school's tags and students. */
export interface PeopleViewer {
  role: string;
  seesSensitive: boolean;
  /** Students the caller may see; undefined means every student of the school. */
  studentIds?: ReadonlySet<string>;
}

export function viewerSees(viewer: PeopleViewer, studentId: string): boolean {
  return !viewer.studentIds || viewer.studentIds.has(studentId);
}

/** A guardian's or staff member's tags are for callers who see the whole school; a teacher sees only their students' tags. */
export function viewerSeesPerson(viewer: PeopleViewer, personType: string, personId: string): boolean {
  return personType === 'student' ? viewerSees(viewer, personId) : !viewer.studentIds;
}

/**
 * #1948 — resolves the caller's acting role and student scope once per call,
 * so every tag and group read is filtered the same way: parents and students
 * are refused, a teacher sees only their own students, and sensitive tags are
 * hidden from roles outside PEOPLE_TAG_SENSITIVE_ROLES.
 */
@Injectable()
export class PeopleViewerService {
  constructor(private readonly dataScope: DataScopeService) {}

  /** #2395 — not injected (Nest would try to resolve a function type); tests replace it. */
  isReviewLocked: (jwt: string) => Promise<boolean> = reviewLocked;

  async viewer(schoolId: string, context: RequestContext, need: 'read' | 'manage'): Promise<PeopleViewer> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? (context.role === 'TenantAdmin' ? 'TenantAdmin' : '');
    const allowed = need === 'manage' ? PEOPLE_TAG_MANAGE_ROLES : PEOPLE_TAG_READ_ROLES;
    if (!allowed.has(role)) {
      throw new ForbiddenException({
        code: need === 'manage' ? 'PEOPLE_TAGS_MANAGE_FORBIDDEN' : 'PEOPLE_TAGS_READ_FORBIDDEN',
        message: need === 'manage' ? 'Only school leaders and office staff can change tags and groups' : 'Tags and groups are visible to school staff only',
        meta: { schoolId, role: role || 'none' },
      });
    }
    // #2395: a review account reads as a principal but never sees sensitive (welfare) tags.
    const seesSensitive = PEOPLE_TAG_SENSITIVE_ROLES.has(role) && !(await this.isReviewLocked(context.jwtToken));
    return {
      role,
      seesSensitive,
      studentIds: scope.type === 'school' ? undefined : new Set(scope.studentIds ?? []),
    };
  }
}
