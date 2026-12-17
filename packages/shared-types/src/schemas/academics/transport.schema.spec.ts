import { BUS_LOCATION_CONSENT_VERSION, grantBusConsentSchema, studentBusViewSchema, transportRouteResponseSchema } from './transport.schema';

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
    expect(studentBusViewSchema.safeParse({ studentId: 's', routeId: 'r', routeName: 'North', pickupStopId: 'gate', dropStopId: 'gate', stops: [], trip: null }).success).toBe(true);
  });
});
