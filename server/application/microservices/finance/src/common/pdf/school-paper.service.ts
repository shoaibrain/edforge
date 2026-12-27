import { Injectable, Logger } from '@nestjs/common';
import type { PdfBranding, PdfLocaleSettings, PdfTemplateConfig } from '@aibrains/pdf-renderer';
import { pdfRenderer } from '@app/common-utils/lazy-pdf';
import { IdentityClientService } from '../services/identity-client.service';
import { PdfLogoOptimizerService } from '../services/pdf-logo-optimizer.service';
import { resolvePrimaryLocale } from '../services/pdf-locale.util';
import type { RequestContext } from '../entities/base.entity';

export interface SchoolPaper {
  branding: PdfBranding;
  template: PdfTemplateConfig;
  settings: (currency: string) => PdfLocaleSettings;
}

/** The school's letterhead and paper settings for an A4 finance document that has no template of its own. */
@Injectable()
export class SchoolPaperService {
  private readonly logger = new Logger(SchoolPaperService.name);

  constructor(
    private readonly identityClient: IdentityClientService,
    private readonly pdfLogoOptimizer: PdfLogoOptimizerService,
  ) {}

  async load(schoolId: string, context: RequestContext): Promise<SchoolPaper> {
    const [{ branding, urls }, current, schoolName] = await Promise.all([
      this.identityClient.getBranding(schoolId, context).catch((err: unknown) => {
        this.logger.warn(`school paper: branding unavailable schoolId=${schoolId}: ${String(err).slice(0, 200)}`);
        return { branding: null, urls: undefined };
      }),
      // The receipt's template carries the school's languages and date style.
      this.identityClient.getCurrentTemplate(schoolId, 'RECEIPT', context, { fallbackArchetype: 'PABSON' }),
      this.identityClient.getSchoolName(schoolId, context).catch(() => null),
    ]);
    const template: PdfTemplateConfig = {
      ...(current.templateConfig as unknown as PdfTemplateConfig),
      pageSize: 'A4',
      orientation: 'portrait',
    };
    const logo = await this.pdfLogoOptimizer.optimize(urls?.logo);
    return {
      template,
      branding: {
        schoolName: branding?.formalName || schoolName || '',
        formalName: branding?.formalName,
        addressLines: branding?.addressLines,
        phone: branding?.phone,
        email: branding?.email,
        panNumber: branding?.panNumber,
        vatNumber: branding?.vatNumber,
        tagline: branding?.tagline,
        primaryColor: branding?.colorPalette?.primary,
        accentColor: branding?.colorPalette?.accent,
        logoSrc: logo,
        principalSignatureSrc: urls?.principalSignature,
        ...pdfRenderer().schoolPaperFields({ branding, urls: urls && { ...urls, logo } }),
      },
      settings: (currency) => ({
        defaultLocale: resolvePrimaryLocale(template.labelLanguages) as PdfLocaleSettings['defaultLocale'],
        defaultCurrency: currency as PdfLocaleSettings['defaultCurrency'],
        defaultCalendarSystem: template.dateFormat === 'gregorian' ? 'gregorian' : 'bikram_sambat',
      }),
    };
  }
}
