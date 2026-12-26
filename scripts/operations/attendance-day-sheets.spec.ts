import { dayMarkKey, daySheetKey } from '../../server/application/microservices/academics/src/common/services/attendance-day-sheet.format';
import { GSIKeyBuilder } from '../../server/application/microservices/academics/src/common/entities/base.entity';
import { datesBetween, exitCode, parseArgs, render, run, type Args } from './attendance-day-sheets';

const DATE = '2026-05-04';
const BASE = ['--table', 't', '--region', 'r', '--tenant', 'T', '--school', 'S', '--from', DATE, '--to', DATE];
const args = (mode: 'compare' | 'fill', ...more: string[]): Args => parseArgs([mode, ...BASE, ...more]);
const row = (studentId: string, status = 'present') => ({ studentId, status, date: DATE, academicYearId: 'ay' });

function table() {
  const items = new Map<string, any>();
  const state = { rows: [row('s1'), row('s2')] as any[], puts: 0, pk: '' };
  const doc = {
    send: async (command: any) => {
      const input = command.input;
      if (input.IndexName) {
        state.pk = input.ExpressionAttributeValues[':pk'];
        return { Items: state.rows };
      }
      if (input.Item) {
        state.puts++;
        items.set(input.Item.entityKey, input.Item);
        return {};
      }
      return { Item: items.get(input.Key.entityKey) };
    },
  } as any;
  return { doc, items, state };
}

describe('attendance day sheets script', () => {
  it('a dry run counts the missing day and writes nothing', async () => {
    const { doc, state } = table();
    const a = args('fill');
    const report = await run(doc, a);
    expect(report.dates).toEqual([{ date: DATE, cls: 'MISSING' }]);
    expect(state.puts).toBe(0);
    expect(exitCode(a, report)).toBe(2);
    expect(state.pk).toBe(GSIKeyBuilder.attendanceDate('T', 'S', DATE));
  });

  it('fill stores the day once, and a second run changes nothing', async () => {
    const { doc, items, state } = table();
    const a = args('fill', '--apply');
    expect((await run(doc, a)).stored).toBe(1);
    expect(items.has(daySheetKey('S', DATE))).toBe(true);
    const again = await run(doc, a);
    expect(again.dates).toEqual([{ date: DATE, cls: 'MATCH' }]);
    expect(state.puts).toBe(1);
    expect(exitCode(a, again)).toBe(0);
  });

  it('compare reports a stored day that disagrees with the rows, by date', async () => {
    const { doc, state } = table();
    await run(doc, args('fill', '--apply'));
    state.rows = [row('s1', 'absent'), row('s2')];
    const a = args('compare');
    const report = await run(doc, a);
    expect(report.dates).toEqual([{ date: DATE, cls: 'DIFFERENT' }]);
    expect(render(a, report)).toContain(`DIFFERENT dates: ${DATE}`);
    expect(render(a, report)).not.toMatch(/s1|s2/);
    expect(exitCode(a, report)).toBe(2);
    expect(state.puts).toBe(1);
  });

  it('a day changed since it was stored is outdated; one changed just now waits', async () => {
    const { doc, items, state } = table();
    await run(doc, args('fill', '--apply'));
    state.rows = [row('s1', 'absent')];
    const mark = (changedAt: string) => items.set(dayMarkKey(DATE), { seq: 1, markToken: 'x', changedAt });
    mark('2026-01-01T00:00:00.000Z');
    expect((await run(doc, args('compare'))).dates).toEqual([{ date: DATE, cls: 'OUTDATED' }]);
    mark(new Date().toISOString());
    expect((await run(doc, args('fill', '--apply'))).dates).toEqual([{ date: DATE, cls: 'TOO_NEW' }]);
    expect(state.puts).toBe(1);
  });

  it('a date with no attendance is not listed', async () => {
    const { doc, state } = table();
    state.rows = [];
    expect((await run(doc, args('fill', '--apply'))).dates).toEqual([]);
    expect(state.puts).toBe(0);
  });

  it('refuses a missing school, a reversed range and --apply on compare', () => {
    expect(() => parseArgs(['fill', '--table', 't', '--region', 'r', '--tenant', 'T', '--from', DATE])).toThrow('--school');
    expect(() => parseArgs(['fill', ...BASE.slice(0, -1), '2026-05-01'])).toThrow('days');
    expect(() => args('compare', '--apply')).toThrow('never writes');
    expect(datesBetween('2026-02-27', '2026-03-01')).toEqual(['2026-02-27', '2026-02-28', '2026-03-01']);
  });
});
