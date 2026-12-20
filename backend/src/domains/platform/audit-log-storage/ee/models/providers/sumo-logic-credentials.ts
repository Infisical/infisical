import { z } from "zod";

export const SumoLogicCredentialsSchema = z.object({
  url: z.string().url().trim().min(1).max(255),
  token: z.string().trim().min(1).max(255)
});

export type TSumoLogicCredentials = z.infer<typeof SumoLogicCredentialsSchema>;
