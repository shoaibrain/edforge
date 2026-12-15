import { documentFileNameSchema } from './document-catalog.schema';

describe('document file names', () => {
  const ok = (n: string) => documentFileNameSchema.safeParse(n).success;

  it('accepts ordinary names, including Nepali and spaces', () => {
    expect(ok('birth certificate (scan 2).pdf')).toBe(true);
    expect(ok('जन्म दर्ता.pdf')).toBe(true);
  });

  it('refuses path separators, control characters, bidi overrides, dot-only and over-long names', () => {
    for (const bad of ['../../etc/passwd.pdf', 'a/b.pdf', 'a\\b.pdf', 'tab\there.pdf', 'line\nbreak.pdf', 'nul\u0000.pdf', '‮gnp.pdf', '..', '.', 'x'.repeat(256)]) {
      expect(ok(bad)).toBe(false);
    }
  });
});
