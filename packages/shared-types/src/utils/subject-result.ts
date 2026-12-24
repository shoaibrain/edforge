/**
 * The one pass/fail rule for a subject on a result card, read the way the card
 * shows it: a division card (it carries `result`) by the paper's pass marks,
 * per part where the paper is split; a letter card by the letter. The card, the
 * promotion suggestion and any other reader call this.
 */
export function subjectPassed(
  subject: { pass?: boolean; isPassing: boolean },
  scheme: 'division' | 'letter',
): boolean {
  return scheme === 'division' ? subject.pass ?? subject.isPassing : subject.isPassing;
}
