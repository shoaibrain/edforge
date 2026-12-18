/**
 * A school's saved template for one document type (#1858 B1): the page,
 * the letterhead toggles, dates and languages, and the school's own
 * wording, numbering, signatories, seal and field choices. Every save is a
 * new version; earlier versions stay and can be restored.
 *
 * Document types with extra options (an invoice's columns, a receipt's
 * tax block) keep them as further keys. Those keys accept only plain
 * values: booleans, numbers, short strings and nested objects of them, no
 * deeper than three levels. Branding overrides take colours only, so a
 * saved template can never point the renderer at an image address.
 */

import { z } from 'zod';
import { hexColorSchema } from './school-branding.schema';

export const PDF_TEMPLATE_MAX_BYTES = 16 * 1024;

const marginSchema = z.number().min(0).max(50);

const plainValue: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.boolean(),
    z.number().finite(),
    z.string().max(300),
    z.null(),
    z.array(z.union([z.boolean(), z.number().finite(), z.string().max(100)])).max(30),
    z.record(z.string().max(40), plainValue).refine((o) => Object.keys(o).length <= 40, 'At most 40 keys'),
  ]),
);

function depthOf(value: unknown): number {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 0;
  return 1 + Math.max(0, ...Object.values(value as Record<string, unknown>).map(depthOf));
}

export const pdfNumberingSchema = z.object({
  prefix: z.string().regex(/^[A-Z0-9]{1,8}$/, 'Use 1 to 8 capital letters or digits'),
  includeYear: z.boolean(),
  digits: z.number().int().min(3).max(6),
});

export const pdfTemplateConfigSchema = z
  .object({
    pageSize: z.enum(['A4', 'A5', 'LETTER']),
    orientation: z.enum(['portrait', 'landscape']),
    margins: z.object({ top: marginSchema, right: marginSchema, bottom: marginSchema, left: marginSchema }),
    header: z
      .object({
        showLogo: z.boolean(),
        showSchoolName: z.boolean(),
        showSchoolAddress: z.boolean(),
        showContact: z.boolean(),
        tagline: z.string().max(100).optional(),
      })
      .passthrough(),
    footer: z
      .object({
        text: z.string().max(300).optional(),
        showPageNumbers: z.boolean(),
      })
      .passthrough(),
    dateFormat: z.enum(['gregorian', 'bikram_sambat', 'dual']),
    numberFormat: z.enum(['south-asian', 'western', 'auto-from-workspace']),
    currencyDisplay: z.enum(['symbol', 'iso-code', 'name']),
    labelLanguages: z
      .array(z.enum(['en', 'ne']))
      .min(1)
      .max(2)
      .refine((l) => new Set(l).size === l.length, 'Each language once'),
    brandingOverrides: z
      .object({ primaryColor: hexColorSchema.optional(), accentColor: hexColorSchema.optional() })
      .strict()
      .optional(),
    title: z.string().min(1).max(120).optional(),
    titleNe: z.string().min(1).max(120).optional(),
    statement: z.string().min(1).max(2000).optional(),
    statementNe: z.string().min(1).max(2000).optional(),
    numbering: pdfNumberingSchema.optional(),
    signatories: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/))
      .max(4)
      .refine((l) => new Set(l).size === l.length, 'Each signatory once')
      .optional(),
    showSeal: z.boolean().optional(),
    fields: z
      .record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,39}$/), z.boolean())
      .refine((o) => Object.keys(o).length <= 40, 'At most 40 fields')
      .optional(),
  })
  .catchall(plainValue)
  .superRefine((config, ctx) => {
    if (depthOf(config) > 4) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Options nest at most three levels' });
    if (new TextEncoder().encode(JSON.stringify(config)).length > PDF_TEMPLATE_MAX_BYTES) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `A template is at most ${PDF_TEMPLATE_MAX_BYTES} bytes` });
    }
  });
export type PdfTemplateConfigDto = z.infer<typeof pdfTemplateConfigSchema>;

/** PUT /schools/:schoolId/pdf-templates/:docType */
export const savePdfTemplateRequestSchema = z.object({
  templateConfig: pdfTemplateConfigSchema,
  /** The version the editor started from; 0 when the school had no saved template. */
  expectedConfigVersion: z.number().int().min(0),
  /** Why the school changed it, kept with the version. */
  note: z.string().max(200).optional(),
});
export type SavePdfTemplateRequest = z.infer<typeof savePdfTemplateRequestSchema>;

/** POST /schools/:schoolId/pdf-templates/:docType/versions/:configVersion/restore */
export const restorePdfTemplateRequestSchema = z.object({
  expectedConfigVersion: z.number().int().min(0),
});
export type RestorePdfTemplateRequest = z.infer<typeof restorePdfTemplateRequestSchema>;

export const pdfTemplateVersionSchema = z.object({
  docType: z.string(),
  configVersion: z.number().int().min(1),
  templateConfig: z.record(z.unknown()),
  note: z.string().optional(),
  restoredFrom: z.number().int().optional(),
  savedAt: z.string(),
  savedBy: z.string(),
});
export type PdfTemplateVersionDto = z.infer<typeof pdfTemplateVersionSchema>;
