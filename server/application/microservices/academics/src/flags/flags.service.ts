import { Injectable } from '@nestjs/common';
import { ACADEMIC_FLAGS, TEST_SINK_FLAGS, academicFlagOn, sharedContactsEnabled, type AcademicFlag } from '@app/common-utils';

export interface MyFeatureSwitches {
  /** Each academics-owned `acad*` switch, true only at its full behaviour (`on`/`enforce`) for the caller's tenant. */
  switches: Record<string, boolean>;
}

/**
 * #2200 (decision 5) — the academics half of the resolved feature switches.
 * Answers on/off per flag for the caller's own tenant only: never the raw
 * parameter value, never another tenant's override key.
 */
@Injectable()
export class FeatureSwitchesService {
  async switchesFor(tenantId: string): Promise<MyFeatureSwitches> {
    const keys = (Object.keys(ACADEMIC_FLAGS) as AcademicFlag[]).filter((k) => ACADEMIC_FLAGS[k] === 'academics' && !TEST_SINK_FLAGS.has(k));
    const values = await Promise.all(
      keys.map((k) => (k === 'acadSharedContacts' ? sharedContactsEnabled(tenantId) : academicFlagOn(k, tenantId))),
    );
    const switches: Record<string, boolean> = {};
    keys.forEach((k, i) => { switches[k] = values[i]; });
    return { switches };
  }
}
