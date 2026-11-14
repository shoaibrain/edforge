// Deterministic, realistic Nepali names for list and search integration specs.
export const FIRST = [
  'Aarati', 'Aashish', 'Abishek', 'Anil', 'Anita', 'Anjali', 'Arjun', 'Asha', 'Bikash', 'Bimala',
  'Binod', 'Bishal', 'Deepak', 'Dipesh', 'Gita', 'Gopal', 'Hari', 'Kabita', 'Kamala', 'Krishna',
  'Kumar', 'Laxmi', 'Manish', 'Manju', 'Nabin', 'Nirmala', 'Pooja', 'Prakash', 'Pramila', 'Rabin',
  'Rajesh', 'Ram', 'Ramesh', 'Rita', 'Roshan', 'Sabina', 'Sagar', 'Sanjay', 'Sarita', 'Shyam',
  'Sita', 'Sujata', 'Sunil', 'Sunita', 'Suresh', 'Sushila', 'Ujjwal', 'Usha', 'Yamuna', 'Yogesh',
];
// Rough frequency weights for common surnames.
export const LAST: Array<[string, number]> = [
  ['Shrestha', 10], ['Thapa', 9], ['Gurung', 7], ['Tamang', 7], ['Rai', 6], ['Magar', 6], ['Sharma', 6],
  ['Adhikari', 5], ['Karki', 5], ['Khadka', 4], ['Bhandari', 4], ['Poudel', 4], ['Basnet', 3], ['Yadav', 3],
  ['Limbu', 3], ['Maharjan', 3], ['Pandey', 2], ['Shahi', 2], ['Joshi', 2], ['Bhattarai', 2], ['Acharya', 2],
  ['Dahal', 2], ['Ghimire', 2], ['Koirala', 1], ['Neupane', 1], ['Lama', 2], ['Sherpa', 1], ['Chaudhary', 2],
];

export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

export function names(n: number, seed = 42): Array<{ first: string; last: string }> {
  const r = rng(seed);
  const total = LAST.reduce((a, [, w]) => a + w, 0);
  const out: Array<{ first: string; last: string }> = [];
  for (let i = 0; i < n; i++) {
    const first = FIRST[Math.floor(r() * FIRST.length)];
    let x = r() * total;
    let last = LAST[0][0];
    for (const [l, w] of LAST) { if ((x -= w) < 0) { last = l; break; } }
    out.push({ first, last });
  }
  return out;
}
