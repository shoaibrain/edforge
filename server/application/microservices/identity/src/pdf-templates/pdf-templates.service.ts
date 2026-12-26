/**
 * PdfTemplatesService — Sprint C.1.3
 *
 * Read-only template resolver for one (school, docType). The C.2.x editor
 * will land the write path in a later sprint; until then, every operator
 * sees the descriptor's archetype-aware defaults on first GET.
 *
 * Lazy-default semantics (per design doc §1 + Sprint 0 D.1.3 retro):
 *   - GET on a school with no persisted template row → return
 *     `descriptor.defaults(archetype, locale)` freshly computed.
 *     **No DDB write.** The row only ever exists when an admin has
 *     explicitly saved a customization.
 *   - GET on a school WITH a persisted row → return the saved
 *     `templateConfig` plus the stable `templateId` + `configVersion` for
 *     render-side audit-row freezing (mirrors `brandingVersionId`).
 *
 * Archetype resolution: read `Tenant.archetype` from the METADATA row.
 * Reserved archetypes (`CBSE_IN`, `NAIS_US`, `GEMS_UAE`) and the
 * undefined-archetype fallback both end up in the descriptor's GENERIC
 * branch by virtue of the descriptor's defaults function — the service
 * doesn't need to branch on archetype here.
 *
 * Locale resolution: V1 always passes `'en-US'` to the descriptor's
 * `defaults(archetype, locale)`. Both invoice and receipt descriptors
 * ignore locale (`_locale: string`) — they derive every locale-sensitive
 * default (numbers, date format, label languages) from archetype. The
 * locale parameter exists in the descriptor contract for future doc types
 * (e.g., NEB Grade-11 transcript that varies by region within Nepal).
 *
 * Tenant isolation:
 *   - PartitionKey is the bare-UUID `tenantId` from the JWT
 *     (per [[edforge-identity-ddb-bare-uuid-partition-key]]).
 *   - SortKey is built server-side via `EntityKeyBuilder.pdfTemplateCurrent`.
 *   - Reads use the tenant-scoped credentials from `DynamoDBClientService`.
 */

import { pdfRenderer } from '@app/common-utils/lazy-pdf';
import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { academicFlagOn } from '@app/common-utils';
import type { RestorePdfTemplateRequest, SavePdfTemplateRequest } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { EntityKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type { Tenant } from '../common/entities/tenant.entity';
import type { School } from '../common/entities/school.entity';
import type { Archetype, DocType } from '@aibrains/pdf-renderer';
import {
  PdfTemplate,
  PdfTemplateCurrentResponse,
  PdfTemplateVersion,
  PdfTemplateVersionsResponse,
} from './pdf-templates.types';

/** How many versions the history lists, newest first. */
export const PDF_TEMPLATE_VERSIONS_LISTED = 50;

/**
 * V1 always passes `en-US` to descriptor.defaults. See file header.
 * Externalized so a future per-tenant locale resolution can replace it
 * without touching call sites.
 */
const DEFAULT_LOCALE = 'en-US';

@Injectable()
export class PdfTemplatesService {
  private readonly logger = new Logger(PdfTemplatesService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly auditedWrite: AuditedWriteService,
  ) {}

  /**
   * Resolve the current template for a (school, docType).
   *
   * **schoolId existence is NOT validated in V1.** The lazy-default response
   * is archetype-derived (not school-specific), so returning it for a
   * non-existent schoolId is harmless — there is no per-school data to
   * leak. The C.2.x editor PATCH path will check school existence
   * explicitly when the write surface lands; until then `getCurrentTemplate`
   * is intentionally permissive on schoolId. The metadata read below is
   * tenant-level, not school-level.
   *
   * @throws BadRequestException — if `docType` is not one of `DOC_TYPES`.
   *   A type with no descriptor gets `genericTemplateDefaults`.
   * @throws NotFoundException   — if the **tenant METADATA row** is missing
   *   (errorCode `TENANT_METADATA_NOT_FOUND`). This indicates a deeply
   *   mis-provisioned tenant or a tampered JWT — never a non-existent
   *   schoolId.
   */
  async getCurrentTemplate(
    schoolId: string,
    docType: string,
    context: RequestContext,
  ): Promise<PdfTemplateCurrentResponse> {
    const typedDocType = this.docTypeOf(docType);

    const client = await this.dynamoDBClient.getClient(
      context.tenantId,
      context.jwtToken,
    );

    // Two parallel reads: persisted template row + tenant metadata for archetype.
    // The persisted-row miss is the lazy-default trigger; the metadata read is
    // unconditional because the lazy-default path needs the archetype.
    const [persisted, tenant] = await Promise.all([
      this.dynamoDBClient.getItem<PdfTemplate>(
        client,
        context.tenantId,
        EntityKeyBuilder.pdfTemplateCurrent(schoolId, typedDocType),
      ),
      this.dynamoDBClient.getItem<Tenant>(
        client,
        context.tenantId,
        EntityKeyBuilder.tenantMetadata(),
      ),
    ]);

    // Tenant metadata is the source-of-truth row created at provisioning.
    // Its absence indicates either a deeply-mis-provisioned tenant or a
    // tampered JWT — fail loud rather than silently substitute GENERIC.
    if (!tenant) {
      throw new NotFoundException({
        errorCode: 'TENANT_METADATA_NOT_FOUND',
        message:
          `Tenant metadata row not found for tenantId=${context.tenantId}. ` +
          `Tenant may not be fully provisioned.`,
      });
    }
    // Note: we do NOT separately validate schoolId existence with a third
    // GetItem. The C.2.x editor PATCH path will check school existence
    // explicitly; for the V1 read-only path the descriptor default is
    // archetype-derived (not school-specific), so returning the default
    // for a non-existent school is harmless. If this becomes a problem,
    // C.1.5 finance endpoint will fail to load the invoice anyway.

    if (persisted) {
      this.logger.debug(
        `Persisted template hit for schoolId=${schoolId} docType=${typedDocType} ` +
          `templateId=${persisted.templateId} configVersion=${persisted.configVersion}`,
      );
      return {
        docType: typedDocType,
        templateConfig: persisted.templateConfig,
        source: 'persisted',
        templateId: persisted.templateId,
        configVersion: persisted.configVersion,
        updatedAt: persisted.updatedAt,
      };
    }

    // Lazy-default path: compute descriptor defaults for this archetype.
    // No DDB write — the row only exists after explicit operator save in C.2.x.
    const archetype = (tenant.archetype ?? 'GENERIC') as Archetype;
    const defaults = pdfRenderer().templateDefaultsFor(typedDocType, archetype, DEFAULT_LOCALE);

    this.logger.debug(
      `Lazy-default template for schoolId=${schoolId} docType=${typedDocType} ` +
        `archetype=${archetype}`,
    );

    return {
      docType: typedDocType,
      templateConfig: defaults as unknown as Record<string, unknown>,
      source: 'default',
    };
  }

  /**
   * Save a school's template for one document type as a new version.
   * `expectedConfigVersion` is the version the editor started from (0 for a
   * school with none); a save over a newer version answers 409 with the
   * current version, so two editors never overwrite each other. The CURRENT
   * row and the immutable VERSION row are written in one transaction.
   */
  async saveTemplate(
    schoolId: string,
    docType: string,
    body: SavePdfTemplateRequest,
    context: RequestContext,
    restoredFrom?: number,
  ): Promise<PdfTemplateCurrentResponse> {
    const typedDocType = this.docTypeOf(docType);
    await this.assertSchoolPaperOn(context.tenantId);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [school, current] = await Promise.all([
      this.dynamoDBClient.getItem<School>(client, context.tenantId, EntityKeyBuilder.school(schoolId)),
      this.dynamoDBClient.getItem<PdfTemplate>(client, context.tenantId, EntityKeyBuilder.pdfTemplateCurrent(schoolId, typedDocType)),
    ]);
    if (!school) {
      throw new NotFoundException({ errorCode: 'SCHOOL_NOT_FOUND', message: `School ${schoolId} not found` });
    }
    const currentVersion = current?.configVersion ?? 0;
    if (currentVersion !== body.expectedConfigVersion) this.conflict(currentVersion);

    const now = new Date().toISOString();
    const configVersion = currentVersion + 1;
    const templateId = current?.templateId ?? uuid();
    const templateConfig = body.templateConfig as Record<string, unknown>;
    const note = body.note;
    const currentRow: PdfTemplate = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.pdfTemplateCurrent(schoolId, typedDocType),
      entityType: 'PDF_TEMPLATE_CURRENT',
      schoolId,
      docType: typedDocType,
      templateId,
      templateConfig,
      configVersion,
      ...(note ? { note } : {}),
      ...(restoredFrom ? { restoredFrom } : {}),
      createdAt: current?.createdAt ?? now,
      createdBy: current?.createdBy ?? context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: (current?.version ?? 0) + 1,
    };
    const versionRow: PdfTemplateVersion = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.pdfTemplateVersion(schoolId, typedDocType, configVersion),
      entityType: 'PDF_TEMPLATE_VERSION',
      schoolId,
      docType: typedDocType,
      templateId,
      templateConfig,
      configVersion,
      ...(note ? { note } : {}),
      ...(restoredFrom ? { restoredFrom } : {}),
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    const tableName = this.dynamoDBClient.getTableName();
    try {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Put: {
            TableName: tableName,
            Item: currentRow,
            ConditionExpression: current
              ? '#configVersion = :expected'
              : 'attribute_not_exists(entityKey)',
            ...(current
              ? { ExpressionAttributeNames: { '#configVersion': 'configVersion' }, ExpressionAttributeValues: { ':expected': currentVersion } }
              : {}),
          },
        },
        { Put: { TableName: tableName, Item: versionRow, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ]);
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'TransactionCanceledException') {
        const latest = await this.dynamoDBClient.getItem<PdfTemplate>(
          client, context.tenantId, EntityKeyBuilder.pdfTemplateCurrent(schoolId, typedDocType),
        );
        this.conflict(latest?.configVersion ?? currentVersion);
      }
      throw err;
    }

    await this.auditedWrite.emit(context, {
      schoolId,
      targetEntity: 'PDF_TEMPLATE',
      targetEntityId: `${schoolId}#${typedDocType}`,
      action: current ? 'version_change' : 'create',
      changes: [
        { field: 'configVersion', oldValue: current ? currentVersion : null, newValue: configVersion },
        ...(restoredFrom ? [{ field: 'restoredFrom', oldValue: null, newValue: restoredFrom }] : []),
      ],
      reason: note,
    });

    return {
      docType: typedDocType,
      templateConfig,
      source: 'persisted',
      templateId,
      configVersion,
      updatedAt: now,
    };
  }

  /** The saved versions of one document type's template, newest first. */
  async listVersions(schoolId: string, docType: string, context: RequestContext): Promise<PdfTemplateVersionsResponse> {
    const typedDocType = this.docTypeOf(docType);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const page = await this.dynamoDBClient.query<PdfTemplateVersion>(
      client,
      context.tenantId,
      EntityKeyBuilder.pdfTemplateVersionPrefix(schoolId, typedDocType),
      undefined,
      undefined,
      undefined,
      PDF_TEMPLATE_VERSIONS_LISTED,
      undefined,
      false,
    );
    return {
      docType: typedDocType,
      versions: page.items.map((v) => ({
        configVersion: v.configVersion,
        templateConfig: v.templateConfig,
        ...(v.note ? { note: v.note } : {}),
        ...(v.restoredFrom ? { restoredFrom: v.restoredFrom } : {}),
        savedAt: v.createdAt,
        savedBy: v.createdBy,
      })),
    };
  }

  /** Make an earlier version current again, as a new version that records where it came from. */
  async restoreVersion(
    schoolId: string,
    docType: string,
    configVersion: number,
    body: RestorePdfTemplateRequest,
    context: RequestContext,
  ): Promise<PdfTemplateCurrentResponse> {
    const typedDocType = this.docTypeOf(docType);
    if (!Number.isInteger(configVersion) || configVersion < 1) {
      throw new BadRequestException({ errorCode: 'PDF_TEMPLATE_VERSION_INVALID', message: 'configVersion must be a whole number from 1' });
    }
    await this.assertSchoolPaperOn(context.tenantId);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const old = await this.dynamoDBClient.getItem<PdfTemplateVersion>(
      client, context.tenantId, EntityKeyBuilder.pdfTemplateVersion(schoolId, typedDocType, configVersion),
    );
    if (!old) {
      throw new NotFoundException({ errorCode: 'PDF_TEMPLATE_VERSION_NOT_FOUND', message: `Version ${configVersion} of ${typedDocType} not found` });
    }
    return this.saveTemplate(
      schoolId,
      typedDocType,
      { templateConfig: old.templateConfig as SavePdfTemplateRequest['templateConfig'], expectedConfigVersion: body.expectedConfigVersion, note: `Restored version ${configVersion}` },
      context,
      configVersion,
    );
  }

  private docTypeOf(docType: string): DocType {
    if (!pdfRenderer().isDocType(docType)) {
      throw new BadRequestException({
        errorCode: 'PDF_TEMPLATE_UNKNOWN_DOC_TYPE',
        message: `Unknown docType '${docType}'. Known: ${pdfRenderer().DOC_TYPES.join(', ')}.`,
      });
    }
    return docType;
  }

  private conflict(currentConfigVersion: number): never {
    throw new ConflictException({
      errorCode: 'PDF_TEMPLATE_VERSION_CONFLICT',
      message: `This template changed since it was opened; the current version is ${currentConfigVersion}. Reload and save again.`,
      currentConfigVersion,
    });
  }

  private async assertSchoolPaperOn(tenantId: string): Promise<void> {
    if (await academicFlagOn('acadSchoolPaper', tenantId)) return;
    throw new ForbiddenException({
      errorCode: 'SCHOOL_PAPER_DISABLED',
      message: 'Saving document templates is not switched on for this school yet.',
    });
  }
}
