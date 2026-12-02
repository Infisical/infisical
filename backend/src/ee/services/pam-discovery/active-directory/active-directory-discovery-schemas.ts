import { z } from "zod";

import { MAX_ACCOUNT_CA_CERTIFICATE_LENGTH } from "../../pam-account/pam-account-schemas";

export const ActiveDirectoryDiscoveryConfigSchema = z.object({
  scanLocalAccounts: z.boolean().default(true),
  discoverDependencies: z.boolean().default(false),
  winrmPort: z.coerce.number().int().min(1).max(65535).default(5985),
  useWinrmHttps: z.boolean().default(false),
  winrmRejectUnauthorized: z.boolean().default(true),
  winrmCaCert: z.string().trim().max(MAX_ACCOUNT_CA_CERTIFICATE_LENGTH).optional()
});
