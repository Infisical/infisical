import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import {
  CreateGcpCasCertificateAuthoritySchema,
  GcpCasCertificateAuthoritySchema,
  UpdateGcpCasCertificateAuthoritySchema
} from "@app/services/certificate-authority/gcp-cas/gcp-cas-certificate-authority-schemas";

import { registerCertificateAuthorityEndpoints } from "./certificate-authority-endpoints";

export const registerGcpCasCertificateAuthorityRouter = async (server: FastifyZodProvider) => {
  registerCertificateAuthorityEndpoints({
    caType: CaType.GCP_CAS,
    server,
    responseSchema: GcpCasCertificateAuthoritySchema,
    createSchema: CreateGcpCasCertificateAuthoritySchema,
    updateSchema: UpdateGcpCasCertificateAuthoritySchema
  });
};
