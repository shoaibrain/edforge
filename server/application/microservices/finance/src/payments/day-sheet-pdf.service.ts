import * as React from 'react';
import { Injectable } from '@nestjs/common';
import type { DocumentProps } from '@react-pdf/renderer';
import type { DaySheetPayment } from '@aibrains/pdf-renderer';
import { pdfRenderer, reactPdf } from '@app/common-utils/lazy-pdf';
import { PaymentsService } from './payments.service';
import { refundedOnDayPaisa } from './drawer-closes.service';
import { gatewayDisplayName } from './gateway-display';
import { IdentityClientService } from '../common/services/identity-client.service';
import { SchoolPaperService } from '../common/pdf/school-paper.service';
import { fromPaisa, toPaisa } from '../common/utils/money';
import type { RequestContext } from '../common/entities/base.entity';

@Injectable()
export class DaySheetPdfService {
  constructor(
    private readonly payments: PaymentsService,
    private readonly identityClient: IdentityClientService,
    private readonly schoolPaper: SchoolPaperService,
  ) {}

  async render(schoolId: string, day: string, context: RequestContext): Promise<Buffer> {
    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
    const [paper, payments] = await Promise.all([
      this.schoolPaper.load(schoolId, context),
      this.payments.listForDaySheet(schoolId, day, timeZone, context),
    ]);
    const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: timeZone ?? 'UTC' });

    const rows: DaySheetPayment[] = payments.map((p) => {
      const refunded = refundedOnDayPaisa(p.refunds, day, timeZone);
      const voided = p.status === 'cancelled';
      return {
        receiptNumber: p.receiptNumber ?? `RCP-${p.id.substring(0, 8)}`,
        // A payment entered by day only has no time of day.
        time: p.paidAt?.length === 10 ? '' : clock.format(new Date(p.paidAt ?? p.createdAt)),
        studentName: p.studentName ?? '',
        method: gatewayDisplayName(p.gateway),
        isCash: p.gateway === 'cash',
        takenBy: p.createdByName,
        // Net of refunds, as the drawer count is, so the column adds up to the totals.
        amount: voided ? p.amount : fromPaisa(toPaisa(p.amount) - refunded),
        refunded: !voided && refunded > 0 ? fromPaisa(refunded) : undefined,
        voided,
      };
    });

    const currency = payments[0]?.currency ?? 'NPR';
    const element = React.createElement(pdfRenderer().DaySheetPdf, {
      data: { date: day, payments: rows, currency },
      template: paper.template,
      branding: paper.branding,
      settings: paper.settings(currency),
    });
    return reactPdf().renderToBuffer(element as unknown as React.ReactElement<DocumentProps>);
  }
}
