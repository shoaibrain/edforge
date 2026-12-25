import { routeStopSchema } from './transport.schema';
import { BUS_LOCATION_CONSENT_VERSION, boardingScansSchema, grantBusConsentSchema, studentBusViewSchema, transportRouteResponseSchema } from './transport.schema';

describe('transport schemas (#1935)', () => {
  const schoolId = '11111111-1111-4111-8111-111111111111';

  it('takes consent only for the current text, and only as a yes', () => {
    expect(grantBusConsentSchema.safeParse({ schoolId, consentVersion: BUS_LOCATION_CONSENT_VERSION, accepted: true }).success).toBe(true);
    expect(grantBusConsentSchema.safeParse({ schoolId, consentVersion: 'bus-location-v0', accepted: true }).success).toBe(false);
    expect(grantBusConsentSchema.safeParse({ schoolId, consentVersion: BUS_LOCATION_CONSENT_VERSION, accepted: false }).success).toBe(false);
  });

  it('drops storage keys from a stored route', () => {
    const parsed = transportRouteResponseSchema.parse({
      tenantId: 't', entityKey: 'k', entityType: 'TRANSPORT_ROUTE', schoolId, routeId: 'r', name: 'North',
      stops: [{ stopId: 'gate', name: 'Gate' }], riderCount: 0, isActive: true,
      createdAt: 'c', createdBy: 'u', updatedAt: 'c', updatedBy: 'u', version: 1,
    });
    expect(parsed).not.toHaveProperty('tenantId');
    expect(parsed.stops).toHaveLength(1);
  });

  it('lets a student view carry no live trip', () => {
    expect(studentBusViewSchema.safeParse({ studentId: 's', routeId: 'r', routeName: 'North', pickupStopId: 'gate', dropStopId: 'gate', stops: [], trip: null, ride: null }).success).toBe(true);
  });

  it('takes a batch of 1 to 50 boarding scans of boarded or dropped', () => {
    const scan = { code: 'edforge:student:x', event: 'boarded', at: '2027-01-05T07:00:00.000Z', mutationId: '22222222-2222-4222-8222-222222222222' };
    expect(boardingScansSchema.safeParse({ schoolId, scans: [scan] }).success).toBe(true);
    expect(boardingScansSchema.safeParse({ schoolId, scans: Array(51).fill(scan) }).success).toBe(false);
    expect(boardingScansSchema.safeParse({ schoolId, scans: [{ ...scan, event: 'present' }] }).success).toBe(false);
  });

  it('a scan carries the card code or a tapped studentId, exactly one', () => {
    const base = { event: 'boarded', at: '2027-01-05T07:00:00.000Z', mutationId: '22222222-2222-4222-8222-222222222222' };
    const studentId = '33333333-3333-4333-8333-333333333333';
    expect(boardingScansSchema.safeParse({ schoolId, scans: [{ ...base, studentId }] }).success).toBe(true);
    expect(boardingScansSchema.safeParse({ schoolId, scans: [{ ...base, studentId, code: 'edforge:student:x' }] }).success).toBe(false);
    expect(boardingScansSchema.safeParse({ schoolId, scans: [base] }).success).toBe(false);
    expect(boardingScansSchema.safeParse({ schoolId, scans: [{ ...base, studentId: 'not-a-uuid' }] }).success).toBe(false);
  });
});

describe('route stop landmark', () => {
  it('is optional, trimmed and never empty', () => {
    const stop = { stopId: 'gate', name: 'Gate' };
    expect(routeStopSchema.parse({ ...stop, landmark: ' by the cell tower ' }).landmark).toBe('by the cell tower');
    expect(routeStopSchema.safeParse({ ...stop, landmark: ' ' }).success).toBe(false);
    expect(routeStopSchema.safeParse(stop).success).toBe(true);
  });
});
