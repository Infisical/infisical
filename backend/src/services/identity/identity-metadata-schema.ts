import { z } from "zod";

// Request bodies only: responses are validated too, and identities written before these bounds can hold more.
export const IdentityMetadataInputSchema = z
  .object({
    key: z.string().trim().min(1, "Metadata key cannot be empty").max(255),
    value: z.string().trim().min(1, "Metadata value cannot be empty").max(1020)
  })
  .array()
  .max(50, "A machine identity can have at most 50 metadata entries");
