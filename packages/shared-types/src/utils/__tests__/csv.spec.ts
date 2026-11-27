import { csvCell } from '../csv';

describe('csvCell (#1549)', () => {
  it.each(['=1+2', '+1', '-1', '@SUM(A1)', '\tx', '\rx'])('prefixes %j with an apostrophe', (v) => {
    expect(csvCell(v).replace(/^"|"$/g, '').startsWith(`'${v[0]}`)).toBe(true);
  });

  it('quotes a cell with a comma, quote or line break, doubling quotes', () => {
    expect(csvCell('Rai, Sunita')).toBe('"Rai, Sunita"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('a\nb')).toBe('"a\nb"');
    expect(csvCell('=HYPERLINK("u")')).toBe(`"'=HYPERLINK(""u"")"`);
  });

  it('leaves plain text, numbers and empties alone', () => {
    expect(csvCell('INV-1')).toBe('INV-1');
    expect(csvCell(-250)).toBe('-250');
    expect(csvCell(0)).toBe('0');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
  });
});
