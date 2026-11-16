import { z } from "zod";

/** One selectable model, addressed as `provider/model`. */
export const ModelCatalogEntrySchema = z.strictObject({
  value: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
});

export type ModelCatalogEntry = z.infer<typeof ModelCatalogEntrySchema>;

/** A provider whose model list could not be read; other providers still work. */
export const ModelCatalogErrorSchema = z.strictObject({
  provider: z.string().min(1),
  message: z.string(),
  baseUrl: z.string().optional(),
});

export type ModelCatalogError = z.infer<typeof ModelCatalogErrorSchema>;

/** `GET /api/models`: models discovered from the configured provider address. */
export const ModelCatalogSchema = z.strictObject({
  models: z.array(ModelCatalogEntrySchema),
  errors: z.array(ModelCatalogErrorSchema),
});

export type ModelCatalog = z.infer<typeof ModelCatalogSchema>;
