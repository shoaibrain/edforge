import { BadRequestException } from '@nestjs/common';
import { paperSittingIssue, type PaperSitting } from '@aibrains/shared-types';
import type { Exam } from '../common/entities/exam.entity';

/** #1743 — a paper's sitting must be well formed and fall inside its exam's dates. */
export function assertPaperSitting(exam: Pick<Exam, 'startDate' | 'endDate'>, sitting: PaperSitting): void {
  const issue = paperSittingIssue(sitting);
  if (issue) {
    throw new BadRequestException({ errorCode: 'PAPER_SITTING_INVALID', message: issue.message, field: issue.path });
  }
  const day = sitting.sittingDate;
  if (day && (day < exam.startDate || day > exam.endDate)) {
    throw new BadRequestException({
      errorCode: 'PAPER_SITTING_OUTSIDE_EXAM',
      message: `sittingDate ${day} is outside the exam (${exam.startDate} to ${exam.endDate})`,
      field: 'sittingDate',
      examStartDate: exam.startDate,
      examEndDate: exam.endDate,
    });
  }
}
