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

export type TGcpCasCertificateOrderResume = { certificateName?: string; privateKey?: string; createSent?: boolean };
