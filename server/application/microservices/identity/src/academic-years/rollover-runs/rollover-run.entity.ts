/**
 * Year rollover run record (#1944 ROLL-2).
 *
 * One item per run in the identity table: pk = bare tenant id, sort key
 * `ROLLOVER_RUN#{schoolId}#{sourceYearId}#{runId}`. A second item,
 * `ROLLOVER_RUN#{schoolId}#{sourceYearId}#OPEN`, names the live run of that
 * source year so two runs never write the same year at once; it goes away when
 * the run is undone. No new table or index (data-model lane, 2026-12-16).
 */
import type { BaseEntity } from '../../common/entities';

export const ROLLOVER_STEPS = ['year', 'holidays', 'sections', 'fees', 'promotion', 'dues'] as const;
export type RolloverStep = (typeof ROLLOVER_STEPS)[number];

/** Steps the identity service runs itself, in this order. */
export const SERVER_STEPS = ['year', 'holidays'] as const satisfies readonly RolloverStep[];
export type ServerStep = (typeof SERVER_STEPS)[number];

/** Steps another service runs; the Start screen reports their outcome here. */
export const REPORTED_STEPS = ['sections', 'fees', 'promotion', 'dues'] as const satisfies readonly RolloverStep[];
export type ReportedStep = (typeof REPORTED_STEPS)[number];

/** Promotion is write-once at the table layer and dues are money: once either ran, the run cannot be undone. */
export const NOT_UNDOABLE_STEPS: readonly RolloverStep[] = ['promotion', 'dues'];

/** Steps the Start screen undoes through their own service before it asks for the run undo. */
export const CLIENT_UNDONE_STEPS: readonly ReportedStep[] = ['sections', 'fees'];

export const STEP_OWNER: Record<RolloverStep, 'identity' | 'academics' | 'finance'> = {
  year: 'identity',
  holidays: 'identity',
  sections: 'academics',
  fees: 'finance',
  promotion: 'academics',
  dues: 'finance',
};

export type RolloverStepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'undone';
export type RolloverRunStatus = 'running' | 'partial' | 'failed' | 'done' | 'undone';

export interface RolloverStepState {
  status: RolloverStepStatus;
  startedAt?: string;
  finishedAt?: string;
  error?: { code: string; message: string };
  counts?: Record<string, number>;
  /** Ids the step reported as created (reported steps only). */
  created?: string[];
  note?: string;
  updatedBy?: string;
}

export interface RolloverRunOptions {
  name?: string;
  shortName?: string;
  calendarSystem?: 'bikram_sambat' | 'gregorian';
  copyBellSchedules?: boolean;
  /** Seed holidays to add to the new year; absent means the holidays step is skipped. */
  holidays?: { archetype: string; region?: string };
}

/** What existed in the target year before the run wrote anything; the undo never touches these. */
export interface RolloverPreexisting {
  yearExisted: boolean;
  termIds: string[];
  bellScheduleIds: string[];
  blockIds: string[];
}

/** What this run created, so the undo reverses exactly these rows. */
export interface RolloverCreated {
  yearId?: string;
  termIds: string[];
  bellScheduleIds: string[];
  blockIds: string[];
}

export interface RolloverRun extends BaseEntity {
  entityType: 'ROLLOVER_RUN';
  runId: string;
  schoolId: string;
  sourceYearId: string;
  targetYearId?: string;
  targetBsYear?: number;
  status: RolloverRunStatus;
  options: RolloverRunOptions;
  /** The person confirmed that staff stopped entering data for the run (plan doc ROLL-2). */
  entryPausedConfirmed: true;
  /** Reference of the per-tenant snapshot taken before the run (#2003), when there is one. */
  snapshotRef?: string;
  steps: Record<RolloverStep, RolloverStepState>;
  preexisting: RolloverPreexisting;
  created: RolloverCreated;
  undoUntil: string;
  leaseUntil?: string;
  undoneAt?: string;
  undoneBy?: string;
}

export interface RolloverOpenPointer {
  tenantId: string;
  entityKey: string;
  entityType: 'ROLLOVER_RUN_OPEN';
  schoolId: string;
  sourceYearId: string;
  runId: string;
  createdAt: string;
}

export const RolloverRunKeys = {
  runsPrefix: (schoolId: string, sourceYearId: string): string =>
    `ROLLOVER_RUN#${schoolId}#${sourceYearId}#`,
  run: (schoolId: string, sourceYearId: string, runId: string): string =>
    `ROLLOVER_RUN#${schoolId}#${sourceYearId}#${runId}`,
  open: (schoolId: string, sourceYearId: string): string =>
    `ROLLOVER_RUN#${schoolId}#${sourceYearId}#OPEN`,
};

/** Sortable, URL-safe run id: UTC time to the millisecond, then 8 random hex digits. */
export function newRunId(now: Date, random: string): string {
  return `${now.toISOString().replace(/[-:.]/g, '')}-${random.slice(0, 8)}`;
}

/** The run's overall status, derived from its steps. */
export function deriveRunStatus(steps: Record<RolloverStep, RolloverStepState>, undone: boolean): RolloverRunStatus {
  if (undone) return 'undone';
  const all = ROLLOVER_STEPS.map((s) => steps[s].status);
  if (all.includes('running')) return 'running';
  if (SERVER_STEPS.some((s) => steps[s].status === 'failed')) return 'failed';
  if (all.every((s) => s === 'done' || s === 'skipped' || s === 'undone')) return 'done';
  return 'partial';
}

export function initialSteps(withHolidays: boolean): Record<RolloverStep, RolloverStepState> {
  const steps = Object.fromEntries(ROLLOVER_STEPS.map((s) => [s, { status: 'pending' }])) as Record<RolloverStep, RolloverStepState>;
  if (!withHolidays) steps.holidays = { status: 'skipped', note: 'NOT_REQUESTED' };
  return steps;
}
