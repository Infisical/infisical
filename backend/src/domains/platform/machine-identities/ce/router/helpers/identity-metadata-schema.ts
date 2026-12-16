import { z } from "zod";

// Matched to the identity_metadata column widths. Responses keep unbounded strings so stored values still read back.
export const identityMetadataInputSchema = z.object({
  key: z.string().trim().min(1, "Metadata key cannot be empty").max(255, "Metadata key cannot exceed 255 characters"),
  value: z
    .string()
    .trim()
    .min(1, "Metadata value cannot be empty")
    .max(1020, "Metadata value cannot exceed 1020 characters")
});
