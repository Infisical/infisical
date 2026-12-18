import { z } from "zod";

import { CertRevocationPolicyRequestDataSchema } from "./cert-revocation-policy-schemas";

export type TCertRevocationRequestData = z.infer<typeof CertRevocationPolicyRequestDataSchema>;
