import { APP_GUARD } from '@nestjs/core';
import { AcademicsModule } from '../../academics.module';
import { ReadOnlyAccessGuard, IdentityAccessLockReader } from './read-only-access.guard';

describe('academics read-only guard (#2395)', () => {
  it('is registered as an APP_GUARD, so no route skips it', () => {
    const providers: Array<{ provide?: unknown; useClass?: unknown }> = Reflect.getMetadata('providers', AcademicsModule) ?? [];
    expect(providers.some((p) => p?.provide === APP_GUARD && p?.useClass === ReadOnlyAccessGuard)).toBe(true);
  });

  it('reads the lock row by the caller key and reports read-only only for mode read-only', async () => {
    const sent: any[] = [];
    const reply = (item: any) => ({ send: async (cmd: any) => { sent.push(cmd.input ?? cmd); return { Item: item, Items: item ? [item] : [] }; } });
    const claims = { userId: 'u1', tenantId: 't1', tokenHash: 'h', bearer: 'b' };
    const reader = (item: any): IdentityAccessLockReader => Object.assign(new IdentityAccessLockReader({} as any), { doc: reply(item) }) as any;
    await expect(reader({ mode: 'read-only' }).isReadOnly(claims)).resolves.toBe(true);
    await expect(reader(undefined).isReadOnly(claims)).resolves.toBe(false);
    await expect(reader({ mode: 'other' }).isReadOnly(claims)).resolves.toBe(false);
    expect(JSON.stringify(sent[0])).toContain('USER#u1#ACCESS_LOCK');
  });
});
