import { APP_GUARD } from '@nestjs/core';
import { AcademicsModule } from '../academics.module';
import { PlanGuard } from '../common/guards/plan.guard';

/**
 * #1958 — the plan check is a global guard, so no route can skip it. This pins
 * the registration: if it is dropped, a read-only or suspended tenant is no
 * longer refused by this service, and nothing else would notice.
 */
describe('academics plan guard wiring (#1958)', () => {
  it('registers PlanGuard as an APP_GUARD', () => {
    const providers: Array<{ provide?: unknown; useClass?: unknown }> = Reflect.getMetadata('providers', AcademicsModule) ?? [];
    expect(providers.some((p) => p?.provide === APP_GUARD && p?.useClass === PlanGuard)).toBe(true);
  });
});
