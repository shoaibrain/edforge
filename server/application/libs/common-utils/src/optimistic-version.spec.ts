/** CORE-13.B02 (DATA-08) — the version guard, its flag and the 409 mapping. */
import { ConflictException } from '@nestjs/common';
import { versionConflictOr, versionGuard, versionGuardIfOn, withGuard } from './optimistic-version';

describe('optimistic version guard (CORE-13.B02)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('conditions on the version read, or on there being none', () => {
    expect(versionGuard({ version: 4 })).toEqual({ condition: '#version = :expectedVersion', values: { ':expectedVersion': 4 } });
    expect(versionGuard({})).toEqual({ condition: 'attribute_not_exists(#version)', values: {} });
    expect(versionGuard(null)).toEqual({ condition: 'attribute_not_exists(#version)', values: {} });
  });

  it('applies only with the service\'s versionCheck flag on', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { versionCheck: 'on' } });
    await expect(versionGuardIfOn('identity', { version: 1 })).resolves.toMatchObject({ condition: '#version = :expectedVersion' });
    await expect(versionGuardIfOn('academics', { version: 1 })).resolves.toBeUndefined();
    process.env.CORE_FLAGS_JSON = '{}';
    await expect(versionGuardIfOn('identity', { version: 1 })).resolves.toBeUndefined();
  });

  it('joins an existing condition', () => {
    const g = versionGuard({ version: 2 });
    expect(withGuard(undefined, g)).toBe('#version = :expectedVersion');
    expect(withGuard('attribute_exists(entityKey)', g)).toBe('(attribute_exists(entityKey)) AND #version = :expectedVersion');
    expect(withGuard('attribute_exists(entityKey)', undefined)).toBe('attribute_exists(entityKey)');
  });

  it('a failed condition on a guarded write is 409 VERSION_CONFLICT; anything else is rethrown', () => {
    const g = versionGuard({ version: 2 });
    const failed = Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' });
    const conflict = (() => { try { versionConflictOr(failed, g); } catch (e) { return e; } })() as ConflictException;
    expect(conflict).toBeInstanceOf(ConflictException);
    expect(conflict.getResponse()).toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(() => versionConflictOr(failed, undefined)).toThrow(failed);
    const other = new Error('boom');
    expect(() => versionConflictOr(other, g)).toThrow(other);
  });

  it('in a transaction, only the guarded item\'s failed condition is a conflict', () => {
    const g = versionGuard({ version: 2 });
    const cancelled = (codes: string[]) => Object.assign(new Error('c'), { name: 'TransactionCanceledException', CancellationReasons: codes.map((Code) => ({ Code })) });
    expect(() => versionConflictOr(cancelled(['ConditionalCheckFailed', 'None']), g, 0)).toThrow(ConflictException);
    const elsewhere = cancelled(['None', 'ConditionalCheckFailed']);
    expect(() => versionConflictOr(elsewhere, g, 0)).toThrow(elsewhere);
  });
});
