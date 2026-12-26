import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import type {
  GlobalSearchGroupDto, GlobalSearchGroupKey, GlobalSearchQueryDto, GlobalSearchResponseDto, GlobalSearchRowDto,
  GuardianDirectoryItemDto, SectionResponseDto, StudentListItemDto,
} from '@aibrains/shared-types';
import { academicFlagOn, asked } from '@app/common-utils';
import type { RequestContext } from '../common/entities/base.entity';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { StudentsService } from '../students/students.service';
import { SectionsService } from '../sections/sections.service';
import { GuardianDirectoryService } from '../students/guardian-directory';

const CHILDREN_NAMED = 3;

function join(...parts: Array<string | undefined>): string | undefined {
  const text = parts.filter((p) => p && p.trim()).join(' · ');
  return text || undefined;
}

/** The second line is the student's class ("8 B"), else the grade; the number stays in `student`. */
export function studentRow(s: StudentListItemDto, schoolId: string): GlobalSearchRowDto {
  const grade = s.currentGradeLevel?.trim();
  const classLabel = grade && s.classSection ? `${grade} ${s.classSection}` : grade;
  return {
    id: s.studentId,
    kind: 'student',
    schoolId,
    title: [s.firstName, s.middleName, s.lastName].filter(Boolean).join(' '),
    subtitle: join(classLabel, s.status && s.status !== 'active' ? s.status : undefined),
    open: { studentId: s.studentId },
    student: {
      ...(grade && { gradeLevel: grade }),
      ...(s.classSection && { classSection: s.classSection }),
      ...(s.studentNumber && { studentNumber: s.studentNumber }),
    },
  };
}

export function contactRow(g: GuardianDirectoryItemDto, schoolId: string): GlobalSearchRowDto {
  const [first] = g.students;
  const named = g.students.slice(0, CHILDREN_NAMED).map((s) => `${s.firstName} ${s.lastName}`);
  const more = g.students.length - named.length;
  return {
    id: g.key,
    kind: 'contact',
    schoolId,
    title: `${g.firstName} ${g.lastName}`.trim(),
    subtitle: `Guardian of ${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}`,
    open: { studentId: first.studentId, guardianId: first.guardianId },
  };
}

export function sectionRow(s: SectionResponseDto): GlobalSearchRowDto {
  return {
    id: s.sectionId,
    kind: 'section',
    schoolId: s.schoolId,
    title: s.sectionName?.trim() || [s.courseName, s.sectionNumber].filter(Boolean).join(' '),
    subtitle: join(s.gradeLevel, s.primaryTeacherName),
    open: { sectionId: s.sectionId },
  };
}

/**
 * #2401 — the academics part of the school search: students, family
 * contacts and classes, at most `limit` of each. Each group is the list read
 * it comes from (`listStudents`, the guardian directory, `listSections`),
 * under that read's permission and data scope; a group the caller cannot
 * open is left out. Rows carry no phone or email.
 */
@Injectable()
export class AcademicsSearchService {
  private readonly logger = new Logger(AcademicsSearchService.name);

  constructor(
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
    private readonly students: StudentsService,
    private readonly sections: SectionsService,
    private readonly directory: GuardianDirectoryService,
  ) {}

  async search(schoolId: string, query: GlobalSearchQueryDto, context: RequestContext): Promise<GlobalSearchResponseDto> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type === 'student') {
      throw new ForbiddenException({ code: 'SEARCH_STAFF_ONLY', message: 'Search is for school staff', meta: { schoolId } });
    }
    const [studentsView, schedulingView] = await Promise.all([
      this.allowed('students', schoolId, context),
      this.allowed('scheduling', schoolId, context),
    ]);
    if (!studentsView && !schedulingView) {
      throw new ForbiddenException({ code: 'SEARCH_NOT_PERMITTED', message: 'Permission denied: students:view or scheduling:view', meta: { schoolId } });
    }
    const { q, limit } = query;
    const reads: Array<[GlobalSearchGroupKey, () => Promise<GlobalSearchGroupDto>]> = [];
    if (studentsView) {
      reads.push(['students', async () => {
        const withClass = await academicFlagOn('acadStudentClassSection', context.tenantId);
        const page = await this.students.listStudents(
          schoolId, { ...context, schoolId }, limit, undefined, { search: q }, withClass ? { include: ['classSection'] } : {},
        );
        return { items: page.items.slice(0, limit).map((s) => studentRow(s, schoolId)), hasMore: page.hasMore };
      }]);
      reads.push(['contacts', async () => {
        const page = await this.directory.list(schoolId, { search: q, limit }, context);
        return { items: page.items.filter((g) => g.students.length > 0).map((g) => contactRow(g, schoolId)), hasMore: page.hasMore };
      }]);
    }
    if (schedulingView) {
      reads.push(['sections', async () => {
        const page = await this.sections.listSections(schoolId, context, limit, undefined, { search: q, status: 'open' });
        return { items: page.items.slice(0, limit).map(sectionRow), hasMore: page.hasMore };
      }]);
    }
    const settled = await Promise.allSettled(reads.map(([, read]) => read()));
    const groups: GlobalSearchResponseDto['groups'] = {};
    settled.forEach((result, i) => {
      const key = reads[i][0];
      if (result.status === 'fulfilled') {
        groups[key] = result.value;
      } else {
        this.logger.warn(`search: the ${key} group failed — ${(result.reason as Error)?.message ?? result.reason}`);
        groups[key] = { items: [], hasMore: false, unavailable: true };
      }
    });
    return { schoolId, q, groups };
  }

  private async allowed(resource: 'students' | 'scheduling', schoolId: string, context: RequestContext): Promise<boolean> {
    if (context.role === 'TenantAdmin') return true;
    const result = asked(await this.identityClient.checkPermission(context.userId, resource, 'view', schoolId, {
      tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role,
    }));
    return result.allowed;
  }
}
