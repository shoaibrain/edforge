/**
 * FIN-2.13 (F-10.2): single-invoice create is `@Idempotent()`. The global
 * interceptor's behaviour on a decorated route (first call runs and stores
 * the response, a second call with the same key replays it without running
 * the handler, a missing key is 400) is pinned in
 * `common/interceptors/idempotent.interceptor.wiring.spec.ts`; this pins that
 * the create route opts in.
 */
import { IDEMPOTENT_METADATA } from '../common/interceptors/idempotent.interceptor';
import { InvoicesController } from './invoices.controller';

describe('POST invoices is idempotent (FIN-2.13)', () => {
  it('the create route carries the @Idempotent() opt-in', () => {
    expect(Reflect.getMetadata(IDEMPOTENT_METADATA, InvoicesController.prototype.generate)).toBe(true);
  });

  it('as bulk-generate already did', () => {
    expect(Reflect.getMetadata(IDEMPOTENT_METADATA, InvoicesController.prototype.bulkGenerate)).toBe(true);
  });
});
