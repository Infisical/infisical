import { z } from "zod";

// Postgres varchar limits count characters, while zod's .max() counts UTF-16 units, so a value of emoji that the
// column holds would fail .max(). Count code points instead, matched to the identity_metadata column widths.
const boundedText = (field: "key" | "value", maxCharacters: number) =>
  z
    .string()
    .trim()
    .min(1, `Metadata ${field} cannot be empty`)
    .refine((text) => Array.from(text).length <= maxCharacters, {
      message: `Metadata ${field} cannot exceed ${maxCharacters} characters`
    });

export const identityMetadataInputSchema = z.object({
  key: boundedText("key", 255),
  value: boundedText("value", 1020)
});

// Requests only: identities saved before this limit can hold more, and must still read back.
export const identityMetadataListInputSchema = z
  .array(identityMetadataInputSchema)
  .max(50, "A machine identity can have at most 50 metadata entries");

// Unbounded, so metadata stored before the input limits, or that the column holds, always reads back.
export const identityMetadataResponseSchema = z.object({ key: z.string(), value: z.string() });
