import { z } from 'zod';

export const TextStatus = z.enum(['ready', 'partial', 'unavailable']);
export type TextStatus = z.infer<typeof TextStatus>;

export const ExtractedSection = z.object({
  label: z.string(),
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
});
export type ExtractedSection = z.infer<typeof ExtractedSection>;

export const ExtractedImageMeta = z.object({
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type ExtractedImageMeta = z.infer<typeof ExtractedImageMeta>;

export const ExtractionMetadata = z.object({
  parser: z.string(),
  notes: z.array(z.string()),
  sections: z.array(ExtractedSection),
  pages: z.number().int().positive().optional(),
  image: ExtractedImageMeta.optional(),
});
export type ExtractionMetadata = z.infer<typeof ExtractionMetadata>;

export const ExtractedDocument = z.object({
  body: z.string().nullable(),
  textStatus: TextStatus,
  mediaType: z.string(),
  extraction: ExtractionMetadata,
});
export type ExtractedDocument = z.infer<typeof ExtractedDocument>;

export const ArtifactKind = z.enum(['docx-redline', 'docx-compare', 'docx-clean', 'memo', 'brief']);
export type ArtifactKind = z.infer<typeof ArtifactKind>;

export const ArtifactSummary = z.object({
  changes: z.number().int().nonnegative(),
  comments: z.number().int().nonnegative(),
  applied: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  clauses: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export type ArtifactSummary = z.infer<typeof ArtifactSummary>;

export class DocumentError extends Error {
  readonly code = 'document_error';
  constructor(message: string) {
    super(message);
    this.name = 'DocumentError';
  }
}
