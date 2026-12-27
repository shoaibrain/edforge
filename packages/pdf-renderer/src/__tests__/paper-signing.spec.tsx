/** Every certificate can be signed, and a transcript calls itself one. */

import { signatoriesFor } from '../documents/CertificatePdf';
import { t } from '../core/i18n';

const template = {} as Parameters<typeof signatoriesFor>[1];

it('draws a principal line when the school has no signatory on file', () => {
  expect(signatoriesFor({}, template)).toEqual([{ id: 'principal', role: 'principal' }]);
});

it('words the transcript as a transcript in both languages', () => {
  expect(t('gradeSheet', 'transcriptStatement', 'en')).toContain('This transcript');
  expect(t('gradeSheet', 'transcriptStatement', 'ne')).toContain('ट्रान्स्क्रिप्ट');
});
