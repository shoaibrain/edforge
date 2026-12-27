/**
 * A tenant on the all-switches-on list sends nobody anything until a switch is
 * turned on for it by name.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import { NEVER_ALL_ON } from '@app/common-utils';

const SRC = join(__dirname, '..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith('.ts') && !path.endsWith('.spec.ts') ? [path] : [];
  });
}

describe('messaging and the all-on list', () => {
  it('never turns on the switches that send to people', () => {
    for (const key of ['acadSystemMessages', 'acadRollCallAlerts', 'acadTransportPush', 'acadTransportHandovers']) {
      expect(NEVER_ALL_ON.has(key)).toBe(true);
    }
  });

  it('has no sender beyond the system message service and roll-call alerts', () => {
    const queueing = sources(SRC)
      .filter((path) => /\bfanoutItem\(/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(SRC, path))
      .sort();
    expect(queueing).toEqual([
      'messaging/delivery/message-delivery.ts',
      'messaging/system/system-messages.service.ts',
      'residential/residential-roll-call.service.ts',
    ]);
  });
});
