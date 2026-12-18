import { ConflictException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { academicFlagOn, decodeKey, queryEveryPage } from '@app/common-utils';
import {
  STUDENT_DOCUMENT_FILE_WORDS, STUDENT_DOCUMENT_TYPES, canUploadDocument, studentDocumentCatalogId,
  type DocumentActorRole, type MatchStudentDocumentsDto, type StudentDocumentMatchDto,
  type StudentDocumentMatchListDto, type StudentDocumentType,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';

type MatchedStudent = NonNullable<StudentDocumentMatchDto['student']>;

/**
 * #1846 D5 — proposes a student and a paper type for each dropped file name,
 * from one read of the school's students. It files nothing: the admin checks
 * the proposals and files each one with the usual add and complete calls.
 */
@Injectable()
export class StudentDocumentMatchService {
  private readonly logger = new Logger(StudentDocumentMatchService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
  ) {}

  async match(schoolId: string, body: MatchStudentDocumentsDto, context: RequestContext): Promise<StudentDocumentMatchListDto> {
    if (!(await academicFlagOn('acadStudentDocuments', context.tenantId))) {
      throw new ConflictException({ code: 'STUDENT_DOCUMENTS_DISABLED', message: 'Student documents are not turned on for this tenant', meta: { flag: 'acadStudentDocuments' } });
    }
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'SCHOOL_SCOPE_REQUIRED', message: 'Filing papers in bulk needs access to the whole school' });
    }
    const role = scope.role as DocumentActorRole | undefined;
    const allowed = STUDENT_DOCUMENT_TYPES.filter((t) => role !== undefined && canUploadDocument(studentDocumentCatalogId(t), [role]));
    if (!allowed.length) {
      throw new ForbiddenException({ code: 'DOCUMENT_TYPE_NOT_ALLOWED', message: 'Your role cannot add student documents' });
    }

    const index = await this.studentIndex(schoolId, context);
    const words = typeWords(allowed);
    const items = body.files.map((f) => matchName(f.name, index, words));
    markDuplicates(items);
    const matched = items.filter((i) => i.status === 'matched').length;
    this.logger.log(`document match: schoolId=${schoolId} files=${items.length} matched=${matched}`);
    return { items, matched, needsReview: items.length - matched };
  }

  private async studentIndex(schoolId: string, context: RequestContext): Promise<StudentIndex> {
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const students = await queryEveryPage<Student>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.queryGSI<Student>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'STUDENT#', 'begins_with',
        'entityType = :student', { ':student': 'STUDENT' }, undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const index: StudentIndex = { byNumber: new Map(), byEmis: new Map() };
    for (const s of students) {
      if (s.mergedIntoStudentId) continue;
      const shown: MatchedStudent = { studentId: s.studentId, studentNumber: s.studentNumber ?? '', name: [s.firstName, s.lastName].filter(Boolean).join(' ') };
      if (s.studentNumber) add(index.byNumber, normal(s.studentNumber), shown);
      if (s.emisStudentId) add(index.byEmis, normal(s.emisStudentId), shown);
    }
    return index;
  }
}

export interface StudentIndex {
  byNumber: Map<string, MatchedStudent[]>;
  byEmis: Map<string, MatchedStudent[]>;
}

const ALL_TYPE_WORDS: ReadonlySet<string> = new Set(Object.values(STUDENT_DOCUMENT_FILE_WORDS).flat());
const EVERY_TYPE_WORD = typeWords(STUDENT_DOCUMENT_TYPES);

const normal = (s: string): string => s.trim().toUpperCase();

function add(map: Map<string, MatchedStudent[]>, key: string, s: MatchedStudent): void {
  const list = map.get(key) ?? [];
  list.push(s);
  map.set(key, list);
}

function typeWords(allowed: readonly StudentDocumentType[]): Map<string, StudentDocumentType> {
  const words = new Map<string, StudentDocumentType>();
  for (const t of allowed) for (const w of STUDENT_DOCUMENT_FILE_WORDS[t]) words.set(w, t);
  return words;
}

/**
 * Splits a name into words on spaces, underscores, dots and brackets, never on
 * a hyphen (student numbers carry hyphens). A hyphenated word whose first or
 * last part is a type word (`TC-SEBS-2026-00001`) also yields the rest as a
 * possible number.
 */
export function nameWords(name: string, typeWords: ReadonlySet<string>): string[] {
  const base = name.replace(/\.[A-Za-z0-9]{1,5}$/, '');
  const words = base.toUpperCase().split(/[\s_.,+()[\]{}]+/).filter(Boolean);
  const out = [...words];
  for (const w of words) {
    const parts = w.split('-').filter(Boolean);
    if (parts.length < 2) continue;
    if (typeWords.has(parts[0])) out.push(parts[0], parts.slice(1).join('-'));
    if (typeWords.has(parts[parts.length - 1])) out.push(parts[parts.length - 1], parts.slice(0, -1).join('-'));
  }
  return out;
}

export function matchName(name: string, index: StudentIndex, words: Map<string, StudentDocumentType>): StudentDocumentMatchDto {
  const tokens = nameWords(name, ALL_TYPE_WORDS);
  // A type word the caller may not add still makes the name ambiguous, so a
  // medical scan with "TC" in its name is never filed as a TC.
  const named = new Set(tokens.map((t) => EVERY_TYPE_WORD.get(t)).filter((t): t is StudentDocumentType => t !== undefined));
  const types = [...new Set(tokens.map((t) => words.get(t)).filter((t): t is StudentDocumentType => t !== undefined))];
  const hits = new Map<string, { student: MatchedStudent; by: 'studentNumber' | 'emisStudentId' }>();
  for (const t of tokens) {
    for (const s of index.byNumber.get(t) ?? []) hits.set(s.studentId, hits.get(s.studentId) ?? { student: s, by: 'studentNumber' });
    for (const s of index.byEmis.get(t) ?? []) hits.set(s.studentId, hits.get(s.studentId) ?? { student: s, by: 'emisStudentId' });
  }
  const documentType = named.size === 1 && types.length === 1 ? types[0] : undefined;
  const typed = {
    ...(documentType && { documentType }),
    ...(named.size > 1 && types.length > 0 && { typeCandidates: types }),
  };
  if (hits.size === 0) return { name, status: 'no_student', ...typed };
  if (hits.size > 1) return { name, status: 'ambiguous_student', candidates: [...hits.values()].map((h) => h.student), ...typed };
  const [{ student, by }] = hits.values();
  return { name, status: documentType ? 'matched' : 'no_type', student, matchedBy: by, ...typed };
}

/** Two files for the same student and type both go back for review. */
export function markDuplicates(items: StudentDocumentMatchDto[]): void {
  const seen = new Map<string, StudentDocumentMatchDto[]>();
  for (const i of items) {
    if (i.status !== 'matched' || !i.student || !i.documentType) continue;
    const key = `${i.student.studentId}|${i.documentType}`;
    seen.set(key, [...(seen.get(key) ?? []), i]);
  }
  for (const group of seen.values()) {
    if (group.length > 1) for (const i of group) i.status = 'duplicate_in_batch';
  }
}
