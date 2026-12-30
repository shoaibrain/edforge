import 'reflect-metadata';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * A driver hired as transport crew holds no `transport:view`. Every route the
 * driver's phone calls must admit `transport-crew` too, or no trip can start.
 */
describe('driver routes and the transport crew role', () => {
  const source = readFileSync(join(__dirname, 'bus-tracking.controller.ts'), 'utf8');
  const crewAction = (method: string): string | undefined => {
    const head = source.slice(0, source.indexOf(`\n  ${method}(`));
    const decorators = head.slice(head.lastIndexOf('\n\n'));
    return /AlsoPermit\(\{ resource: 'transport-crew', action: '(\w+)' \}\)/.exec(decorators)?.[1];
  };

  it.each([
    ['consent', 'view'], ['grantConsent', 'enter'], ['withdrawConsent', 'enter'], ['startTrip', 'enter'], ['recordLocations', 'enter'],
    ['recordStops', 'enter'], ['recordBoarding', 'enter'], ['recordEvent', 'enter'], ['emptyCheck', 'enter'], ['unaccounted', 'view'], ['endTrip', 'enter'],
  ])('%s admits crew with %s', (method, action) => {
    expect(crewAction(method)).toBe(action);
  });

  it.each(['setStandIn', 'clearStandIn', 'saveSettings', 'live'])('%s stays closed to crew', (method) => {
    expect(source).toContain(`\n  ${method}(`);
    expect(crewAction(method)).toBeUndefined();
  });
});
