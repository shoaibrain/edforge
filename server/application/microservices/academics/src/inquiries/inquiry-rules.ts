/**
 * #1938 (C7) — admissions inquiry rules: keys, stages and the likely-duplicate test.
 */

export const INQUIRY_STAGES = ['inquiry', 'visit', 'test', 'offer', 'admitted', 'lost'] as const;
export type InquiryStage = (typeof INQUIRY_STAGES)[number];
export const OPEN_STAGES: readonly InquiryStage[] = ['inquiry', 'visit', 'test', 'offer'];

export const INQUIRY_SOURCES = ['walk_in', 'phone', 'referral', 'social', 'website', 'event', 'other'] as const;
export const ACTIVITY_KINDS = ['call', 'message', 'visit', 'test', 'meeting', 'note'] as const;

export const InquiryKeys = {
  inquiry: (schoolId: string, inquiryId: string) => `INQUIRY#${schoolId}#${inquiryId}`,
  inquiryPrefix: (schoolId: string) => `INQUIRY#${schoolId}#`,
  activity: (schoolId: string, inquiryId: string, at: string, activityId: string) => `INQUIRY_ACTIVITY#${schoolId}#${inquiryId}#${at}#${activityId}`,
  activityPrefix: (schoolId: string, inquiryId: string) => `INQUIRY_ACTIVITY#${schoolId}#${inquiryId}#`,
};

/**
 * A stage change the office may make by hand. `admitted` is reached only by
 * admitting the lead, and an admitted inquiry never moves again; a lost one
 * can be reopened.
 */
export function stageChangeProblem(from: InquiryStage, to: InquiryStage): string | null {
  if (from === to) return null;
  if (from === 'admitted') return 'An admitted inquiry cannot change stage';
  if (to === 'admitted') return 'Admit the lead to mark it admitted';
  return null;
}

/** Digits with an optional leading +, 6 to 15 digits; spaces, dots, dashes and brackets dropped. */
export function normalisePhone(raw: string): string {
  const trimmed = (raw ?? '').trim();
  const digits = trimmed.replace(/[\s().-]/g, '');
  if (!/^\+?\d{6,15}$/.test(digits)) throw new Error('A phone number is 6 to 15 digits, optionally starting with +');
  return digits;
}

/** The last ten digits: a number written with and without its country code matches. */
export function phoneMatchKey(phone: string): string {
  return phone.replace(/\D/g, '').slice(-10);
}

export interface DuplicateCandidate { inquiryId: string; stage: InquiryStage; childGivenName: string; guardianPhone: string }

/** Open inquiries for the same child: the same guardian phone and the same given name. Siblings share a phone, so the name must match too. */
export function likelyDuplicates(existing: DuplicateCandidate[], givenName: string, phone: string): DuplicateCandidate[] {
  const name = givenName.trim().toLocaleLowerCase();
  const key = phoneMatchKey(phone);
  return existing.filter((e) => OPEN_STAGES.includes(e.stage)
    && phoneMatchKey(e.guardianPhone) === key
    && e.childGivenName.trim().toLocaleLowerCase() === name);
}

export function failedAt(error: unknown, index: number): boolean {
  const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return e?.name === 'TransactionCanceledException' && e.CancellationReasons?.[index]?.Code === 'ConditionalCheckFailed';
}
