/**
 * #2380 — the pure rules of score sheets: the sheet states and who moves
 * them, the parts of a paper, and which parts a mark change touches.
 *
 * A sheet is one (paper, classroom, part). States never touch a mark: they
 * only decide whether a mark may still be written directly.
 */
import { ConflictException } from '@nestjs/common';
import {
  SCORE_SHEET_UNASSIGNED_SECTION,
  SCORE_SHEET_WHOLE_PART,
  type ScoreSheetAction,
  type ScoreSheetState,
} from '@aibrains/shared-types';
import type { ExamCourse } from '../../common/entities/exam-course.entity';

/** From each state, the action and the state it leads to. */
export const SCORE_SHEET_TRANSITIONS: Readonly<Record<ScoreSheetState, Partial<Record<ScoreSheetAction, ScoreSheetState>>>> = {
  entering: { submit: 'submitted' },
  submitted: { return: 'entering', check: 'checked' },
  checked: { lock: 'locked' },
  locked: {},
};

/**
 * Who may do what, by the role the caller acts in at the school
 * (`DataScope.role`; `TenantAdmin` for the tenant admin). A Teacher acts only
 * on the sheets of classrooms of the paper's course they teach.
 *
 * There is no exam coordinator role yet: checking is gated on the vice
 * principal, with the principal and the admin above it, until identity adds
 * one (asked in the #2380 result).
 */
export type SheetRole = 'Teacher' | 'VicePrincipal' | 'Principal' | 'TenantAdmin';
export type SheetPermission = ScoreSheetAction | 'edit' | 'request_change' | 'decide_change';

export const SCORE_SHEET_ROLES: Readonly<Record<SheetPermission, readonly SheetRole[]>> = {
  edit: ['Teacher', 'VicePrincipal', 'Principal', 'TenantAdmin'],
  submit: ['Teacher', 'VicePrincipal', 'Principal', 'TenantAdmin'],
  return: ['VicePrincipal', 'Principal', 'TenantAdmin'],
  check: ['VicePrincipal', 'Principal', 'TenantAdmin'],
  lock: ['Principal', 'TenantAdmin'],
  request_change: ['Teacher', 'VicePrincipal', 'Principal', 'TenantAdmin'],
  decide_change: ['VicePrincipal', 'Principal', 'TenantAdmin'],
};

/** Whether `role` may do `permission`; a Teacher only on a sheet they teach. */
export function roleMay(permission: SheetPermission, role: string | undefined, teachesSheet: boolean): boolean {
  if (!role || !(SCORE_SHEET_ROLES[permission] as readonly string[]).includes(role)) return false;
  return role !== 'Teacher' || teachesSheet;
}

/**
 * Four eyes: whoever submitted a sheet does not check it, and does not
 * return it either (returning is part of checking). Compared against the
 * latest submitter, so a sheet re-submitted after a return is held to
 * whoever submitted it this time.
 */
export const SCORE_SHEET_CHECKING_ACTIONS: readonly ScoreSheetAction[] = ['check', 'return'];

export function isSelfCheck(action: ScoreSheetAction, submittedBy: string | undefined, userId: string): boolean {
  return SCORE_SHEET_CHECKING_ACTIONS.includes(action) && !!submittedBy && submittedBy === userId;
}

/** The parts of a paper: each component code, or `whole` for a paper without components. */
export function partsOf(examCourse: Pick<ExamCourse, 'components'>): string[] {
  const components = examCourse.components ?? [];
  return components.length > 0 ? components.map((c) => c.code) : [SCORE_SHEET_WHOLE_PART];
}

export function partLabel(examCourse: Pick<ExamCourse, 'components'>, part: string): string | undefined {
  return examCourse.components?.find((c) => c.code === part)?.label;
}

export interface Mark {
  rawScore?: number;
  componentScores?: Record<string, number>;
  notTaking?: boolean;
  /** False for a deleted row; a missing row is `undefined` as a whole. */
  isActive?: boolean;
}

/** A score row's mark. */
export function markOf(row: { rawScore?: number; componentScores?: Record<string, number>; notTaking?: boolean; isActive?: boolean }): Mark {
  return { rawScore: row.rawScore, componentScores: row.componentScores, notTaking: row.notTaking === true, isActive: row.isActive !== false };
}

const live = (m: Mark | undefined | null): m is Mark => !!m && m.isActive !== false;

/**
 * The parts a write from `before` to `after` changes (`null` after = the mark
 * is deleted). A new, deleted or restored mark, or a change of not-taking,
 * touches every part; on a split paper otherwise only the components whose
 * mark differs, or every part when the rolled-up total changes without
 * component marks.
 */
export function changedParts(examCourse: Pick<ExamCourse, 'components'>, before: Mark | undefined | null, after: Mark | null): string[] {
  const parts = partsOf(examCourse);
  const wasLive = live(before);
  const isLive = live(after);
  if (wasLive !== isLive) return parts;
  if (!wasLive || !isLive) return [];
  if ((before.notTaking === true) !== (after.notTaking === true)) return parts;
  if (after.notTaking) return [];
  if (parts.length === 1 && parts[0] === SCORE_SHEET_WHOLE_PART) {
    return before.rawScore !== after.rawScore ? parts : [];
  }
  if (!before.componentScores || !after.componentScores) {
    const same = before.rawScore === after.rawScore
      && JSON.stringify(before.componentScores ?? null) === JSON.stringify(after.componentScores ?? null);
    return same ? [] : parts;
  }
  return parts.filter((code) => before.componentScores?.[code] !== after.componentScores?.[code]);
}

/** Whether the mark counts as entered for the part (missing means absent, never zero). */
export function enteredFor(mark: Mark | undefined, part: string): 'entered' | 'notTaking' | 'missing' {
  if (!live(mark)) return 'missing';
  if (mark.notTaking) return 'notTaking';
  if (part === SCORE_SHEET_WHOLE_PART || !mark.componentScores) return 'entered';
  return mark.componentScores[part] !== undefined ? 'entered' : 'missing';
}

export function sheetId(examCourseId: string, sectionId: string, part: string): string {
  return `${examCourseId}#${sectionId}#${part}`;
}

export function isUnassigned(sectionId: string): boolean {
  return sectionId === SCORE_SHEET_UNASSIGNED_SECTION;
}

export interface ScoreConflictRow {
  examScoreId: string;
  version: number;
  updatedBy?: string;
  updatedAt?: string;
  rawScore?: number;
  componentScores?: Record<string, number>;
  notTaking?: boolean;
  isActive?: boolean;
}

/** 409 for a mark changed since it was read: the current version and who changed it. */
export function scoreVersionConflict(current: ScoreConflictRow | undefined, expectedVersion: number | undefined): ConflictException {
  return new ConflictException({
    code: 'SCORE_VERSION_CONFLICT',
    message: current
      ? 'This mark was changed by someone else after you read it; reload the sheet'
      : 'This mark was removed after you read it; reload the sheet',
    meta: {
      expectedVersion: expectedVersion ?? null,
      ...(current
        ? {
          examScoreId: current.examScoreId,
          currentVersion: current.version,
          updatedBy: current.updatedBy ?? null,
          updatedAt: current.updatedAt ?? null,
          rawScore: current.notTaking ? null : current.rawScore ?? null,
          ...(current.componentScores && { componentScores: current.componentScores }),
          notTaking: current.notTaking === true,
          isActive: current.isActive !== false,
        }
        : { currentVersion: null }),
    },
  });
}
