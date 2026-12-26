import * as React from 'react';
import { Injectable } from '@nestjs/common';
import { renderToBuffer, type DocumentProps } from '@react-pdf/renderer';
import { CreditNotePdf, type CreditNoteDocumentData } from '@aibrains/pdf-renderer';
import { localIsoDate } from '@app/common-utils';
import { CreditNotesService } from './credit-notes.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { SchoolPaperService } from '../common/pdf/school-paper.service';
import { EntityKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';

@Injectable()
export class CreditNotePdfService {
  constructor(
    private readonly creditNotes: CreditNotesService,
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly schoolPaper: SchoolPaperService,
  ) {}

  async render(schoolId: string, creditNoteId: string, context: RequestContext): Promise<{ buffer: Buffer; reference: string }> {
    const note = await this.creditNotes.get(schoolId, creditNoteId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [paper, student, approvedBy, timeZone, invoices] = await Promise.all([
      this.schoolPaper.load(schoolId, context),
      this.identityClient.getStudentInfo(note.studentId, context, { strict: true }),
      note.approvedBy ? this.identityClient.getUserDisplayName(note.approvedBy, context).catch(() => null) : null,
      this.identityClient.getTenantTimezone(context).catch(() => null),
      Promise.all(
        (note.appliedToInvoices ?? []).map((a) =>
          this.dynamoDBClient.getItem<InvoiceEntity>(client, context.tenantId, EntityKeyBuilder.invoice(schoolId, a.invoiceId)),
        ),
      ),
    ]);

    // The note has no number series of its own; the start of its id is what staff can look it up by.
    const reference = `CN-${note.id.slice(0, 8).toUpperCase()}`;
    const dayOf = (iso: string) => localIsoDate(timeZone, new Date(iso));
    const data: CreditNoteDocumentData = {
      reference,
      date: dayOf(note.createdAt),
      studentName: student ? `${student.firstName} ${student.lastName}`.trim() : (invoices.find(Boolean)?.studentName ?? ''),
      studentNumber: student?.studentNumber,
      gradeLevel: student?.gradeLevel || undefined,
      academicYear: invoices.find(Boolean)?.academicYear,
      reason: note.type,
      description: note.description,
      amount: note.amount,
      remainingAmount: note.remainingAmount,
      applications: (note.appliedToInvoices ?? []).map((a, i) => ({
        invoiceNumber: invoices[i]?.invoiceNumber ?? '',
        date: dayOf(a.appliedAt),
        amount: a.amount,
      })),
      approvedBy: approvedBy ?? undefined,
      currency: note.currency,
      cancelled: note.status === 'cancelled',
    };

    const element = React.createElement(CreditNotePdf, {
      data,
      template: paper.template,
      branding: paper.branding,
      settings: paper.settings(note.currency),
    });
    return { buffer: await renderToBuffer(element as unknown as React.ReactElement<DocumentProps>), reference };
  }
}
