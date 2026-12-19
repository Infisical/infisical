import RE2 from "re2";
import { z } from "zod";

export const DatadogCredentialsSchema = z.object({
  url: z.string().url().trim().min(1).max(255),
  token: z
    .string()
    .trim()
    .refine((val) => new RE2(/^[a-fA-F0-9]{32}$/).test(val), "Invalid Datadog API key format")
});

export type TDatadogCredentials = z.infer<typeof DatadogCredentialsSchema>;
