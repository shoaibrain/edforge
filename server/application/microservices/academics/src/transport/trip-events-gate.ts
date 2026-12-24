import { NotFoundException } from '@nestjs/common';
import { academicFlagOn } from '@app/common-utils';
import type { RequestContext } from '../common/entities/base.entity';

export async function tripEventsOn(context: Pick<RequestContext, 'tenantId'>): Promise<void> {
  if (!(await academicFlagOn('acadTransportTripEvents', context.tenantId))) {
    throw new NotFoundException({ code: 'TRANSPORT_TRIP_EVENTS_DISABLED', message: 'Trip events are not turned on for this school', meta: { flag: 'acadTransportTripEvents' } });
  }
}
