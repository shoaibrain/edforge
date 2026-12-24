import { APP_GUARD } from '@nestjs/core';
import { IdentityModule } from '../identity.module';
import { ReadOnlyAccessGuard } from '../common/guards/read-only-access.guard';

/** #2395 — a read-only account's writes are refused on every route only while this guard is global. */
describe('identity read-only guard wiring (#2395)', () => {
  it('registers ReadOnlyAccessGuard as an APP_GUARD', () => {
    const providers: Array<{ provide?: unknown; useClass?: unknown }> = Reflect.getMetadata('providers', IdentityModule) ?? [];
    expect(providers.some((p) => p?.provide === APP_GUARD && p?.useClass === ReadOnlyAccessGuard)).toBe(true);
  });
});
