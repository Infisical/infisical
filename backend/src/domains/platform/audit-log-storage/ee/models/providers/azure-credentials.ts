import RE2 from "re2";
import { z } from "zod";

export const AzureCredentialsSchema = z.object({
  tenantId: z.string().trim().uuid(),
  clientId: z.string().trim().uuid(),
  clientSecret: z.string().trim().length(40),

  // Data Collection Endpoint URL
  dceUrl: z.string().trim().url().min(1).max(255),

  // Data Collection Rule Immutable ID
  dcrId: z
    .string()
    .trim()
    .refine((val) => new RE2(/^dcr-[0-9a-f]{32}$/).test(val), "DCR ID must be in dcr-*** format"),

  // Custom Log Table Name
  cltName: z.string().trim().min(1).max(255)
});

export type TAzureCredentials = z.infer<typeof AzureCredentialsSchema>;
