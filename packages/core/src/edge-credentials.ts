import { z } from "zod";

export const observerIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u);

export const edgeTokenSummarySchema = z.object({
  observerId: observerIdSchema,
  createdAt: z
    .number()
    .int()
    .min(-8_640_000_000_000_000)
    .max(8_640_000_000_000_000),
});
export type EdgeTokenSummary = z.infer<typeof edgeTokenSummarySchema>;

export const edgeTokenListResponseSchema = z.object({
  tokens: z.array(edgeTokenSummarySchema),
});
export type EdgeTokenListResponse = z.infer<typeof edgeTokenListResponseSchema>;

export const issuedEdgeTokenSchema = edgeTokenSummarySchema.extend({
  edgeToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
});
export type IssuedEdgeToken = z.infer<typeof issuedEdgeTokenSchema>;
