import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";

import { registerAcmeCertificateAuthorityRouter } from "./acme-certificate-authority-router";
import { registerADCSCertificateAuthorityRouter } from "./adcs-certificate-authority-router";
import { registerAwsAcmPublicCaCertificateAuthorityRouter } from "./aws-acm-public-ca-certificate-authority-router";
import { registerAwsPcaCertificateAuthorityRouter } from "./aws-pca-certificate-authority-router";
import { registerAzureAdCsCertificateAuthorityRouter } from "./azure-ad-cs-certificate-authority-router";
import { registerDigiCertCertificateAuthorityRouter } from "./digicert-certificate-authority-router";
import { registerGcpCasCertificateAuthorityRouter } from "./gcp-cas-certificate-authority-router";
import { registerGoDaddyCertificateAuthorityRouter } from "./godaddy-certificate-authority-router";
import { registerInternalCertificateAuthorityRouter } from "./internal-certificate-authority-router";
import { registerVenafiTppCertificateAuthorityRouter } from "./venafi-tpp-certificate-authority-router";
import { registerZeroSslCertificateAuthorityRouter } from "./zerossl-certificate-authority-router";

export * from "./internal-certificate-authority-router";

export const CERTIFICATE_AUTHORITY_REGISTER_ROUTER_MAP: Record<CaType, (server: FastifyZodProvider) => Promise<void>> =
  {
    [CaType.INTERNAL]: registerInternalCertificateAuthorityRouter,
    [CaType.ACME]: registerAcmeCertificateAuthorityRouter,
    [CaType.AZURE_AD_CS]: registerAzureAdCsCertificateAuthorityRouter,
    [CaType.ADCS]: registerADCSCertificateAuthorityRouter,
    [CaType.AWS_PCA]: registerAwsPcaCertificateAuthorityRouter,
    [CaType.DIGICERT]: registerDigiCertCertificateAuthorityRouter,
    [CaType.GODADDY]: registerGoDaddyCertificateAuthorityRouter,
    [CaType.ZEROSSL]: registerZeroSslCertificateAuthorityRouter,
    [CaType.AWS_ACM_PUBLIC_CA]: registerAwsAcmPublicCaCertificateAuthorityRouter,
    [CaType.VENAFI_TPP]: registerVenafiTppCertificateAuthorityRouter,
    [CaType.GCP_CAS]: registerGcpCasCertificateAuthorityRouter
  };
