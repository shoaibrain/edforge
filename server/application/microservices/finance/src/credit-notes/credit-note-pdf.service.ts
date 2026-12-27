import * as React from 'react';
import { Injectable, Optional } from '@nestjs/common';
import type { DocumentProps } from '@react-pdf/renderer';
import type { CreditNoteDocumentData } from '@aibrains/pdf-renderer';
import { pdfRenderer, reactPdf } from '@app/common-utils/lazy-pdf';
import { localIsoDate } from '@app/common-utils';
import { CreditNotesService } from './credit-notes.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { PaperCheckService } from '../common/services/paper-check.service';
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
    @Optional() private readonly paperCheck?: PaperCheckService,
  ) {}

  async render(schoolId: string, creditNoteId: string, context: RequestContext): Promise<{ buffer: Buffer; reference: string }> {
    const [note, history] = await Promise.all([
      this.creditNotes.get(schoolId, creditNoteId, context),
      this.creditNotes.history(schoolId, creditNoteId, context),
    ]);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [paper, student, approvedBy, timeZone, invoices] = await Promise.all([
      this.schoolPaper.load(schoolId, context),
      this.identityClient.getStudentInfo(note.studentId, context, { strict: true }),
      history.approvedBy ? this.identityClient.getUserDisplayName(history.approvedBy, context).catch(() => null) : null,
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

    // The amount and date are fixed once the note is issued; what is left of it is not.
    const verifyUrl = paper.branding.schoolName
      ? await this.paperCheck?.mark({
          kind: 'credit_note',
          id: note.id,
          schoolName: paper.branding.schoolName,
          number: reference,
          studentName: data.studentName,
          issuedOn: note.createdAt,
          content: { number: reference, issuedDate: note.createdAt.slice(0, 10), amount: note.amount, currency: note.currency },
          withdrawn: note.status === 'cancelled',
        }, context)
      : undefined;
    if (verifyUrl) Object.assign(data, { check: { url: verifyUrl } });

    const element = React.createElement(pdfRenderer().CreditNotePdf, {
      data,
      template: paper.template,
      // The principal may not be the approver, so the line is left to sign by hand.
      branding: {
        ...paper.branding,
        principalSignatureSrc: undefined,
        signatories: paper.branding.signatories?.map((s) => ({ ...s, signatureSrc: undefined })),
      },
      settings: paper.settings(note.currency),
    });
    return { buffer: await reactPdf().renderToBuffer(element as unknown as React.ReactElement<DocumentProps>), reference };
  }
}
