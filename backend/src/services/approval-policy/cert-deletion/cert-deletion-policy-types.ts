import { z } from "zod";

import { CertDeletionPolicyRequestDataSchema } from "./cert-deletion-policy-schemas";

export type TCertDeletionRequestData = z.infer<typeof CertDeletionPolicyRequestDataSchema>;
