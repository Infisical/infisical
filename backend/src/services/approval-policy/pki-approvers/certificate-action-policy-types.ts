import { z } from "zod";

import { TMatchedApplicationPolicy } from "./application-policy-checks";
import { CertificateActionPolicySchema } from "./certificate-action-policy-schemas";

type TCertificateActionPolicy = z.infer<typeof CertificateActionPolicySchema>;

export type TMatchedCertificateActionPolicy = TMatchedApplicationPolicy<TCertificateActionPolicy>;
