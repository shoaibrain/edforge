import { ConflictException } from '@nestjs/common';
import { VERSION_CONFLICT } from '@app/common-utils';

const ATTEMPTS = 5;

/**
 * Runs a read, change and conditioned write. When someone else wrote the record in between, it reads again
 * and applies the same change to what is there now, so both saves are kept. `save` must read the record
 * itself and condition its write on the version it read.
 */
export async function onRecordAsRead<T>(save: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await save();
    } catch (err) {
      if ((err as { name?: string })?.name !== 'ConditionalCheckFailedException') throw err;
      if (attempt === ATTEMPTS) {
        throw new ConflictException({ code: VERSION_CONFLICT, message: 'This record changed after it was read; reload and try again' });
      }
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * attempt));
    }
  }
}

/** A page that says which version it read never writes over a later one. */
export function assertVersionRead(expectedVersion: number | undefined, record: { version?: number }): void {
  if (expectedVersion !== undefined && expectedVersion !== (record.version ?? 0)) {
    throw new ConflictException({ code: VERSION_CONFLICT, message: 'This record changed after it was read; reload and try again' });
  }
}
