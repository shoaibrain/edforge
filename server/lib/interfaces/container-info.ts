export interface ContainerInfo {
  name: string
  policy?: string
  database?: {
    kind: string
    sortKey?: string
  }
  environment: {
    TABLE_NAME: string
    iam_arn?: string
    resource?: string
    proxy_endpoint?: string
    cluster_endpoint_resource?: string
    namespace?: string
    IAM_ROLE_ARN?: string
    REQUEST_TAG_KEYS_MAPPING_ATTRIBUTES?: string
    IDP_DETAILS?: string
    PDF_ASSETS_BUCKET?: string  // Sprint C.0.7 — identity (branding) and, since ACAD-8.B08, academics (tenants/<id>/academics/*); deterministic edforge-pdf-assets-{account}-{region}
    DOCUMENTS_BUCKET?: string  // #1842 — identity and academics; deterministic edforge-documents-{account}-{region}
    REPORTS_STAGING_BUCKET?: string  // Sprint E.1 — identity-only; deterministic edforge-reports-staging-{account}-{region}
    PDF_TIMING_ENABLED?: string  // Sprint 0.1 — finance-only; "true" enables per-call stage timings on the pdf_generated audit log. Default "false".
    DATA_EXPORT_BUCKET?: string  // #1981 — identity only; pdfs bucket, read under tenants/<tag>/data-export/ (applyDataExportDownloadGrant).
    PDF_OUTPUT_BUCKET?: string  // Sprint F.1 — finance-only; deterministic edforge-pdfs-{account}-{region} (7d tag-based lifecycle on lifecycle=pdf-jobs).
    BULK_PDF_CONCURRENCY?: string  // Sprint MVP.2 — finance-only; process-wide singleton p-limit ceiling for F.3 bulk-PDF-export worker. Default "40"; F.3 worker enforces hard max 40 via Math.min(40, parsed). docs/finance-bulk-ops/sprint-plan.md §5d S5.
    FAMILY_GROUPS_ENABLED?: string  // EPIC-FB FB-0.4 — academics-only; "false" 404s the /academics/**/families routes. Rollback lever for family groups.
    BILLING_AGREEMENTS_ENABLED?: string  // EPIC-FB FB-0.4 — finance-only; "false" 404s agreement routes AND disables the agreement resolver hook in invoice generation (standard pricing resumes; issued agreement-priced invoices stay valid). Rollback lever per epic risk R6.
    FINANCE_CHARGE_ADJUSTMENTS_ENABLED?: string  // FIN-5.5 — finance-only; "true" enables charge adjustments (and, later, refund-with-adjustment and credit-note apply). Default "false".
    FINANCE_COUNTER_DISCOUNTS_ENABLED?: string  // #1484 — finance-only; "true" enables fee-line discounts while taking a payment. Default "false".
    IDENTITY_TABLE_NAME?: string  // CORE-3.B07 — finance-only; identity table finance reads academic years from (applyFinanceDirectReadGrant).
    ACADEMICS_TABLE_NAME?: string  // CORE-3.B08 — finance: academics table finance reads enrollment rows from (applyFinanceDirectReadGrant); R4B-8 — identity: academics table a setup-school purge deletes from (applyIdentitySchoolPurgeGrant).
    FINANCE_TABLE_NAME?: string  // R4B-8 — identity-only; finance table a setup-school purge deletes from (applyIdentitySchoolPurgeGrant).
    PLATFORM_TABLE_NAME?: string  // #1958 — every service; platform table holding the tenant plan row (applyPlatformPlanReadGrant).
  }
}