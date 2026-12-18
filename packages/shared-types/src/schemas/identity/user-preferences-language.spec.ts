import { updatePreferencesSchema } from './user.schema';

describe('preferences language (#1569 BA13)', () => {
  it.each([['en', 'en'], ['ne', 'ne'], ['en-US', 'en'], ['ne-NP', 'ne'], [' NE ', 'ne'], ['en_GB', 'en']])('%p is stored as %p', (input, stored) => {
    expect(updatePreferencesSchema.parse({ language: input }).language).toBe(stored);
  });

  it.each(['fr', 'hi', 'es-ES', '', 'english', 5])('%p is refused', (input) => {
    expect(updatePreferencesSchema.safeParse({ language: input }).success).toBe(false);
  });

  it('an update that leaves language out stores nothing for it', () => {
    expect(updatePreferencesSchema.parse({ theme: 'dark' })).toEqual({ theme: 'dark' });
  });
});
