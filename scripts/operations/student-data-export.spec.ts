import { mkdtempSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { belongsTo, collect, parseArgs, plan, type Item } from './student-data-export';

const S = 's-1';

const academics: Item[] = [
  { entityKey: `STUDENT#${S}`, entityType: 'STUDENT', studentId: S },
  { entityKey: `ENROLLMENT#sch#y#${S}`, entityType: 'ENROLLMENT', studentId: S },
  { entityKey: `STUDENT_DOCUMENT#${S}#d-1`, entityType: 'STUDENT_DOCUMENT' },
  { entityKey: `STUDENT_CONTACT#${S}#c-1`, entityType: 'STUDENT_CONTACT', studentId: S, contactId: 'c-1' },
  { entityKey: `STUDENT_CONTACT#${S}#c-2`, entityType: 'STUDENT_CONTACT', studentId: S, contactId: 'c-2' },
  { entityKey: 'STUDENT_CONTACT#s-2#c-1', entityType: 'STUDENT_CONTACT', studentId: 's-2', contactId: 'c-1', isActive: true },
  { entityKey: 'CONTACT#c-1', entityType: 'CONTACT', contactId: 'c-1' },
  { entityKey: 'CONTACT#c-2', entityType: 'CONTACT', contactId: 'c-2' },
  { entityKey: 'CONTACT_PHONE#98#c-2', entityType: 'CONTACT_LOOKUP', contactId: 'c-2' },
  { entityKey: 'CONTACT#c-3', entityType: 'CONTACT', contactId: 'c-3' },
  { entityKey: 'STUDENT#s-10', entityType: 'STUDENT', studentId: 's-10' },
  { entityKey: 'ENROLLMENT#sch#y#s-12', entityType: 'ENROLLMENT', studentId: 's-12' },
];

describe('student data export', () => {
  it('matches a row by its studentId or by the whole id inside its key', () => {
    expect(belongsTo({ entityKey: 'X', studentId: S }, S)).toBe(true);
    expect(belongsTo({ entityKey: `STUDENT_DOCUMENT#${S}#d-1` }, S)).toBe(true);
    expect(belongsTo({ entityKey: 'STUDENT#s-10' }, S)).toBe(false);
    expect(belongsTo({ entityKey: 'ENROLLMENT#sch#y#s-12', studentId: 's-12' }, S)).toBe(false);
  });

  it('collects the student rows and the linked guardian contacts, and notes contacts shared with a sibling', () => {
    const c = collect(academics, S);
    expect(c.rows.map(r => r.entityKey).sort()).toEqual([
      'CONTACT#c-1', 'CONTACT#c-2', 'CONTACT_PHONE#98#c-2', 'ENROLLMENT#sch#y#s-1',
      `STUDENT#${S}`, `STUDENT_CONTACT#${S}#c-1`, `STUDENT_CONTACT#${S}#c-2`, `STUDENT_DOCUMENT#${S}#d-1`,
    ]);
    expect([...c.sharedContactIds]).toEqual(['c-1']);
  });

  it('plans to keep finance rows and shared contacts and redact the rest', () => {
    const lines = plan(new Map([
      ['academics', collect(academics, S)],
      ['finance', collect([{ entityKey: `BILLING_ACCOUNT#sch#${S}`, entityType: 'BILLING_ACCOUNT', studentId: S }], S)],
    ]));
    expect(lines).toEqual(expect.arrayContaining([
      { table: 'academics', entityType: 'CONTACT', action: 'KEEP_SHARED', count: 1 },
      { table: 'academics', entityType: 'CONTACT', action: 'REDACT', count: 1 },
      { table: 'academics', entityType: 'CONTACT_LOOKUP', action: 'REDACT', count: 1 },
      { table: 'academics', entityType: 'STUDENT', action: 'REDACT', count: 1 },
      { table: 'finance', entityType: 'BILLING_ACCOUNT', action: 'KEEP_FINANCE', count: 1 },
    ]));
  });

  it('needs its arguments, refuses erase and refuses an output file inside the repository', () => {
    const repo = mkdtempSync(join(tmpdir(), 'repo-'));
    mkdirSync(join(repo, '.git'));
    const base = ['--region', 'r', '--tenant', 't', '--student', S, '--table', 'academics=a'];
    const outside = join(tmpdir(), 'export.json');
    expect(parseArgs([...base, '--out', outside], repo)).toEqual(expect.objectContaining({ out: outside, student: S }));
    expect(parseArgs([...base, '--out', outside, '--table', 'finance=f'], repo).tables).toEqual(
      new Map([['academics', 'a'], ['finance', 'f']]),
    );
    expect(() => parseArgs([...base, '--out', 'export.json'], repo)).toThrow('outside the repository');
    mkdirSync(join(repo, 'docs'));
    expect(() => parseArgs([...base, '--out', join(repo, 'docs', 'export.json')], tmpdir())).toThrow('outside the repository');
    expect(() => parseArgs([...base, '--out', outside, '--erase'], repo)).toThrow('never writes');
    expect(() => parseArgs(['--region', 'r', '--tenant', 't', '--student', S, '--out', outside], repo)).toThrow('--table');
    expect(() => parseArgs([...base, '--out', outside, '--table', 'other=x'], repo)).toThrow('academics=<name>');
  });
});
