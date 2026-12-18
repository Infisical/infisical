import { z } from "zod";

import {
  CreateGcpCasCertificateAuthoritySchema,
  GcpCasCertificateAuthoritySchema,
  UpdateGcpCasCertificateAuthoritySchema
} from "./gcp-cas-certificate-authority-schemas";

export type TGcpCasCertificateAuthority = z.infer<typeof GcpCasCertificateAuthoritySchema>;

export type TCreateGcpCasCertificateAuthorityDTO = z.infer<typeof CreateGcpCasCertificateAuthoritySchema>;

export type TUpdateGcpCasCertificateAuthorityDTO = z.infer<typeof UpdateGcpCasCertificateAuthoritySchema>;

export type TGcpCasCertificate = {
  name?: string;
  pemCertificate?: string;
  pemCertificateChain?: string[];
  revocationDetails?: { revocationState?: string; revocationTime?: string };
};

// What an earlier run saved about the create: nothing, the CA pool it was sent to, or that pool and the certificate
// Google named.
export type TGcpCasCertificateOrderResume = { privateKey?: string; recheckOriginal?: boolean } & (
  | { sentToPool?: undefined; certificateName?: undefined }
  | { sentToPool: string; certificateName?: string }
);
