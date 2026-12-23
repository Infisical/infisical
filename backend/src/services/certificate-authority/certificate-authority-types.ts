import type { Knex } from "knex";

import { TAcmeCertificateAuthority, TAcmeCertificateAuthorityInput } from "./acme/acme-certificate-authority-types";
import { TADCSCertificateAuthority, TCreateADCSCertificateAuthorityDTO } from "./adcs/adcs-certificate-authority-types";
import {
  TAwsAcmPublicCaCertificateAuthority,
  TCreateAwsAcmPublicCaCertificateAuthorityDTO
} from "./aws-acm-public-ca/aws-acm-public-ca-certificate-authority-types";
import {
  TAwsPcaCertificateAuthority,
  TCreateAwsPcaCertificateAuthorityDTO
} from "./aws-pca/aws-pca-certificate-authority-types";
import {
  TAzureAdCsCertificateAuthority,
  TCreateAzureAdCsCertificateAuthorityDTO
} from "./azure-ad-cs/azure-ad-cs-certificate-authority-types";
import { CaType } from "./certificate-authority-enums";
import {
  TCreateDigiCertCertificateAuthorityDTO,
  TDigiCertCertificateAuthority
} from "./digicert/digicert-certificate-authority-types";
import {
  TCreateGcpCasCertificateAuthorityDTO,
  TGcpCasCertificateAuthority
} from "./gcp-cas/gcp-cas-certificate-authority-types";
import {
  TCreateGoDaddyCertificateAuthorityDTO,
  TGoDaddyCertificateAuthority
} from "./godaddy/godaddy-certificate-authority-types";
import {
  TInternalCertificateAuthority,
  TInternalCertificateAuthorityInput
} from "./internal/internal-certificate-authority-types";
import {
  TCreateVenafiTppCertificateAuthorityDTO,
  TVenafiTppCertificateAuthority
} from "./venafi-tpp/venafi-tpp-certificate-authority-types";
import {
  TCreateZeroSslCertificateAuthorityDTO,
  TZeroSslCertificateAuthority
} from "./zerossl/zerossl-certificate-authority-types";

export type TCertificateAuthority =
  | TInternalCertificateAuthority
  | TAcmeCertificateAuthority
  | TAzureAdCsCertificateAuthority
  | TADCSCertificateAuthority
  | TAwsPcaCertificateAuthority
  | TDigiCertCertificateAuthority
  | TGoDaddyCertificateAuthority
  | TZeroSslCertificateAuthority
  | TAwsAcmPublicCaCertificateAuthority
  | TVenafiTppCertificateAuthority
  | TGcpCasCertificateAuthority;

export type TCertificateAuthorityInput =
  | TInternalCertificateAuthorityInput
  | TAcmeCertificateAuthorityInput
  | TCreateAzureAdCsCertificateAuthorityDTO
  | TCreateADCSCertificateAuthorityDTO
  | TCreateAwsPcaCertificateAuthorityDTO
  | TCreateDigiCertCertificateAuthorityDTO
  | TCreateGoDaddyCertificateAuthorityDTO
  | TCreateZeroSslCertificateAuthorityDTO
  | TCreateAwsAcmPublicCaCertificateAuthorityDTO
  | TCreateVenafiTppCertificateAuthorityDTO
  | TCreateGcpCasCertificateAuthorityDTO;

export type TCreateCertificateAuthorityDTO = Omit<
  TCertificateAuthority,
  "id" | "enableDirectIssuance" | "hasDeleteProtection"
> & {
  hasDeleteProtection?: boolean;
};

export type TUpdateCertificateAuthorityDTO = Partial<Omit<TCreateCertificateAuthorityDTO, "projectId">> & {
  type: CaType;
  id: string;
};

// Runs in the transaction that saves an external CA, so the CA and its creator's Admin grant commit together.
export type TGrantCaCreatorAccess = (caId: string, tx: Knex) => Promise<void>;

export type TDeprecatedUpdateCertificateAuthorityDTO = Partial<Omit<TCreateCertificateAuthorityDTO, "projectId">> & {
  type: CaType;
  caName: string;
  projectId: string;
};
