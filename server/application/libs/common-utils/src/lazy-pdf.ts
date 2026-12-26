/**
 * The PDF libraries, loaded on first use. Loading them is about a seventh of
 * a service's start-up load, and most requests make no PDF.
 *
 * Not re-exported from the index, so a bundle that makes no PDF never carries
 * them. Elsewhere import only types from these two packages
 * (lazy-pdf.spec.ts checks).
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
export const pdfRenderer = (): typeof import('@aibrains/pdf-renderer') => require('@aibrains/pdf-renderer');

// eslint-disable-next-line @typescript-eslint/no-require-imports
export const reactPdf = (): typeof import('@react-pdf/renderer') => require('@react-pdf/renderer');
