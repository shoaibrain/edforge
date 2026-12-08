import { buildCalendar, escapeText, foldLine, icsTimestamp } from './ics';

describe('ICS writer (RFC 5545)', () => {
  it('escapes backslash, semicolon, comma and every newline form in TEXT', () => {
    expect(escapeText('a\\b;c,d\ne\r\nf\rg')).toBe('a\\\\b\\;c\\,d\\ne\\nf\\ng');
  });

  it('leaves a line of 75 octets alone and folds a longer one at 75 octets with a leading space', () => {
    const exact = 'X'.repeat(75);
    expect(foldLine(exact)).toBe(exact);
    const folded = foldLine('S'.repeat(160));
    const parts = folded.split('\r\n');
    expect(parts.map((p) => Buffer.byteLength(p))).toEqual([75, 75, 12]);
    expect(parts.slice(1).every((p) => p.startsWith(' '))).toBe(true);
    expect(parts.map((p, i) => (i ? p.slice(1) : p)).join('')).toBe('S'.repeat(160));
  });

  it('never splits a multi-byte UTF-8 character across a fold', () => {
    const line = `SUMMARY:${'दशैं '.repeat(20)}`;
    const parts = foldLine(line).split('\r\n');
    for (const p of parts) {
      expect(Buffer.byteLength(p)).toBeLessThanOrEqual(75);
      expect(p).not.toContain('�');
    }
    expect(parts.map((p, i) => (i ? p.slice(1) : p)).join('')).toBe(line);
  });

  it('writes a calendar of all-day events: CRLF only, DATE values, exclusive DTEND, stable UID, DTSTAMP and the school name', () => {
    const now = new Date('2026-12-08T10:20:30.456Z');
    const ics = buildCalendar('Saraswati, Kathmandu; Main', [
      { uid: 'block-b1@edforge', summary: 'Dashain', startDate: '2026-10-20', endDate: '2026-10-28', categories: 'Holiday' },
      { uid: 'date-s-2026-12-31-0@edforge', summary: 'New Year\'s Eve', startDate: '2026-12-31', endDate: '2026-12-31' },
    ], now);
    expect(ics.endsWith('\r\n')).toBe(true);
    expect(ics.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    const lines = ics.split('\r\n');
    expect(lines[0]).toBe('BEGIN:VCALENDAR');
    expect(lines).toContain('VERSION:2.0');
    expect(lines).toContain('X-WR-CALNAME:Saraswati\\, Kathmandu\\; Main');
    expect(lines).toContain('UID:block-b1@edforge');
    expect(lines).toContain('DTSTAMP:20261208T102030Z');
    expect(lines).toContain('DTSTART;VALUE=DATE:20261020');
    expect(lines).toContain('DTEND;VALUE=DATE:20261029');
    expect(lines).toContain('DTSTART;VALUE=DATE:20261231');
    expect(lines).toContain('DTEND;VALUE=DATE:20270101');
    expect(lines.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(2);
    expect(lines[lines.length - 2]).toBe('END:VCALENDAR');
    expect(icsTimestamp(now)).toBe('20261208T102030Z');
  });
});
