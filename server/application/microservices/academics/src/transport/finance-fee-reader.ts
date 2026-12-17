import { Injectable } from '@nestjs/common';
import { HttpClientService } from '@app/http-client';
import type { RequestContext } from '../common/entities/base.entity';

export interface FinanceFeeStructure { id: string; name: string; feeType: string; isActive: boolean }

/**
 * #1935 — reads one finance fee structure with the caller's own token, so a
 * route links only to a fee the caller can see in finance (`billing:view` at
 * the school). Null when finance has no such fee structure.
 */
@Injectable()
export class FinanceFeeReader {
  private readonly financeUrl = process.env.FINANCE_SERVICE_URL || 'http://finance-api.default.sc:3010';

  constructor(private readonly http: HttpClientService) {}

  async feeStructure(schoolId: string, feeStructureId: string, context: RequestContext): Promise<FinanceFeeStructure | null> {
    try {
      const r = await this.http.get<FinanceFeeStructure>(`${this.financeUrl}/finance/schools/${encodeURIComponent(schoolId)}/fee-structures/${encodeURIComponent(feeStructureId)}`, {}, context);
      return r.data ?? null;
    } catch (error) {
      if ((error as { response?: { status?: number } }).response?.status === 404) return null;
      throw error;
    }
  }
}
