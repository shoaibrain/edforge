/**
 * Whether the name written on a leave pass may collect the student. The name is
 * free text, so a blocked person is matched generously (any one of their names,
 * alone or together, an initial, a one-letter slip) and an allowed one strictly
 * (the full name).
 */

export interface Person { first: string; last: string; relationship?: string }
export type CollectorCheck = 'listed' | 'not_listed' | 'blocked';

const FILLER = new Set(['mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'sir', 'uncle', 'aunt', 'auntie', 'her', 'his', 'their', 'the', 'and', 'or', 'by', 'with', 'at', 'gate', 'family', 'friend', 'cousin', 'brother', 'sister', 'grandfather', 'grandmother', 'grandpa', 'grandma', 'guardian', 'parent']);
/** Words written around a name. Only dropped from the pass, never from a record's name. */
const NOISE = new Set(['driver', 'taxi', 'car', 'bus', 'collect', 'collects', 'collecting', 'collected', 'pick', 'picks', 'pickup', 'up', 'from', 'to', 'him', 'them', 'am', 'pm']);
const RELATIONS: Record<string, string> = { father: 'father', dad: 'father', daddy: 'father', papa: 'father', mother: 'mother', mum: 'mother', mom: 'mother', mummy: 'mother', mommy: 'mother' };

/** Latin accents are dropped; the vowel signs of other scripts are part of the name and stay. */
const words = (text: string): string[] => text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/['’]/g, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').split(' ').filter(Boolean);

/** A record's name without any title typed into it. */
const nameWords = (name: string): string[] => {
  const all = words(name);
  const bare = all.filter((w) => !FILLER.has(w));
  return bare.length ? bare : all;
};

const SEPARATORS = /[,;/&+]|\b(?:and|or)\b/i;

/** Equal, or one letter added, dropped, changed or swapped with its neighbour. */
function near(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 3 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const rest = (s: string, from: number) => s.slice(from);
  return rest(a, i + 1) === rest(b, i + 1)
    || rest(a, i + 1) === rest(b, i)
    || rest(a, i) === rest(b, i + 1)
    || (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(a, i + 2) === rest(b, i + 2));
}

const firstNear = (a: string, b: string): boolean => near(a, b) || (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a)));

/** `text` without one exact occurrence of each word, or null when a word is missing. */
function without(text: string[], wanted: string[]): string[] | null {
  const rest = [...text];
  for (const w of wanted) {
    const at = rest.indexOf(w);
    if (at < 0) return null;
    rest.splice(at, 1);
  }
  return rest;
}

export function checkCollector(written: string, allowed: Person[], blocked: Person[]): CollectorCheck {
  const text = words(written);
  const full = (p: Person) => [...nameWords(p.first), ...nameWords(p.last)];
  if (blocked.some((p) => full(p).length > 0 && without(text, full(p)))) return 'blocked';

  const plain = (list: string[]) => list.filter((w) => !FILLER.has(w) && !RELATIONS[w] && !NOISE.has(w) && !/^\d+(am|pm)?$/.test(w));
  const known = allowed.filter((p) => full(p).length > 1);
  // The whole text is one allowed person, in any order ("Miller, Sarah").
  const whole = known.find((p) => without(plain(text), full(p))?.length === 0);
  const listed: Person[] = whole ? [whole] : [];
  // Otherwise each part between commas, "and" or "or" is read as one person.
  const parts = written.split(SEPARATORS).map((part) => {
    let rest = words(part);
    for (const p of known) {
      const left = without(rest, full(p));
      if (left) { rest = left; listed.push(p); }
    }
    return rest;
  });
  const unexplained = whole ? text.filter((w) => !full(whole).includes(w)) : parts.flat();

  for (const p of blocked) {
    const given = nameWords(p.first);
    const surnames = nameWords(p.last);
    if (!whole) {
      for (const part of parts.map(plain)) {
        const isFirst = (w: string) => given.some((f) => near(w, f));
        const isGiven = (w: string) => given.some((f) => firstNear(w, f));
        const isSurname = (w: string) => surnames.some((l) => near(w, l));
        const initial = (w: string) => w.length === 1 && [...given, ...surnames].some((n) => n.startsWith(w));
        const theirs = part.some((w) => isGiven(w) || isSurname(w));
        // A first name blocks whatever stands beside it; a longer name that only starts like it ("Samantha") does not.
        if (part.some(isFirst) || (part.some(isGiven) && part.some(isSurname)) || (theirs && part.every((w) => isGiven(w) || isSurname(w) || initial(w)))) return 'blocked';
      }
    }
    if (p.relationship && unexplained.some((w) => RELATIONS[w] === p.relationship) && !listed.some((a) => a.relationship === p.relationship)) return 'blocked';
  }
  // A second, unknown name on the pass is not on the list.
  return listed.length && !plain(unexplained).length ? 'listed' : 'not_listed';
}
