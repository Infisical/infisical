import { z } from "zod";

// Requests only. Responses get validated too, and older identities can have more than this.
export const IdentityMetadataInputSchema = z
  .object({
    key: z.string().trim().min(1, "Metadata key cannot be empty").max(255),
    value: z.string().trim().min(1, "Metadata value cannot be empty").max(1020)
  })
  .array()
  .max(50, "A machine identity can have at most 50 metadata entries");
