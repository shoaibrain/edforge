import { defaultPassingMarks, type ExamPatternKey } from '@aibrains/shared-types';

export interface ExamSetupPresetComponent {
  code: string;
  label: string;
  fullMarks: number;
}

export interface ExamSetupPreset {
  presetId: string;
  examType: ExamPatternKey;
  name: string;
  maxMarks: number;
  components?: ExamSetupPresetComponent[];
}

export interface ResolvedExamMarks {
  maxMarks: number;
  passingMarks: number;
  components?: Array<ExamSetupPresetComponent & { passMarks: number }>;
}

const THEORY_PRACTICAL: ExamSetupPresetComponent[] = [
  { code: 'TH', label: 'Theory', fullMarks: 75 },
  { code: 'PR', label: 'Practical', fullMarks: 25 },
];

/**
 * #1865 — starting points per archetype. A school edits the marks in the setup
 * before anything is created; these are not board rules. PABSON terms close
 * with a 100-mark paper split 75 theory and 25 practical/internal, and unit
 * tests are short single papers.
 */
const PRESETS: Record<string, ExamSetupPreset[]> = {
  PABSON: [
    { presetId: 'pabson-unit-test', examType: 'unit_test', name: 'Unit test', maxMarks: 25 },
    { presetId: 'pabson-terminal', examType: 'terminal', name: 'Terminal exam', maxMarks: 100, components: THEORY_PRACTICAL },
    { presetId: 'pabson-send-up', examType: 'send_up', name: 'Send-up exam', maxMarks: 100, components: THEORY_PRACTICAL },
    { presetId: 'pabson-pre-board', examType: 'pre_board', name: 'Pre-board exam', maxMarks: 100, components: THEORY_PRACTICAL },
    { presetId: 'pabson-final', examType: 'final', name: 'Final exam', maxMarks: 100, components: THEORY_PRACTICAL },
  ],
  GENERIC: [
    { presetId: 'generic-unit-test', examType: 'unit_test', name: 'Unit test', maxMarks: 20 },
    { presetId: 'generic-terminal', examType: 'terminal', name: 'Term exam', maxMarks: 100 },
    { presetId: 'generic-final', examType: 'final', name: 'Final exam', maxMarks: 100 },
  ],
};

export function presetsFor(archetype: string | undefined): ExamSetupPreset[] {
  return PRESETS[archetype ?? ''] ?? PRESETS.GENERIC;
}

/** Pass marks follow the archetype's pass line, per component and for the paper. */
export function resolveMarks(
  marks: { maxMarks: number; passingMarks?: number; components?: ExamSetupPresetComponent[] },
  passPercent: number | undefined,
): ResolvedExamMarks {
  return {
    maxMarks: marks.maxMarks,
    passingMarks: marks.passingMarks ?? defaultPassingMarks(marks.maxMarks, passPercent),
    ...(marks.components?.length && {
      components: marks.components.map((c) => ({ ...c, passMarks: defaultPassingMarks(c.fullMarks, passPercent) })),
    }),
  };
}
