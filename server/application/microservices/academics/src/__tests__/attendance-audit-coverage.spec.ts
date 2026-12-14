import * as fs from 'fs';
import * as path from 'path';
import { AttendanceDayWriter } from '../attendance-day/attendance-day-writer';
import { AttendanceService } from '../attendance/attendance.service';
import { SectionAttendanceService } from '../section-attendance/section-attendance.service';

/**
 * ATT-S1.07 (#1663) — every attendance mutation (a mark's create, update or
 * clear, and a school day's resolution) commits through the academic audit
 * writer. The only raw writes in the attendance code are the projections
 * listed here, each with its reason: they are recomputed from audited marks
 * and carry no decision of their own. A new raw write fails this spec until it
 * is routed through the writer or listed with a reason.
 */
const SRC = path.join(__dirname, '..');
const RAW_WRITE = /\.(putItem|updateItem|deleteItem|transactWrite|batchWriteItems|atomicIncrement)(<[^>]*>)?\(/g;
const ATTENDANCE_FILES = ['section-attendance', 'attendance-day', 'attendance'];
const EXTRA_FILES = ['common/services/school-attendance-derivation.service.ts'];

const projections: Record<string, { count: number; reason: string }> = {
  'section-attendance/attendance-taken.ts': { count: 2, reason: 'taken marker: recomputed from the saved marks (#1666)' },
  'common/services/school-attendance-derivation.service.ts': { count: 7, reason: 'school-day row: projected from the marks or the day-state (#1657)' },
  'attendance/attendance.service.ts': { count: 1, reason: 'monthly attendance summary: a computed report row' },
  'attendance/monthly-report.service.ts': { count: 1, reason: 'monthly report download log' },
};

function sources(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => fs.readdirSync(dir, { withFileTypes: true }).forEach((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) walk(p);
    else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) files.push(path.relative(SRC, p));
  });
  ATTENDANCE_FILES.forEach((d) => walk(path.join(SRC, d)));
  return [...files, ...EXTRA_FILES].sort();
}

const methodSource = (cls: { prototype: object }, name: string) => String((cls.prototype as Record<string, unknown>)[name]);

describe('attendance audit coverage (ATT-S1.07, #1663)', () => {
  it('the only raw writes in the attendance code are the listed projections', () => {
    const found: Record<string, number> = {};
    for (const file of sources()) {
      const n = (fs.readFileSync(path.join(SRC, file), 'utf8').match(RAW_WRITE) ?? []).length;
      if (n) found[file] = n;
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(projections).map(([f, p]) => [f, p.count])));
  });

  it('the day-state writer commits every row through the audit writer, with one event per saved row', () => {
    expect(methodSource(AttendanceDayWriter, 'writeRow')).toMatch(/this\.audit\.transact\(/);
    const file = fs.readFileSync(path.join(SRC, 'attendance-day/attendance-day-writer.ts'), 'utf8');
    expect(file).toMatch(/action: 'SECTION_ATTENDANCE_CLEARED'/);
    expect(file).toMatch(/\.\.\.markEvent\(/);
    // A refusal commits only its idempotency record, never an audit event.
    expect(file).toMatch(/items: \[remember\(outcome\)\], events: \[\]/);
  });

  it.each([
    [SectionAttendanceService, 'writeDay', /this\.writer\.write\(/],
    [AttendanceService, 'resolveSchoolDay', /this\.academicAudit\(\)\.commit\(/],
  ] as const)('%p.%s reaches the audit writer', (cls, method, writer) => {
    expect(methodSource(cls, method)).toMatch(writer);
  });

  it('the check fails for a raw write', () => {
    expect('await this.dynamoDBClient.updateItem<SectionAttendance>(client'.match(RAW_WRITE)).toHaveLength(1);
    expect('await this.audit.update(client'.match(RAW_WRITE)).toBeNull();
  });
});
