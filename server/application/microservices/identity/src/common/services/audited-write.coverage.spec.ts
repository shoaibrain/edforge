/**
 * CORE-10.B02 (UX-22) — `changedByName` is resolved in one place,
 * AuditedWriteService. This keeps every school audit-log writer going
 * through it: building a row any other way would skip the actor's name.
 */
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.join(__dirname, '..', '..');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return sources(full);
    return e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts') ? [full] : [];
  });
}

const rel = (f: string) => path.relative(SRC, f);
const files = sources(SRC);

describe('school audit-log writers (CORE-10.B02)', () => {
  it('only AuditedWriteService builds audit-log rows', () => {
    const builders = files.filter((f) => /createAuditLogEntity\(/.test(fs.readFileSync(f, 'utf8'))).map(rel);
    expect(builders.sort()).toEqual(['common/entities/audit.entity.ts', 'common/services/audited-write.service.ts']);
  });

  it.each([
    'academic-years/academic-years.service.ts',
    'academic-years/rollover-runs/rollover-runs.service.ts',
    'branding/branding.service.ts',
    'calendar-blocks/calendar-block.service.ts',
    'calendar-events/calendar-event-detail.service.ts',
    'external-reporting/reporting-snapshot.service.ts',
    'pdf-templates/pdf-templates.service.ts',
    'schools/academic-session.service.ts',
    'schools/bell-schedule.service.ts',
    'schools/calendar-date.service.ts',
    'schools/class-period.service.ts',
    'schools/day-routine.service.ts',
    'schools/school-purge.service.ts',
    'schools/schools.service.ts',
  ])('%s passes the request context to AuditedWriteService.emit', (file) => {
    const source = fs.readFileSync(path.join(SRC, file), 'utf8');
    expect(source).toMatch(/auditedWrite\??\.emit\(context,/);
  });

  it('the writer list is complete', () => {
    const writers = files.filter((f) => /auditedWrite\??\.emit\(/.test(fs.readFileSync(f, 'utf8'))).map(rel)
      .filter((f) => f !== 'common/services/audited-write.service.ts');
    expect(writers.sort()).toEqual([
      'academic-years/academic-years.service.ts',
    'academic-years/rollover-runs/rollover-runs.service.ts',
      'branding/branding.service.ts',
      'calendar-blocks/calendar-block.service.ts',
      'calendar-events/calendar-event-detail.service.ts',
      'external-reporting/reporting-snapshot.service.ts',
      'pdf-templates/pdf-templates.service.ts',
      'schools/academic-session.service.ts',
      'schools/bell-schedule.service.ts',
      'schools/calendar-date.service.ts',
      'schools/class-period.service.ts',
      'schools/day-routine.service.ts',
      'schools/school-purge.service.ts',
      'schools/schools.service.ts',
    ]);
  });
});
