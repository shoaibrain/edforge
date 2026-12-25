/**
 * Whether the name written on a leave pass may collect the student. The name is
 * free text, so a blocked person is matched generously (a first name or a
 * surname alone, an initial, a one-letter slip) and an allowed one strictly
 * (the full name).
 */
import { normaliseName } from '../collectors/collectors.service';

export interface Person { first: string; last: string; relationship?: string }
export type CollectorCheck = 'listed' | 'not_listed' | 'blocked';

const FILLER = new Set(['mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'sir', 'uncle', 'aunt', 'auntie', 'her', 'his', 'their', 'the', 'and', 'or', 'by', 'with', 'at', 'gate', 'family', 'friend', 'cousin', 'brother', 'sister', 'grandfather', 'grandmother', 'grandpa', 'grandma', 'guardian', 'parent']);
const RELATIONS: Record<string, string> = { father: 'father', dad: 'father', daddy: 'father', papa: 'father', mother: 'mother', mum: 'mother', mom: 'mother', mummy: 'mother', mommy: 'mother' };

const words = (text: string): string[] => normaliseName(text.replace(/[,;/&.+()-]/g, ' ')).split(' ').filter(Boolean);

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
  const full = (p: Person) => [...words(p.first), ...words(p.last)];
  if (blocked.some((p) => full(p).length > 0 && without(text, full(p)))) return 'blocked';

  let rest = text;
  let listed = false;
  for (const p of allowed) {
    const name = full(p);
    const left = name.length > 1 ? without(rest, name) : null;
    if (left) { rest = left; listed = true; }
  }
  const others = rest.filter((w) => !FILLER.has(w) && !RELATIONS[w]);

  for (const p of blocked) {
    const first = words(p.first);
    const last = words(p.last);
    const hasFirst = first.length > 0 && first.every((f) => others.some((w) => firstNear(w, f)));
    const hasLast = last.length > 0 && last.every((l) => others.some((w) => near(w, l)));
    const onlyTheirs = others.every((w) => last.some((l) => near(w, l)) || (w.length === 1 && first.some((f) => f.startsWith(w))));
    if (hasFirst || (hasLast && onlyTheirs)) return 'blocked';
    if (!listed && !others.length && p.relationship && text.some((w) => RELATIONS[w] === p.relationship)) return 'blocked';
  }
  return listed ? 'listed' : 'not_listed';
}
