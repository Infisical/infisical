import { z } from "zod";

export const CriblCredentialsSchema = z.object({
  url: z.string().url().trim().min(1).max(255),
  token: z.string().trim().min(21).max(255)
});

export type TCriblCredentials = z.infer<typeof CriblCredentialsSchema>;
