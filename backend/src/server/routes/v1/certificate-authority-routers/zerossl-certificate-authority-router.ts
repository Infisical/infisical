import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import {
  CreateZeroSslCertificateAuthoritySchema,
  UpdateZeroSslCertificateAuthoritySchema,
  ZeroSslCertificateAuthoritySchema
} from "@app/services/certificate-authority/zerossl/zerossl-certificate-authority-schemas";

import { registerCertificateAuthorityEndpoints } from "./certificate-authority-endpoints";

export const registerZeroSslCertificateAuthorityRouter = async (server: FastifyZodProvider) => {
  registerCertificateAuthorityEndpoints({
    caType: CaType.ZEROSSL,
    server,
    responseSchema: ZeroSslCertificateAuthoritySchema,
    createSchema: CreateZeroSslCertificateAuthoritySchema,
    updateSchema: UpdateZeroSslCertificateAuthoritySchema
  });
};
