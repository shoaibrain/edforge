/**
 * #1979 — a generated student roster for the demo school, in the columns of
 * the student import template (POST /academics/students/import).
 *
 *   npx tsx scripts/tenant/demo-roster.ts [--per-section 12] [--sections A,B] [--grades PG,NUR,LKG,UKG,1,...,10] [--year 2026] > roster.csv
 *
 * Every value is generated: names come from short lists of common Nepali
 * given names and surnames, birth dates follow the grade, and guardian emails
 * use the reserved example.com domain. No guardian phone is written, so no
 * real number is ever contacted. The same arguments always give the same file.
 */

export const COLUMNS = [
  'firstName', 'lastName', 'birthDate', 'gender', 'gradeLevel', 'section',
  'guardianName', 'guardianEmail', 'guardianRelationship',
  'guardian2Name', 'guardian2Email', 'guardian2Relationship',
] as const;

export type RosterRow = Record<(typeof COLUMNS)[number], string>;

const GIRLS = ['Aarati', 'Anjali', 'Bina', 'Deepa', 'Gita', 'Kabita', 'Laxmi', 'Manisha', 'Nisha', 'Pooja', 'Priya', 'Rachana', 'Sabina', 'Sita', 'Srijana', 'Sunita'];
const BOYS = ['Aashish', 'Bibek', 'Bikash', 'Deepak', 'Ganesh', 'Kiran', 'Manoj', 'Nabin', 'Prakash', 'Rajesh', 'Ramesh', 'Rohan', 'Sagar', 'Santosh', 'Suman', 'Suraj'];
const SURNAMES = ['Adhikari', 'Bhandari', 'Chaudhary', 'Gurung', 'KC', 'Karki', 'Magar', 'Maharjan', 'Poudel', 'Rai', 'Shrestha', 'Tamang', 'Thapa', 'Yadav'];
const FATHERS = ['Hari', 'Krishna', 'Ram', 'Shyam', 'Gopal', 'Bishnu', 'Dinesh', 'Narayan'];
const MOTHERS = ['Kamala', 'Radha', 'Saraswati', 'Parbati', 'Durga', 'Maya', 'Shanti', 'Uma'];

export const DEFAULT_GRADES = ['PG', 'NUR', 'LKG', 'UKG', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'];

/** Typical age at the start of the year for a grade: PG 2, NUR 3, LKG 4, UKG 5, class N is N + 5. */
export function ageFor(grade: string): number {
  const early: Record<string, number> = { PG: 2, NUR: 3, LKG: 4, UKG: 5 };
  if (grade in early) return early[grade];
  const n = Number(grade);
  if (!Number.isInteger(n) || n < 1 || n > 12) throw new Error(`no typical age for grade '${grade}'`);
  return n + 5;
}

/** mulberry32: small, seeded, the same sequence on every run. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface RosterOptions {
  grades?: string[];
  sections?: string[];
  perSection?: number;
  /** Gregorian year the academic year starts in; birth years count back from it. */
  year?: number;
  seed?: number;
}

export function generateRoster(opts: RosterOptions = {}): RosterRow[] {
  const grades = opts.grades ?? DEFAULT_GRADES;
  const sections = opts.sections ?? ['A', 'B'];
  const perSection = opts.perSection ?? 12;
  const year = opts.year ?? 2026;
  const rand = prng(opts.seed ?? 1979);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)];
  const rows: RosterRow[] = [];
  const seen = new Set<string>();
  let n = 0;
  for (const grade of grades) {
    for (const section of sections) {
      for (let i = 0; i < perSection; i++) {
        let row: RosterRow;
        do {
          const girl = rand() < 0.5;
          const lastName = pick(SURNAMES);
          const month = 1 + Math.floor(rand() * 12);
          const day = 1 + Math.floor(rand() * 28);
          row = {
            firstName: pick(girl ? GIRLS : BOYS),
            lastName,
            birthDate: `${year - ageFor(grade) - 1}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
            gender: girl ? 'F' : 'M',
            gradeLevel: grade,
            section,
            guardianName: `${pick(FATHERS)} ${lastName}`,
            guardianEmail: `demo.guardian${++n}@example.com`,
            guardianRelationship: 'Father',
            guardian2Name: `${pick(MOTHERS)} ${lastName}`,
            guardian2Email: `demo.guardian${++n}@example.com`,
            guardian2Relationship: 'Mother',
          };
        } while (seen.has(`${row.firstName} ${row.lastName}|${row.birthDate}`));
        seen.add(`${row.firstName} ${row.lastName}|${row.birthDate}`);
        rows.push(row);
      }
    }
  }
  return rows;
}

export function toCsv(rows: RosterRow[]): string {
  const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [COLUMNS.join(','), ...rows.map((r) => COLUMNS.map((c) => cell(r[c])).join(','))].join('\n') + '\n';
}

function main(): void {
  const argv = process.argv.slice(2);
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const list = (v: string | undefined) => v?.split(',').map((s) => s.trim()).filter(Boolean);
  process.stdout.write(toCsv(generateRoster({
    grades: list(get('--grades')),
    sections: list(get('--sections')),
    perSection: get('--per-section') ? Number(get('--per-section')) : undefined,
    year: get('--year') ? Number(get('--year')) : undefined,
  })));
}

if (require.main === module) main();
